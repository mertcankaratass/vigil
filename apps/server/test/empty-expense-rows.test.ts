/**
 * An empty expense row in EBITDA A (#528, decision 0020): 0 when the operating profit of the same report and column
 * adds up without it, otherwise EBITDA A stays not computable. Reports are synthetic; every value is worked out by
 * hand. The CPI factor from 2025-12 to 2026-06 is 1.1, from 2026-03 to 2026-06 it is 110 / 105.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MetricsResponse } from "@vigil/api-types";
import { operatingProfitAddsUp, parseCpiCsv, parseKapXls } from "@vigil/core";
import { createApp } from "../src/api/app.ts";
import { metricRoutes } from "../src/api/metrics.ts";
import { close, connect, type Database, loadFiling } from "../src/db.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";
import { type FixtureFiling, fileName, kapHtml } from "./fixtures/index.ts";

const cpi = parseCpiCsv(
  [
    "month,index,base,source,series_code,retrieved_at",
    ...["2025-12,100", "2026-03,105", "2026-06,110"].map((v) => `${v},2025=100,test,TEST,2026-11-14T00:00:00Z`),
  ].join("\n"),
);

type Row = Record<number, number>;
interface Income {
  gross: Row;
  admin?: Row;
  selling?: Row;
  rd?: Row;
  operating: Row;
  da?: Row;
}

function filing(id: number, year: number, quarter: number, income: Income, multiplier = 1n): FixtureFiling {
  const month = String(quarter * 3).padStart(2, "0");
  const day = quarter === 2 || quarter === 3 ? "30" : "31";
  const headers = [
    `Cari Dönem <br>01.01.${year} - ${day}.${month}.${year}`,
    `Önceki Dönem <br>01.01.${year - 1} - ${day}.${month}.${year - 1}`,
  ];
  if (quarter === 2) {
    headers.push(
      `Cari Dönem 3 Aylık <br>01.04.${year} - 30.06.${year}`,
      `Önceki Dönem 3 Aylık <br>01.04.${year - 1} - 30.06.${year - 1}`,
    );
  }
  const rows = [
    { row: 3, label: "Hasılat", values: { 4: 1_000 } },
    { row: 31, label: "BRÜT KAR (ZARAR)", values: income.gross },
    { row: 32, label: "Genel Yönetim Giderleri", values: income.admin ?? {} },
    { row: 33, label: "Pazarlama Giderleri", values: income.selling ?? {} },
    { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: income.rd ?? {} },
    { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: income.operating },
  ].filter((r) => Object.keys(r.values).length > 0);
  return {
    ticker: "TSTMT",
    disclosureId: id,
    year,
    quarter,
    family: "general",
    unit: multiplier === 1n ? "TL" : "1.000 TL",
    multiplier,
    consolidation: "Konsolide",
    published: `${10 + quarter}.${quarter === 4 ? "03" : "08"}.${quarter === 4 ? year + 1 : year} 19:05:18`,
    tables: [
      { role: "310003", headers, rows },
      {
        role: "520003",
        headers: headers.slice(0, 2),
        rows: [
          { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 80 } },
          ...(income.da
            ? [{ row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: income.da }]
            : []),
        ],
      },
    ],
  };
}

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
});
afterEach(() => close(db));

async function load(...filings: FixtureFiling[]) {
  for (const f of filings) await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
}

async function metric(id: number, code: string, period: string) {
  await refreshMetrics(db, id, { cpi });
  return (await readMetrics(db, id)).find((m) => m.metric_code === code && m.period_type === period);
}

/** Half year: no R&D row, 300 − 50 − 30 = 220 in the year to date, 150 − 25 − 15 = 110 in the quarter. */
const HALF: Income = {
  gross: { 4: 300, 5: 200, 6: 150 },
  admin: { 4: -50, 5: -40, 6: -25 },
  selling: { 4: -30, 5: -20, 6: -15 },
  operating: { 4: 220, 5: 140, 6: 110 },
  da: { 4: 40, 5: 30 },
};

describe("the operating profit check", () => {
  const amounts = (values: Record<number, bigint>) => (row: number) => values[row];

  test("rows 31 to 37 with their signs, the empty ones left out", () => {
    expect(operatingProfitAddsUp(amounts({ 31: 300n, 32: -50n, 35: 12n, 36: -7n, 38: 255n }), 1n)).toBe(true);
    expect(operatingProfitAddsUp(amounts({ 31: 300n, 32: -50n, 38: 200n }), 1n)).toBe(false);
  });

  test("the tolerance is one reporting unit for each of the seven rows", () => {
    for (const unit of [1n, 1_000n]) {
      expect(operatingProfitAddsUp(amounts({ 31: 300n * unit, 38: 293n * unit }), unit)).toBe(true);
      expect(operatingProfitAddsUp(amounts({ 31: 300n * unit, 38: 293n * unit - 1n }), unit)).toBe(false);
      expect(operatingProfitAddsUp(amounts({ 31: 300n * unit, 38: 307n * unit + 1n }), unit)).toBe(false);
    }
  });

  test("without gross profit or operating profit there is nothing to check against", () => {
    expect(operatingProfitAddsUp(amounts({ 31: 300n }), 1n)).toBe(false);
    expect(operatingProfitAddsUp(amounts({ 38: 0n }), 1n)).toBe(false);
  });
});

describe("the year to date", () => {
  test("empty R&D counts as 0 when the total adds up; the input stays not reported", async () => {
    await load(filing(1, 2026, 2, HALF));
    const m = await metric(1, "ebitda_a", "cumulative");
    expect(m).toMatchObject({ status: "ok", value: "260" }); // 300 − 50 − 30 + 40
    expect(m?.inputs).toContainEqual(
      expect.objectContaining({ input_code: "r_and_d", status: "not_reported", value: null }),
    );
    expect(await metric(1, "ebitda_b_minus_a", "cumulative")).toMatchObject({ status: "ok", value: "0" });
  });

  test("empty R&D stays missing when the total does not add up", async () => {
    await load(filing(1, 2026, 2, { ...HALF, operating: { 4: 200, 5: 140, 6: 110 } }));
    expect(await metric(1, "ebitda_a", "cumulative")).toMatchObject({ status: "not_computable", needs: ["r_and_d"] });
  });

  test("selling and R&D both empty", async () => {
    await load(filing(1, 2026, 2, { gross: { 4: 300 }, admin: { 4: -50 }, operating: { 4: 250 }, da: { 4: 40 } }));
    expect(await metric(1, "ebitda_a", "cumulative")).toMatchObject({ status: "ok", value: "290" });
  });

  test("empty depreciation is never 0", async () => {
    await load(filing(1, 2026, 2, { ...HALF, da: undefined }));
    expect(await metric(1, "ebitda_a", "cumulative")).toMatchObject({ status: "not_computable", needs: ["d_and_a"] });
  });

  test("a report in thousands uses its own unit for the tolerance", async () => {
    const at = (operating: number) =>
      filing(operating, 2026, 2, { ...HALF, operating: { ...HALF.operating, 4: operating } }, 1_000n);
    await load(at(227));
    expect(await metric(227, "ebitda_a", "cumulative")).toMatchObject({ status: "ok", value: "260000" });
    await load(at(228));
    expect(await metric(228, "ebitda_a", "cumulative")).toMatchObject({ status: "not_computable" });
  });
});

describe("the three months", () => {
  const Q1: Income = {
    gross: { 4: 105 },
    admin: { 4: -21 },
    selling: { 4: -10 },
    operating: { 4: 74 },
    da: { 4: 21 },
  };

  test("the quarter's own column is checked, not the year to date", async () => {
    await load(filing(1, 2026, 1, Q1), filing(2, 2026, 2, HALF));
    // D&A: 40 − 21 × 110 / 105 = 18; 150 − 25 − 15 + 18.
    expect(await metric(2, "ebitda_a", "three_month")).toMatchObject({ status: "ok", value: "128" });
    await load(filing(3, 2026, 2, { ...HALF, operating: { 4: 220, 5: 140, 6: 90 } }));
    expect(await metric(3, "ebitda_a", "cumulative")).toMatchObject({ status: "ok", value: "260" });
    expect(await metric(3, "ebitda_a", "three_month")).toMatchObject({
      status: "not_computable",
      needs: ["r_and_d:three_month"],
    });
  });

  // Without the three-month column, every row is the year to date minus the previous report's.
  const cumulativeOnly = (income: Income): Income => ({
    ...income,
    gross: { 4: income.gross[4] as number },
    admin: { 4: income.admin?.[4] as number },
    selling: { 4: income.selling?.[4] as number },
    operating: { 4: income.operating[4] as number },
    da: { 4: income.da?.[4] as number },
  });

  test("derived across two reports, each checked on its own", async () => {
    await load(filing(1, 2026, 1, Q1), filing(2, 2026, 2, cumulativeOnly(HALF)));
    // Gross 300 − 110 = 190, admin −50 + 22 = −28, selling −30 + 10.48 → −30 + 10 = −20, R&D 0, D&A 18.
    expect(await metric(2, "ebitda_a", "three_month")).toMatchObject({ status: "ok", value: "160" });
  });

  test("R&D filed in the first quarter only: the empty half-year row counts as 0, the filed one as it is", async () => {
    await load(
      filing(1, 2026, 1, { ...Q1, rd: { 4: -21 }, operating: { 4: 53 } }),
      filing(2, 2026, 2, cumulativeOnly(HALF)),
    );
    // As above, and R&D 0 − (−21 × 110 / 105) = +22.
    expect(await metric(2, "ebitda_a", "three_month")).toMatchObject({ status: "ok", value: "182" });
  });

  test("a previous report that does not add up leaves the quarter not computable", async () => {
    await load(filing(1, 2026, 1, { ...Q1, operating: { 4: 50 } }), filing(2, 2026, 2, cumulativeOnly(HALF)));
    expect(await metric(2, "ebitda_a", "three_month")).toMatchObject({
      status: "not_computable",
      needs: ["r_and_d:previous_year_to_date"],
    });
  });
});

describe("the last twelve months", () => {
  /** 2025: 500 − 90 − 50 + 70 = 430, no R&D row. */
  const YEAR: Income = {
    gross: { 4: 500 },
    admin: { 4: -90 },
    selling: { 4: -50 },
    operating: { 4: 360 },
    da: { 4: 70 },
  };

  test("all three parts count the empty row as 0 and the formula names the earlier ones", async () => {
    await load(filing(1, 2025, 4, YEAR), filing(2, 2026, 2, HALF));
    const m = await metric(2, "ebitda_a_ttm", "ttm");
    // 260 + 430 × 1.1 − (200 − 40 − 20 + 30) = 260 + 473 − 170.
    expect(m).toMatchObject({ status: "ok", value: "563" });
    expect(m?.formula).toContain("(not reported, counted as 0: r_and_d:prior_full_year, r_and_d:prior_year_to_date)");
  });

  test("a year-end report that does not add up leaves it not computable", async () => {
    await load(filing(1, 2025, 4, { ...YEAR, operating: { 4: 300 } }), filing(2, 2026, 2, HALF));
    expect(await metric(2, "ebitda_a_ttm", "ttm")).toMatchObject({ status: "not_computable" });
  });

  test("last year's comparative column is checked too", async () => {
    const broken = { ...HALF, operating: { 4: 220, 5: 100, 6: 110 } };
    await load(filing(1, 2025, 4, YEAR), filing(2, 2026, 2, broken));
    expect(await metric(2, "ebitda_a", "cumulative")).toMatchObject({ status: "ok", value: "260" });
    expect(await metric(2, "ebitda_a_ttm", "ttm")).toMatchObject({ status: "not_computable" });
  });
});

test("GET /v1/companies/:code/metrics says which input was counted as 0, only when the value was computed", async () => {
  await load(filing(1, 2026, 2, { ...HALF, operating: { 4: 220, 5: 140, 6: 90 } }));
  await refreshMetrics(db, 1, { cpi });
  const app = createApp({ routes: [metricRoutes(db)], isReady: () => true });
  const res = await app.fetch(new Request("http://127.0.0.1/v1/companies/TSTMT/metrics"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as MetricsResponse;
  const step = (period: string, id: string) => {
    const value = body.metrics.find((m) => m.id === "ebitda_a" && m.value.period?.type === period)?.value;
    const calculation = value && "calculation" in value ? value.calculation : undefined;
    const found = calculation?.steps.find((s) => s.id === id);
    return found && "value" in found ? found.value : undefined;
  };
  expect(step("cumulative", "r_and_d")).toEqual({
    status: "not_reported",
    value: null,
    unit: "TRY",
    counted_as_zero: "Esas faaliyet kârı bu kalem olmadan da tutuyor.",
  });
  expect(step("three_month", "r_and_d:three_month")).toEqual({ status: "not_reported", value: null, unit: "TRY" });
});
