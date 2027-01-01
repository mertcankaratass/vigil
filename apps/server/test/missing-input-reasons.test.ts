/**
 * Why an input of a metric is missing (#573, #581), read from `GET /v1/companies/{code}/metrics`. "The company left the
 * cell empty" (`not_reported`) is only for a cell of a statement that was read. The expected answers follow from which
 * reports are loaded and which cells they have, as docs/API.md describes the three cases.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import type { Metric, MetricsResponse, Value } from "@vigil/api-types";
import { metricRoutes } from "../src/api/metrics.ts";
import { migrate } from "../src/migrate.ts";
import { MIGRATIONS } from "../src/schema.ts";
import { type ApiHarness, apiHarness } from "./api-harness.ts";
import type { FixtureFiling, FixtureTable } from "./fixtures/index.ts";

type Quarter = 1 | 2 | 4;
const END = { 1: "31.03", 2: "30.06", 4: "31.12" } as const;
const ID = { q2: 9_573_002, q1: 9_573_001, yearEnd: 9_573_000 };

const periods = (quarter: Quarter, year: number) => [
  `Cari Dönem <br>01.01.${year} - ${END[quarter]}.${year}`,
  `Önceki Dönem <br>01.01.${year - 1} - ${END[quarter]}.${year - 1}`,
];

/** The cumulative cash flow statement; a row without a value is a cell the company left empty. */
const cashFlow = (quarter: Quarter, year: number, cfo: number | undefined, role = "520003"): FixtureTable => ({
  role,
  headers: periods(quarter, year),
  rows: [
    {
      row: 2,
      label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI",
      values: cfo === undefined ? {} : { 4: cfo, 5: 10_000 },
    },
    { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 4_000 * quarter, 5: 3_000 } },
  ],
});

const income = (quarter: Quarter, year: number, role = "310003"): FixtureTable => ({
  role,
  headers: periods(quarter, year),
  rows: [
    { row: 3, label: "Hasılat", values: { 4: 100_000 * quarter, 5: 90_000 } },
    { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: 30_000 * quarter, 5: 25_000 } },
    { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -5_000 * quarter, 5: -4_000 } },
    { row: 33, label: "Pazarlama Giderleri", values: { 4: -3_000 * quarter, 5: -2_000 } },
    { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: { 4: -2_000 * quarter, 5: -1_000 } },
  ],
});

function filing(quarter: Quarter, year: number, disclosureId: number, tables: FixtureTable[]): FixtureFiling {
  return {
    ticker: "TSTWH",
    disclosureId,
    year,
    quarter,
    family: "general",
    unit: "TL",
    multiplier: 1n,
    consolidation: "Konsolide",
    published: "17.08.2026 19:05:18",
    tables,
  };
}

const Q2 = filing(2, 2026, ID.q2, [income(2, 2026), cashFlow(2, 2026, 50_000)]);
const Q1 = filing(1, 2026, ID.q1, [income(1, 2026), cashFlow(1, 2026, 20_000)]);
const YEAR_END = filing(4, 2025, ID.yearEnd, [income(4, 2025), cashFlow(4, 2025, 80_000)]);

let api: ApiHarness | undefined;
afterEach(() => {
  api?.close();
  api = undefined;
});

/** The metrics of the 2026/2 report when these reports are loaded. */
async function metricsWith(...filings: FixtureFiling[]): Promise<Metric[]> {
  api = await apiHarness({ filings, routes: (db) => [metricRoutes(db)] });
  const r = await api.get<MetricsResponse>(`/v1/companies/${Q2.ticker}/metrics?period=2026-2`);
  expect(r.status).toBe(200);
  return r.body.metrics;
}

function metric(metrics: Metric[], id: string, type: string): Metric {
  const found = metrics.filter((m) => m.id === id && m.value.period?.type === type);
  expect(found).toHaveLength(1);
  return found[0] as Metric;
}
/** The inputs a metric lists; the last step of a computed metric is its result, not an input. */
function inputsOf(m: Metric): { id: string; value: Value }[] {
  const steps = m.value.status === "not_reported" ? [] : (m.value.calculation?.steps ?? []);
  return steps.flatMap((s) => ("value" in s ? [{ id: s.id, value: s.value }] : []));
}
const input = (m: Metric, id: string) => inputsOf(m).find((i) => i.id === id)?.value;

const reasonOf = (v: Value | undefined) => (v?.status === "not_computable" ? v.reason : undefined);

const notLoaded = (year: number, quarter: number, id: string): Value => ({
  status: "not_computable",
  value: null,
  unit: "TRY",
  reason: {
    code: "missing_input",
    message: `Şirketin ${year} yılı ${quarter}. çeyrek raporu (Konsolide) yüklü değil.`,
    needs: [id],
    report: `${year}-${quarter}`,
  },
});
const notRead = (statement: string): Value => ({
  status: "not_computable",
  value: null,
  unit: "TRY",
  reason: { code: "template_not_supported", message: expect.stringContaining(statement), needs: [] },
});
const LEFT_EMPTY: Value = { status: "not_reported", value: null, unit: "TRY" };

describe("the report with the input is not loaded", () => {
  test("the previous quarter: the input and the metric name it", async () => {
    const cfo = metric(await metricsWith(Q2), "cfo", "three_month");
    expect(input(cfo, "cfo")).toMatchObject({ status: "ok", value: "50000" });
    expect(input(cfo, "cfo:previous_year_to_date")).toEqual(notLoaded(2026, 1, "cfo:previous_year_to_date"));
    expect(reasonOf(cfo.value)).toMatchObject({ code: "missing_input", report: "2026-1" });
  });

  test("the previous year end: the input, the metric, and the ratio that uses it name it", async () => {
    const metrics = await metricsWith(Q2);
    const ttm = metric(metrics, "ebitda_a_ttm", "ttm");
    expect(input(ttm, "ebitda_a:prior_full_year")).toEqual(notLoaded(2025, 4, "ebitda_a:prior_full_year"));
    expect(reasonOf(ttm.value)).toMatchObject({ code: "missing_input", report: "2025-4" });
    const ratio = metric(metrics, "net_debt_to_ebitda", "ttm");
    expect(reasonOf(ratio.value)).toMatchObject({ code: "missing_input", report: "2025-4" });
  });

  test("once the reports are loaded, no input and no metric says so", async () => {
    const metrics = await metricsWith(YEAR_END, Q1, Q2);
    expect(metric(metrics, "cfo", "three_month").value.status).toBe("ok");
    expect(metric(metrics, "ebitda_a_ttm", "ttm").value.status).toBe("ok");
    expect(JSON.stringify(metrics)).not.toContain("yüklü değil");
    for (const m of metrics) {
      expect(reasonOf(m.value)?.report).toBeUndefined();
      for (const i of inputsOf(m)) expect(reasonOf(i.value)?.report).toBeUndefined();
    }
  });

  test("a report with another consolidation does not count as the missing one", async () => {
    const solo = { ...Q1, consolidation: "Konsolide Olmayan" as const };
    const cfo = metric(await metricsWith(solo, Q2), "cfo", "three_month");
    expect(input(cfo, "cfo:previous_year_to_date")).toEqual(notLoaded(2026, 1, "cfo:previous_year_to_date"));
  });
});

describe("the company left the cell empty", () => {
  test("in the report itself", async () => {
    const fcf = metric(await metricsWith(Q2), "fcf", "cumulative"); // the filing has no capital expenditure
    expect(input(fcf, "capex")).toEqual(LEFT_EMPTY);
    expect(reasonOf(fcf.value)).toEqual({ code: "missing_input", message: expect.any(String), needs: ["capex"] });
  });

  test("in the previous quarter's report, which is loaded", async () => {
    const empty = { ...Q1, tables: [income(1, 2026), cashFlow(1, 2026, undefined)] };
    const cfo = metric(await metricsWith(empty, Q2), "cfo", "three_month");
    expect(input(cfo, "cfo:previous_year_to_date")).toEqual(LEFT_EMPTY);
    expect(reasonOf(cfo.value)?.code).toBe("missing_input");
    expect(reasonOf(cfo.value)?.report).toBeUndefined(); // loading a report would not help
  });
});

describe("Vigil does not compute metrics from the statement", () => {
  test("a holding's income statement, while its cash flow statement is read", async () => {
    const holding = {
      ...Q2,
      family: "holding" as const,
      tables: [income(2, 2026, "310004"), cashFlow(2, 2026, 50_000)],
    };
    const metrics = await metricsWith(holding);
    const ebitda = metric(metrics, "ebitda_a", "cumulative");
    for (const id of ["gross_profit", "g_and_a", "selling_expenses", "r_and_d"]) {
      expect(input(ebitda, id)).toEqual(notRead("bu raporun gelir tablosundan"));
    }
    expect(input(ebitda, "d_and_a")).toMatchObject({ status: "ok", value: "8000" });
  });

  test("a direct cash flow statement", async () => {
    const direct = { ...Q2, tables: [income(2, 2026), cashFlow(2, 2026, 50_000, "510011")] };
    const fcf = metric(await metricsWith(direct), "fcf", "cumulative");
    expect(input(fcf, "cfo")).toEqual(notRead("bu raporun nakit akış tablosundan"));
    expect(input(fcf, "capex")).toEqual(notRead("bu raporun nakit akış tablosundan"));
  });

  test("a direct cash flow statement in the previous quarter's report: no report is asked for", async () => {
    const direct = { ...Q1, tables: [income(1, 2026), cashFlow(1, 2026, 20_000, "510011")] };
    const cfo = metric(await metricsWith(direct, Q2), "cfo", "three_month");
    expect(input(cfo, "cfo:previous_year_to_date")).toEqual(notRead("önceki çeyrek raporunun nakit akış tablosundan"));
    expect(reasonOf(cfo.value)?.report).toBeUndefined();
  });
});

test("a changed year end is a period mismatch and asks for no report: it is loaded", async () => {
  const assets = (headers: string[], values: Record<number, number>): FixtureTable => ({
    role: "210015",
    headers,
    rows: [{ row: 129, label: "TOPLAM VARLIKLAR", values }],
  });
  // Total assets on 2025-12-31: 1,000 in the year-end report, 900,000 in this one, far more than inflation explains.
  const changed = {
    ...Q2,
    tables: [
      assets(["Cari Dönem <br>30.06.2026", "Önceki Dönem <br>31.12.2025"], { 4: 950_000, 5: 900_000 }),
      ...Q2.tables,
    ],
  };
  const yearEnd = {
    ...YEAR_END,
    tables: [
      assets(["Cari Dönem <br>31.12.2025", "Önceki Dönem <br>31.12.2024"], { 4: 1_000, 5: 900 }),
      ...YEAR_END.tables,
    ],
  };
  const ttm = metric(await metricsWith(yearEnd, changed), "ebitda_a_ttm", "ttm");
  expect(reasonOf(ttm.value)?.code).toBe("period_mismatch");
  expect(reasonOf(ttm.value)?.report).toBeUndefined();
});

test("a first quarter that does not cover three months: no earlier report of the year exists", async () => {
  const headers = ["Cari Dönem <br>01.02.2026 - 31.03.2026", "Önceki Dönem <br>01.01.2025 - 31.03.2025"];
  const short = { ...Q1, tables: Q1.tables.map((t) => ({ ...t, headers })) };
  api = await apiHarness({ filings: [short], routes: (db) => [metricRoutes(db)] });
  const r = await api.get<MetricsResponse>(`/v1/companies/${short.ticker}/metrics?period=2026-1`);
  const cfo = metric(r.body.metrics, "cfo", "three_month");
  expect(cfo.value.status).toBe("not_computable");
  expect(reasonOf(cfo.value)?.report).toBeUndefined();
  const before = input(cfo, "cfo:previous_year_to_date");
  expect(reasonOf(before)?.message).toBe("Bu dönemden önceki aylar için rapor yok.");
  expect(reasonOf(before)?.report).toBeUndefined();
});

describe("migration 13", () => {
  test("keeps the stored metrics and inputs; their new columns are empty", async () => {
    const con = await (await DuckDBInstance.create(":memory:")).connect();
    await migrate(
      con,
      MIGRATIONS.filter((m) => m.version <= 12),
    );
    await con.run(`
      INSERT INTO companies (company_code) VALUES ('TSTWH');
      INSERT INTO reports (disclosure_id, company_code, raw_ticker_group, year, quarter, consolidation_type,
        template_family, scale_unit, scale_multiplier, has_tms29_monetary_item, filepath, fact_count, loaded_at)
      VALUES (1, 'TSTWH', 'TSTWH', 2026, 2, 'consolidated', 'general', 'TL', 1, true, 'x.xls', 10, now()::TIMESTAMP);
      INSERT INTO metrics (disclosure_id, company_code, metric_code, period_type, period_end, status, unit, reason_code,
        reason_message, needs, formula, definition_version, computed_at, derived)
      VALUES (1, 'TSTWH', 'cfo', 'three_month', '2026-06-30', 'not_computable', 'TRY', 'missing_input', 'eski', ['cfo'],
        'cfo', '2026-12-27.3', now()::TIMESTAMP, false);
      INSERT INTO metric_inputs (disclosure_id, metric_code, period_type, period_end, position, input_code, status, unit)
      VALUES (1, 'cfo', 'three_month', '2026-06-30', 0, 'cfo', 'not_computable', 'TRY')`);
    expect(await migrate(con)).toContain(13);
    const read = async (sql: string) => (await con.runAndReadAll(sql)).getRowObjectsJS();
    expect(await read("SELECT reason_message, needed_report FROM metrics")).toEqual([
      { reason_message: "eski", needed_report: null },
    ]);
    expect(await read("SELECT input_code, reason_code, reason_message, needed_report FROM metric_inputs")).toEqual([
      { input_code: "cfo", reason_code: null, reason_message: null, needed_report: null },
    ]);
    con.closeSync();
  });

  test("the API answers for an input stored before it: missing, without a made-up cause", async () => {
    await metricsWith(Q2);
    const { db, get } = api as ApiHarness;
    await db.con.run("UPDATE metric_inputs SET reason_code = NULL, reason_message = NULL, needed_report = NULL");
    await db.con.run("UPDATE metrics SET needed_report = NULL");
    const r = await get<MetricsResponse>(`/v1/companies/${Q2.ticker}/metrics?period=2026-2`);
    expect(r.status).toBe(200);
    const before = input(metric(r.body.metrics, "cfo", "three_month"), "cfo:previous_year_to_date");
    expect(before?.status).toBe("not_computable");
    expect(reasonOf(before)?.code).toBe("missing_input");
    expect(reasonOf(before)?.message).toMatch(/hesaplanamadı\.$/);
    expect(reasonOf(before)?.report).toBeUndefined();
  });
});
