/**
 * Computing a report's metrics (#209). Reports are synthetic KAP files (`fixtures/index.ts` format) with values chosen
 * so every metric can be worked out by hand; the CPI series is synthetic (100 at 2025-12, 110 at 2026-06, a factor of
 * 1.1). Expected behaviour: the issue's tasks (the metrics of #59–#65 that exist, stored as values or reasons, computed
 * again when a corrected version arrives) and "a correction updates the affected metrics".
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CpiSeries, detectGrossMarginDeviation, parseCpiCsv, parseKapXls } from "@vigil/core";
import { CONFIG, katmrFromGolden, MANUFACTURING } from "../../../packages/core/test/helpers.ts";
import { close, connect, type Database, loadFiling, rows } from "../src/db.ts";
import { emit } from "../src/events.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { loadInto, processPending } from "../src/processor.ts";
import { WriteQueue } from "../src/queue.ts";
import { storeRawFile } from "../src/raw-files.ts";
import { rebuildDatabase } from "../src/rebuild.ts";
import { computeReportMetrics, readReportCells, refreshMetrics } from "../src/report-metrics.ts";
import { migrateStore } from "../src/store-schema.ts";
import { memoryStore } from "../src/zova.ts";
import { BANK, type FixtureFiling, type FixtureTable, fileName, kapHtml, parseFixture } from "./fixtures/index.ts";

const CPI: CpiSeries = parseCpiCsv(
  [
    "month,index,base,source,series_code,retrieved_at",
    "2025-12,100,2025=100,test,TEST,2026-11-14T00:00:00Z",
    "2026-06,110,2025=100,test,TEST,2026-11-14T00:00:00Z",
  ].join("\n"),
);

const H1 = [
  "Cari Dönem <br>01.01.2026 - 30.06.2026",
  "Önceki Dönem <br>01.01.2025 - 30.06.2025",
  "Cari Dönem 3 Aylık <br>01.04.2026 - 30.06.2026",
  "Önceki Dönem 3 Aylık <br>01.04.2025 - 30.06.2025",
];
const FY = ["Cari Dönem <br>01.01.2025 - 31.12.2025", "Önceki Dönem <br>01.01.2024 - 31.12.2024"];

/** TSTMT 2026/2: every input of every metric, in TL. */
function q2(
  overrides: { disclosureId?: number; ticker?: string; consolidation?: FixtureFiling["consolidation"] } = {},
): FixtureFiling {
  return {
    ticker: overrides.ticker ?? "TSTMT",
    disclosureId: overrides.disclosureId ?? 9_100_002,
    year: 2026,
    quarter: 2,
    family: "general",
    unit: "TL",
    multiplier: 1n,
    consolidation: overrides.consolidation ?? "Konsolide",
    published: "17.08.2026 19:05:18",
    tables: [
      {
        role: "210015",
        headers: ["Cari Dönem <br>30.06.2026", "Önceki Dönem <br>31.12.2025"],
        rows: [
          { row: 4, label: "Nakit ve Nakit Benzerleri", values: { 4: 100_000, 5: 80_000 } },
          { row: 40, label: "Stoklar", values: { 4: 50_000 } },
          { row: 55, label: "TOPLAM DÖNEN VARLIKLAR", values: { 4: 400_000 } },
          { row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 1_000_000, 5: 900_000 } },
          { row: 132, label: "Kısa Vadeli Borçlanmalar", values: { 4: 150_000 } },
          { row: 143, label: "Uzun Vadeli Borçlanmaların Kısa Vadeli Kısımları", values: { 4: 0 } },
          { row: 191, label: "TOPLAM KISA VADELİ YÜKÜMLÜLÜKLER", values: { 4: 200_000 } },
          { row: 193, label: "Uzun Vadeli Borçlanmalar", values: { 4: 250_000 } },
          { row: 242, label: "TOPLAM YÜKÜMLÜLÜKLER", values: { 4: 600_000 } },
          { row: 296, label: "TOPLAM ÖZKAYNAKLAR", values: { 4: 400_000 } },
        ],
      },
      {
        role: "310003",
        headers: H1,
        rows: [
          { row: 3, label: "Hasılat", values: { 4: 1_000_000, 5: 800_000, 6: 600_000, 7: 500_000 } },
          { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: 300_000, 5: 200_000, 6: 150_000, 7: 150_000 } },
          { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -50_000, 5: -40_000 } },
          { row: 33, label: "Pazarlama Giderleri", values: { 4: -30_000, 5: -20_000 } },
          { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: { 4: -20_000, 5: -10_000 } },
          { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: { 4: 210_000, 5: 140_000 } },
          { row: 59, label: "DÖNEM KARI (ZARARI)", values: { 4: 120_000, 5: 90_000 } },
        ],
      },
      {
        role: "520003",
        headers: H1.slice(0, 2),
        rows: [
          { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 80_000, 5: 70_000 } },
          { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 40_000, 5: 30_000 } },
          {
            row: 133,
            label: "Maddi ve Maddi Olmayan Duran Varlıkların Alımından Kaynaklanan Nakit Çıkışları",
            values: { 4: -60_000, 5: -50_000 },
          },
        ],
      },
    ],
  };
}

/** TSTMT 2025/4, the year end: EBITDA A for 2025 is 500 − 90 − 50 − 30 + 70 = 400 thousand (`gross` changes it). */
function fy2025(disclosureId = 9_100_001, gross = 500_000, cash = 72_727): FixtureFiling {
  return {
    ticker: "TSTMT",
    disclosureId,
    year: 2025,
    quarter: 4,
    family: "general",
    unit: "TL",
    multiplier: 1n,
    consolidation: "Konsolide",
    published: "10.03.2026 18:00:00",
    tables: [
      {
        role: "210015",
        headers: ["Cari Dönem <br>31.12.2025", "Önceki Dönem <br>31.12.2024"],
        // 72,727 × 1.1 = 80,000 in the 2026/2 report: the company restates for inflation (#514).
        rows: [{ row: 4, label: "Nakit ve Nakit Benzerleri", values: { 4: cash, 5: 70_000 } }],
      },
      {
        role: "310003",
        headers: FY,
        rows: [
          { row: 3, label: "Hasılat", values: { 4: 1_800_000, 5: 1_500_000 } },
          { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: gross, 5: 400_000 } },
          { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -90_000, 5: -80_000 } },
          { row: 33, label: "Pazarlama Giderleri", values: { 4: -50_000, 5: -40_000 } },
          { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: { 4: -30_000, 5: -20_000 } },
        ],
      },
      {
        role: "520003",
        headers: FY,
        rows: [{ row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 70_000, 5: 60_000 } }],
      },
    ],
  };
}

const parse = (f: FixtureFiling) => parseKapXls(kapHtml(f), fileName(f));

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
});
afterEach(() => close(db));

async function load(...filings: FixtureFiling[]) {
  for (const f of filings) await loadFiling(db, parse(f));
}
/** The stored metric as the API would read it: status, value, reason code, formula. */
async function metric(disclosureId: number, code: string, periodType: string, periodEnd?: string) {
  const all = await readMetrics(db, disclosureId);
  return all.find(
    (m) =>
      m.metric_code === code && m.period_type === periodType && (periodEnd === undefined || m.period_end === periodEnd),
  );
}
const num = async (id: number, code: string, type: string, end?: string) =>
  Number((await metric(id, code, type, end))?.value);

describe("done when: a correction updates the affected metrics", () => {
  test("a corrected year-end report changes the next year's TTM metrics; its own metrics are computed", async () => {
    const store = memoryStore();
    migrateStore(store);
    const queue = new WriteQueue();
    const put = (f: FixtureFiling, at: string) =>
      storeRawFile(
        store,
        new TextEncoder().encode(kapHtml(f)),
        { fileName: fileName(f), sourceUrl: `file:///${fileName(f)}`, downloadedAt: new Date(at) },
        {
          onStored: (s, x) =>
            emit(s, "report_stored", x.object_id, { disclosure_id: x.disclosure_id, file_name: x.file_name }),
        },
      );
    const handle = loadInto(db, { cpi: CPI });
    put(fy2025(), "2026-03-11T08:00:00Z");
    put(q2(), "2026-08-18T08:00:00Z");
    await processPending(store, queue, { handle });

    // 240 + 400 × 1.1 − 160 = 520 thousand.
    expect(await num(9_100_002, "ebitda_a_ttm", "ttm")).toBe(520_000);
    expect(String((await metric(9_100_002, "ebitda_a_ttm", "ttm"))?.formula)).toEndWith(
      "(previous year end: disclosure 9100001)",
    );

    // The correction of 2025/4: gross profit 560 instead of 500, so EBITDA A 2025 is 460.
    put(fy2025(9_100_005, 560_000), "2026-09-01T08:00:00Z");
    await processPending(store, queue, { handle });
    expect(await num(9_100_005, "ebitda_a", "cumulative")).toBe(460_000);
    // 240 + 460 × 1.1 − 160 = 586 thousand; net debt / TTM EBITDA follows.
    expect(await num(9_100_002, "ebitda_a_ttm", "ttm")).toBe(586_000);
    expect(String((await metric(9_100_002, "ebitda_a_ttm", "ttm"))?.formula)).toEndWith(
      "(previous year end: disclosure 9100005)",
    );
    expect(await num(9_100_002, "net_debt_to_ebitda", "ttm")).toBeCloseTo(300_000 / 586_000, 12);
    // The original keeps its own numbers.
    expect(await num(9_100_001, "ebitda_a", "cumulative")).toBe(400_000);
    await queue.close();
    store.close();
  });
});

describe("the metrics of a report", () => {
  test("every metric of a general report, by hand", async () => {
    await load(q2());
    await refreshMetrics(db, 9_100_002, { cpi: CPI });
    const id = 9_100_002;
    expect(await num(id, "current_ratio", "point_in_time")).toBe(2);
    expect(await num(id, "quick_ratio", "point_in_time")).toBe(1.75);
    expect(await num(id, "cash_ratio", "point_in_time")).toBe(0.5);
    expect(await num(id, "net_debt", "point_in_time")).toBe(300_000); // 150 + 0 + 250 − 100
    expect(await num(id, "net_debt_to_equity", "point_in_time")).toBe(0.75);
    expect(await num(id, "liabilities_to_assets", "point_in_time")).toBe(0.6);
    expect(await num(id, "gross_margin", "cumulative")).toBe(0.3);
    expect(await num(id, "ebitda_a", "cumulative")).toBe(240_000);
    expect(await num(id, "ebitda_b", "cumulative")).toBe(250_000);
    expect(await num(id, "ebitda_b_minus_a", "cumulative")).toBe(10_000);
    expect(await num(id, "fcf", "cumulative")).toBe(20_000);
    expect(await num(id, "cfo_to_ebitda", "cumulative")).toBeCloseTo(1 / 3, 15);
    expect(await num(id, "capex_to_d_and_a", "cumulative")).toBe(1.5);
    expect(await num(id, "accrual_ratio", "cumulative")).toBeCloseTo(80 / 1900, 15);
    expect(await num(id, "gross_margin", "three_month", "2026-06-30")).toBe(0.25);
    expect(await num(id, "gross_margin", "three_month", "2025-06-30")).toBe(0.3);
    expect(await num(id, "gross_margin_change", "three_month")).toBeCloseTo(-500, 9);
    // No 2025 year-end report loaded: TTM is not computable, and says what is missing.
    expect(await metric(id, "ebitda_a_ttm", "ttm")).toMatchObject({
      status: "not_computable",
      reason_code: "missing_input",
      needs: ["ebitda_a:prior_full_year"],
    });
    expect(await metric(id, "net_debt_to_ebitda", "ttm")).toMatchObject({ status: "not_computable" });
  });

  test("periods and units are stored with each metric", async () => {
    await load(q2());
    await refreshMetrics(db, 9_100_002, { cpi: CPI });
    const all = await readMetrics(db, 9_100_002);
    const by = (code: string, type: string) => all.filter((m) => m.metric_code === code && m.period_type === type);
    expect(by("current_ratio", "point_in_time")[0]).toMatchObject({
      period_start: null,
      period_end: "2026-06-30",
      unit: "ratio",
    });
    expect(by("ebitda_a", "cumulative")[0]).toMatchObject({
      period_start: "2026-01-01",
      period_end: "2026-06-30",
      unit: "TRY",
    });
    expect(by("gross_margin", "three_month").map((m) => [m.period_start, m.period_end])).toEqual([
      ["2025-04-01", "2025-06-30"],
      ["2026-04-01", "2026-06-30"],
    ]);
    expect(by("gross_margin_change", "three_month")[0]?.unit).toBe("bps");
    expect(all.map((m) => m.definition_version)).toEqual(all.map(() => "2026-12-27.2"));
  });

  test("every input names the cell it was read from", async () => {
    await load(q2());
    await refreshMetrics(db, 9_100_002, { cpi: CPI });
    expect((await metric(9_100_002, "quick_ratio", "point_in_time"))?.inputs).toEqual([
      expect.objectContaining({
        input_code: "current_assets",
        value: "400000",
        source_row_id: "general_role_210015-row-55",
        source_column_class: "col-order-class-4",
        source_disclosure_id: 9_100_002n,
      }),
      expect.objectContaining({
        input_code: "inventories",
        value: "50000",
        source_row_id: "general_role_210015-row-40",
      }),
      expect.objectContaining({
        input_code: "current_liabilities",
        value: "200000",
        source_row_id: "general_role_210015-row-191",
      }),
    ]);
    const net = await metric(9_100_002, "net_debt", "point_in_time");
    expect((net?.inputs as Record<string, unknown>[]).map((i) => [i.input_code, i.status, i.source_row_id])).toEqual([
      ["financial_debt:short_term", "ok", "general_role_210015-row-132"],
      ["financial_debt:current_portion", "ok", "general_role_210015-row-143"],
      ["financial_debt:long_term", "ok", "general_role_210015-row-193"],
      ["cash", "ok", "general_role_210015-row-4"],
    ]);
    const q = await metric(9_100_002, "gross_margin", "three_month", "2026-06-30");
    expect((q?.inputs as Record<string, unknown>[]).map((i) => [i.input_code, i.source_column_class])).toEqual([
      ["gross_profit:three_month", "col-order-class-6"],
      ["revenue:three_month", "col-order-class-6"],
    ]);
    const prior = await metric(9_100_002, "accrual_ratio", "cumulative");
    expect((prior?.inputs as Record<string, unknown>[])[3]).toMatchObject({
      input_code: "total_assets:prior_year_end",
      source_column_class: "col-order-class-5",
    });
  });

  test("a year-end report's TTM is its own full year", async () => {
    await load(fy2025());
    await refreshMetrics(db, 9_100_001, { cpi: CPI });
    expect(await num(9_100_001, "ebitda_a_ttm", "ttm", "2025-12-31")).toBe(400_000);
    expect((await metric(9_100_001, "ebitda_a_ttm", "ttm"))?.formula).toBe("ebitda_a (the report covers a full year)");
  });

  test("a template without these rows: every metric is not applicable", async () => {
    await loadFiling(db, parseFixture(BANK));
    await refreshMetrics(db, BANK.disclosureId, { cpi: CPI });
    const all = await readMetrics(db, BANK.disclosureId);
    expect(all.length).toBeGreaterThan(10);
    expect(new Set(all.map((m) => `${m.status} ${m.reason_code}`))).toEqual(new Set(["not_computable not_applicable"]));
  });
});

describe("net debt (decision 0012)", () => {
  const cellsWith = async (drop: number[]) => {
    const f = q2();
    (f.tables[0] as FixtureTable).rows = (f.tables[0] as FixtureTable).rows.filter((r) => !drop.includes(r.row));
    await load(f);
    return (await readReportCells(db, f.disclosureId)) as NonNullable<Awaited<ReturnType<typeof readReportCells>>>;
  };
  const net = (ms: ReturnType<typeof computeReportMetrics>) => ms.find((m) => m.metric_code === "net_debt")?.result;

  test("an empty borrowing row is no borrowings only when the balance sheet reconciles", async () => {
    const r = await cellsWith([143]);
    expect(net(computeReportMetrics(r, { priorYearEnd: null, cpi: CPI, balanceSheetComplete: true }))).toEqual({
      status: "ok",
      value: 300_000n,
    });
    expect(net(computeReportMetrics(r, { priorYearEnd: null, cpi: CPI, balanceSheetComplete: false }))).toMatchObject({
      status: "not_computable",
      reason: { code: "missing_input", needs: ["financial_debt:current_portion"] },
    });
  });

  test("without cash, net debt and what uses it are not computable", async () => {
    const ms = computeReportMetrics(await cellsWith([4]), { priorYearEnd: null, cpi: CPI, balanceSheetComplete: true });
    expect(net(ms)).toMatchObject({ status: "not_computable", reason: { needs: ["cash"] } });
    expect(ms.find((m) => m.metric_code === "net_debt_to_equity")?.result).toMatchObject({
      status: "not_computable",
      reason: { needs: ["cash"] },
    });
  });

  test("without total liabilities, they are total assets − equity", async () => {
    const ms = computeReportMetrics(await cellsWith([242]), {
      priorYearEnd: null,
      cpi: CPI,
      balanceSheetComplete: true,
    });
    const m = ms.find((x) => x.metric_code === "liabilities_to_assets");
    expect([m?.result, m?.formula]).toEqual([{ status: "ok", value: 0.6 }, "(total_assets - equity) / total_assets"]);
  });

  test("the reconciliation checks decide whether the balance sheet is complete", async () => {
    const f = q2();
    (f.tables[0] as FixtureTable).rows = (f.tables[0] as FixtureTable).rows.filter((r) => r.row !== 143);
    await load(f);
    await refreshMetrics(db, 9_100_002, { cpi: CPI });
    const fails = Number(
      (
        await rows(
          db,
          "SELECT count(*) AS n FROM check_results WHERE disclosure_id = 9100002 AND status = 'fail' AND check_group IN ('reconciliation', 'balance_sheet')",
        )
      )[0]?.n,
    );
    const m = await metric(9_100_002, "net_debt", "point_in_time");
    expect(m?.status).toBe(fails === 0 ? "ok" : "not_computable");
  });
});

describe("three-month flows", () => {
  const cpi = parseCpiCsv(
    [
      "month,index,base,source,series_code,retrieved_at",
      ...["2025-09,80", "2025-12,100", "2026-03,100", "2026-06,110", "2026-09,121", "2026-12,133.1"].map(
        (v) => `${v},2025=100,test,TEST,2026-12-31T00:00:00Z`,
      ),
    ].join("\n"),
  );

  function filing(quarter: 1 | 2 | 3 | 4, year = 2026): FixtureFiling {
    const end = ["31.03", "30.06", "30.09", "31.12"][quarter - 1];
    const headers = [
      `Cari Dönem <br>01.01.${year} - ${end}.${year}`,
      `Önceki Dönem <br>01.01.${year - 1} - ${end}.${year - 1}`,
    ];
    const incomeHeaders = [...headers];
    if (quarter === 2 || quarter === 3) {
      const start = quarter === 2 ? "01.04" : "01.07";
      incomeHeaders.push(
        `Cari Dönem 3 Aylık <br>${start}.${year} - ${end}.${year}`,
        `Önceki Dönem 3 Aylık <br>${start}.${year - 1} - ${end}.${year - 1}`,
      );
    }
    const gross = 300 * quarter;
    // Last year's Q4: revenue 7000 − 5000 × 1.1 = 1500, gross profit 2500 − 2000 × 1.1 = 300 (margin 0.2).
    const [revenuePrior, grossPrior] = quarter === 4 ? [7000, 2500] : quarter === 3 ? [5000, 2000] : [7000, 3500];
    return {
      ...q2(),
      year,
      quarter,
      disclosureId: year * 100 + quarter,
      tables: [
        {
          role: "310003",
          headers: incomeHeaders,
          rows: [
            { row: 3, label: "Hasılat", values: { 4: 1000 * quarter, 5: revenuePrior, 6: 400, 7: 500 } },
            { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: gross, 5: grossPrior, 6: 100, 7: 200 } },
            { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -50 * quarter, 6: -10 } },
            { row: 33, label: "Pazarlama Giderleri", values: { 4: -30 * quarter, 6: -6 } },
            { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: { 4: -20 * quarter, 6: -4 } },
            { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: { 4: 210 * quarter, 6: 90 } },
          ],
        },
        {
          role: "520003",
          headers,
          rows: [
            { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 80 * quarter } },
            { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 40 * quarter } },
          ],
        },
      ],
    };
  }

  test("Q1 is reported, Q2 and Q3 use reported income with derived D&A, Q4 derives every component", async () => {
    await load(filing(1), filing(2), filing(3), filing(4));
    for (const [id, a, b, cash, start] of [
      // Q1: 300 − 50 − 30 − 20 + 40 = 240, 210 + 40 = 250, CFO 80.
      [202601, "240", "250", "80", "2026-01-01"],
      // Q2: D&A 80 − 44 = 36, A 100 − 10 − 6 − 4 + 36, B 90 + 36, CFO 160 − 88.
      [202602, "116", "126", "72", "2026-04-01"],
      // Q3: D&A 120 − 88 = 32, A 80 + 32, B 90 + 32, CFO 240 − 176.
      [202603, "112", "122", "64", "2026-07-01"],
      // Q4: A 210 − 35 − 21 − 14 + 28, B 147 + 28, CFO 320 − 264.
      [202604, "168", "175", "56", "2026-10-01"],
    ] as const) {
      await refreshMetrics(db, id, { cpi });
      for (const [code, value] of [
        ["ebitda_a", a],
        ["ebitda_b", b],
        ["cfo", cash],
      ] as const) {
        const m = await metric(id, code, "three_month");
        expect(m).toMatchObject({ status: "ok", value, derived: id !== 202601, period_start: start, unit: "TRY" });
        expect(String(m?.formula)).toContain(id === 202601 ? "reported" : "derived_with_cpi");
      }
    }
    for (const [id, end] of [
      [202602, "06-30"],
      [202603, "09-30"],
    ] as const) {
      // 100 / 400 and 200 / 500 come from the standalone columns despite the available earlier reports.
      expect(await metric(id, "gross_margin", "three_month", `2026-${end}`)).toMatchObject({
        value: "0.25",
        derived: false,
      });
      expect(await metric(id, "gross_margin_change", "three_month")).toMatchObject({ value: "-1500", derived: false });
    }
    const inputs = (await metric(202603, "ebitda_a", "three_month"))?.inputs as Record<string, unknown>[];
    expect(
      inputs
        .filter((i) => i.source_disclosure_id !== null)
        .map((i) => [i.input_code, i.source_disclosure_id, i.source_column_class]),
    ).toEqual([
      ["gross_profit:three_month", 202603n, "col-order-class-6"],
      ["g_and_a:three_month", 202603n, "col-order-class-6"],
      ["selling_expenses:three_month", 202603n, "col-order-class-6"],
      ["r_and_d:three_month", 202603n, "col-order-class-6"],
      ["d_and_a", 202603n, "col-order-class-4"],
      ["d_and_a:previous_year_to_date", 202602n, "col-order-class-4"],
    ]);
  });

  test("Q4 names the missing cells of both years and uses only its own full year for TTM", async () => {
    await load(filing(4, 2025), filing(4));
    await refreshMetrics(db, 202604, { cpi });
    expect(await metric(202604, "gross_margin_change", "three_month")).toMatchObject({
      status: "not_computable",
      needs: [
        "gross_profit:previous_year_to_date",
        "revenue:previous_year_to_date",
        "gross_profit:previous_year_to_date:prior_year",
        "revenue:previous_year_to_date:prior_year",
      ],
    });
    const ttm = await metric(202604, "ebitda_a_ttm", "ttm");
    expect(ttm).toMatchObject({ value: "960", formula: "ebitda_a (the report covers a full year)" });
    expect(ttm?.inputs).toContainEqual(
      expect.objectContaining({ input_code: "ebitda_a:prior_full_year", status: "not_reported", value: null }),
    );
  });

  test("a late Q3 refreshes Q4; last year's Q4 comes from the comparative columns of the same two reports (#516)", async () => {
    await load(filing(4));
    await refreshMetrics(db, 202604, { cpi });
    const margin = (year: number) => metric(202604, "gross_margin", "three_month", `${year}-12-31`);
    expect(await margin(2026)).toMatchObject({
      status: "not_computable",
      value: null,
      derived: false,
      reason_message: expect.stringContaining("2026-09-30"),
      needs: ["gross_profit:previous_year_to_date", "revenue:previous_year_to_date"],
    });
    expect(await margin(2025)).toMatchObject({
      status: "not_computable",
      reason_message: expect.stringContaining("2026-09-30"),
      needs: ["gross_profit:previous_year_to_date:prior_year", "revenue:previous_year_to_date:prior_year"],
    });
    for (const code of ["ebitda_a", "ebitda_b", "cfo", "gross_margin_change"]) {
      expect(await metric(202604, code, "three_month")).toMatchObject({
        status: "not_computable",
        derived: false,
        value: null,
        reason_message: expect.stringContaining("2026-09-30"),
      });
    }
    await load(filing(3));
    expect(await refreshMetrics(db, 202603, { cpi })).toEqual([202603, 202604]);
    // (1200 − 900 × 1.1) / (4000 − 3000 × 1.1) = 210 / 700.
    expect(await margin(2026)).toMatchObject({
      value: "0.3",
      derived: true,
      formula: expect.stringContaining("11/10"),
    });
    expect(await metric(202604, "cfo", "three_month")).toMatchObject({ value: "56", derived: true });
    // (2500 − 2000 × 1.1) / (7000 − 5000 × 1.1) = 300 / 1500, with this year's factor.
    expect(await margin(2025)).toMatchObject({
      value: "0.2",
      derived: true,
      formula: expect.stringContaining("11/10"),
    });
    const change = await metric(202604, "gross_margin_change", "three_month");
    expect(change).toMatchObject({ value: "1000", unit: "bps", derived: true }); // (0.3 − 0.2) × 10,000
    const inputs = change?.inputs as Record<string, unknown>[];
    const facts = inputs.filter((i) => i.source_disclosure_id !== null);
    expect(facts.map((i) => [i.source_disclosure_id, i.source_column_class])).toEqual([
      [202604n, "col-order-class-4"],
      [202603n, "col-order-class-4"],
      [202604n, "col-order-class-4"],
      [202603n, "col-order-class-4"],
      [202604n, "col-order-class-5"],
      [202603n, "col-order-class-5"],
      [202604n, "col-order-class-5"],
      [202603n, "col-order-class-5"],
    ]);
    // Last year's own reports change nothing.
    await load(filing(3, 2025), filing(4, 2025));
    expect(await refreshMetrics(db, 202503, { cpi })).toEqual([202503, 202504]);
    await refreshMetrics(db, 202504, { cpi });
    expect(await margin(2025)).toMatchObject({ value: "0.2" });
  });

  test("an absent Q2 column allows derivation, but an empty reported cell stays missing", async () => {
    const first = filing(1);
    const second = filing(2);
    const income = second.tables[0] as FixtureTable;
    income.headers = income.headers.slice(0, 2);
    await load(first, second);
    // (600 − 330) / (2000 − 1100) = 0.3, A = 270 − 45 − 27 − 18 + 36 = 216.
    expect(await refreshMetrics(db, 202601, { cpi })).toEqual([202601, 202602]);
    expect(await metric(202602, "gross_margin", "three_month", "2026-06-30")).toMatchObject({
      value: "0.3",
      derived: true,
    });
    expect(await metric(202602, "ebitda_a", "three_month")).toMatchObject({ value: "216", derived: true });

    const third = filing(3);
    const gross = (third.tables[0] as FixtureTable).rows.find((r) => r.row === 31);
    if (!gross) throw new Error("expected gross profit");
    delete gross.values[6];
    await load(third);
    expect(await refreshMetrics(db, 202602, { cpi })).toEqual([202602, 202603]);
    expect(await metric(202603, "gross_margin", "three_month", "2026-09-30")).toMatchObject({
      status: "not_computable",
      value: null,
      derived: false,
      needs: ["gross_profit:three_month"],
    });
  });

  test("the latest Q1 correction is used even if it leaves a cash flow row empty", async () => {
    const correction = filing(1);
    correction.disclosureId = 202610;
    correction.published = "18.08.2026 12:00:00";
    const cashFlow = correction.tables[1] as FixtureTable;
    cashFlow.rows = [{ row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: -85 } }];
    const solo = {
      ...filing(1),
      disclosureId: 202611,
      consolidation: "Konsolide Olmayan" as const,
      published: "19.08.2026 12:00:00",
    };
    await load(filing(1), filing(2), correction, solo);
    expect(await refreshMetrics(db, correction.disclosureId, { cpi })).toEqual([202610, 202602]);
    // −85 × 11/10 = −93.5 rounds to −94, so CFO is 160 − (−94) = 254.
    expect(await metric(202602, "cfo", "three_month")).toMatchObject({ value: "254", derived: true });
    for (const code of ["ebitda_a", "ebitda_b"]) {
      expect(await metric(202602, code, "three_month")).toMatchObject({
        status: "not_computable",
        derived: false,
        needs: ["d_and_a:previous_year_to_date"],
        reason_message: expect.stringContaining("raporunda gerekli değer yok"),
      });
    }
  });

  test("missing CPI does not affect reported margins or produce an estimated cash flow", async () => {
    await load(filing(1), filing(2));
    expect(await refreshMetrics(db, 202601, { cpi: CPI })).toEqual([202601, 202602]);
    expect(await metric(202602, "gross_margin", "three_month", "2026-06-30")).toMatchObject({
      value: "0.25",
      derived: false,
    });
    for (const code of ["ebitda_a", "ebitda_b", "cfo"]) {
      expect(await metric(202602, code, "three_month")).toMatchObject({
        status: "not_computable",
        value: null,
        derived: false,
        needs: ["cpi:2026-03"],
        reason_message: expect.stringContaining("TÜFE"),
      });
    }
  });
});

describe("affected periods", () => {
  test("a year-end report refreshes interim TTM only for the same company and consolidation", async () => {
    const solo = q2({ disclosureId: 9_100_003, consolidation: "Konsolide Olmayan" });
    const other = q2({ disclosureId: 9_100_004, ticker: "TSTOT" });
    await load(q2(), solo, other, fy2025());
    expect(await refreshMetrics(db, 9_100_001, { cpi: CPI })).toEqual([9_100_001, 9_100_002]);
    expect(await num(9_100_002, "ebitda_a_ttm", "ttm")).toBe(520_000);
    expect(await readMetrics(db, 9_100_003)).toEqual([]);
    expect(await readMetrics(db, 9_100_004)).toEqual([]);
  });

  test("a Q2 report does not recompute the previous year end", async () => {
    await load(fy2025(), q2());
    expect(await refreshMetrics(db, 9_100_002, { cpi: CPI })).toEqual([9_100_002]);
  });

  test("when the latest version of a year-end report fails, the next year's TTM becomes not computable", async () => {
    await load(fy2025(), q2());
    await refreshMetrics(db, 9_100_001, { cpi: CPI });
    expect(await num(9_100_002, "ebitda_a_ttm", "ttm")).toBe(520_000);
    const handle = loadInto(db, { cpi: CPI });
    await handle(
      {
        status: "failed",
        reason: "ParseError: broken",
        file: { disclosure_id: 9_100_001 } as never,
      } as never,
      {} as never,
    );
    expect(await metric(9_100_002, "ebitda_a_ttm", "ttm")).toMatchObject({ status: "not_computable" });
  });

  test("the latest of two year-end reports for the period is used: a correction once it is loaded", async () => {
    await load(fy2025(), fy2025(9_100_005, 560_000), q2());
    await refreshMetrics(db, 9_100_002, { cpi: CPI });
    expect(await num(9_100_002, "ebitda_a_ttm", "ttm")).toBe(586_000);
  });
});

test("the rebuild computes every report's metrics once all are loaded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vigil-metrics-"));
  const store = memoryStore();
  migrateStore(store);
  for (const f of [q2(), fy2025()]) {
    storeRawFile(store, new TextEncoder().encode(kapHtml(f)), { fileName: fileName(f), sourceUrl: "file:///x" });
  }
  const path = join(dir, "vigil.duckdb");
  const s = await rebuildDatabase(store, path);
  expect(s.metric_reports).toBe(2);
  const rebuilt = await connect(path);
  // The shipped CPI series is used: the TTM is computed, with the 2025 year end found although loaded second.
  const ttm = (await readMetrics(rebuilt, 9_100_002)).find((m) => m.metric_code === "ebitda_a_ttm");
  expect(ttm?.status).toBe("ok");
  close(rebuilt);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("gross_margin_change basis points rounding (#473)", () => {
  function q2WithThreeMonthMargins(disclosureId: number, revC: number, gpC: number, revP: number, gpP: number) {
    const f = q2({ disclosureId });
    const income = f.tables[1] as FixtureTable;
    income.rows = [
      { row: 3, label: "Hasılat", values: { 4: revC, 5: revP, 6: revC, 7: revP } },
      { row: 4, label: "Satışların Maliyeti", values: { 4: gpC - revC, 5: gpP - revP, 6: gpC - revC, 7: gpP - revP } },
      { row: 5, label: "TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)", values: { 4: gpC, 5: gpP, 6: gpC, 7: gpP } },
      { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: gpC, 5: gpP, 6: gpC, 7: gpP } },
      ...income.rows.filter((r) => r.row !== 3 && r.row !== 31),
    ];
    return f;
  }

  test("stores KATMR 2026/2 gross_margin_change as whole bps matching S1 delta_bps", async () => {
    const katmr = katmrFromGolden();
    await loadFiling(db, katmr);
    await refreshMetrics(db, katmr.disclosure_id, { cpi: CPI });

    const s1 = detectGrossMarginDeviation(katmr, CONFIG, MANUFACTURING);
    expect(s1).not.toBeNull();
    const stored = await metric(katmr.disclosure_id, "gross_margin_change", "three_month");
    expect(stored?.unit).toBe("bps");
    expect(stored?.value).toBe(String(s1?.summary_metrics.delta_bps));
    expect(stored?.value).toMatch(/^-?\d+$/);
    expect(stored?.formula).toBe("round((gross_margin - gross_margin:prior_year) × 10000) (half to even)");
  });

  test("rounds exact .5 bps ties half-to-even symmetrically, matching S1", async () => {
    const rev = 320_000_000;
    const cases = [
      { id: 9_100_101, gpC: 210_000_000, gpP: 160_000_000, expected: "1562" }, // +1562.5 bps -> 1562 (even)
      { id: 9_100_102, gpC: 110_000_000, gpP: 160_000_000, expected: "-1562" }, // -1562.5 bps -> -1562 (even)
      { id: 9_100_103, gpC: 230_000_000, gpP: 160_000_000, expected: "2188" }, // +2187.5 bps -> 2188 (even)
      { id: 9_100_104, gpC: 90_000_000, gpP: 160_000_000, expected: "-2188" }, // -2187.5 bps -> -2188 (even)
    ];

    for (const c of cases) {
      const filing = parse(q2WithThreeMonthMargins(c.id, rev, c.gpC, rev, c.gpP));
      await loadFiling(db, filing);
      await refreshMetrics(db, c.id, { cpi: CPI });

      const s1 = detectGrossMarginDeviation(filing, CONFIG, MANUFACTURING);
      expect(s1).not.toBeNull();
      expect(String(s1?.summary_metrics.delta_bps)).toBe(c.expected);

      const stored = await metric(c.id, "gross_margin_change", "three_month");
      expect(stored?.value).toBe(c.expected);
      expect(stored?.value).toBe(String(s1?.summary_metrics.delta_bps));
      expect(stored?.value).toMatch(/^-?\d+$/);
    }
  });
});

test("a company that does not restate for inflation gets its last twelve months as filed (#514)", async () => {
  // Cash at 31.12.2025 is 80,000 in both reports. EBITDA A: 240,000 + 400,000 − 160,000; with the CPI it is 520,000.
  await load(fy2025(9_100_001, 500_000, 80_000), q2());
  await refreshMetrics(db, 9_100_002, { cpi: CPI });
  const m = await metric(9_100_002, "ebitda_a_ttm", "ttm");
  expect(m?.value).toBe("480000");
  expect(m?.formula).not.toContain("CPI");
});
