/**
 * Twelve-month values when the company changed last year's figures between the two reports (#529). Total assets and total
 * equity at 31.12.2025, read by hand from the raw files, against the 2025/4 report in the later report's prices
 * (TÜİK: 2025-12 110.386963, 2026-03 121.47, 2026-06 129.99):
 *
 * | | 2025/4 report | later report | in later prices | difference |
 * |---|---:|---:|---:|---:|
 * | BRKO assets, 2026/2 (TL) | 2,530,796,351 | 2,677,892,299 | 2,980,227,091 | −10.1% |
 * | SELVA assets, 2026/1 (thousand TL) | 4,373,806 | 4,813,037 | 4,812,943 | 0.00% |
 * | SELVA equity, 2026/1 (thousand TL) | 2,504,858 | 2,762,708 | 2,756,349 | +0.23% |
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { balancesOf, parseKapXls, RESTATED_YEAR_END, samePresentation, ttmAccrualRatio } from "@vigil/core";
import { rawFile } from "../../../packages/core/test/helpers.ts";
import { close, connect, type Database, loadFiling } from "../src/db.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { refreshMetrics, shippedCpiSeries } from "../src/report-metrics.ts";

const BRKO = [rawFile("2025_4", "BRKO_1556789_2025_4.xls"), rawFile("2026_2", "BRKO_1668354_2026_2.xls")];
const SELVA = [rawFile("2025_4", "SELVA_1563181_2025_4.xls"), rawFile("2026_1", "SELVA_1603739_2026_1.xls")];
const KATMR = [rawFile("2025_4", "KATMR_1557851_2025_4.xls"), rawFile("2026_2", "KATMR_1651411_2026_2.xls")];
const parse = (path: string | null | undefined) => parseKapXls(readFileSync(path as string), basename(path as string));
const RESTATED = { code: "period_mismatch", message: RESTATED_YEAR_END };

describe("samePresentation", () => {
  const at = (assets: bigint, equity: bigint) => [
    { item: "total_assets", date: "2025-12-31", value: assets, unit: 1n },
    { item: "total_equity", date: "2025-12-31", value: equity, unit: 1n },
  ];
  test("both total assets and total equity must match", () => {
    expect(
      samePresentation(at(1_100_000n, 550_000n), at(1_000_000n, 500_000n), { numerator: 11n, denominator: 10n }),
    ).toBe(true);
    expect(samePresentation(at(1_000_000n, 501_000n), at(1_000_000n, 500_000n), null)).toBe(false);
    expect(samePresentation(at(1_001_000n, 500_000n), at(1_000_000n, 500_000n), null)).toBe(false);
  });
  test("an item only one report has says nothing", () => {
    expect(samePresentation(at(1_000_000n, 501_000n), at(1_000_000n, 500_000n).slice(0, 1), null)).toBe(true);
  });
});

describe.skipIf(BRKO.includes(null))("BRKO 2026/2 (raw files)", () => {
  test("S2 has no twelve-month ratio, and says why", () => {
    const [yearEnd, half] = BRKO.map(parse);
    if (!yearEnd || !half) throw new Error("no file");
    const r = ttmAccrualRatio(half, { priorYearEnd: yearEnd, cpi: shippedCpiSeries() });
    expect(r).toMatchObject({ status: "not_computable", reason: RESTATED });
  });

  test("a year-end report needs no other report, so it keeps its ratio", () => {
    const yearEnd = parse(BRKO[0]);
    const changed = {
      ...yearEnd,
      facts: yearEnd.facts.map((f) => ({ ...f, normalized_value_tl: f.normalized_value_tl * 3n })),
    };
    expect(ttmAccrualRatio(yearEnd, { priorYearEnd: changed, cpi: shippedCpiSeries() }).status).toBe("ok");
  });
});

describe.skipIf(SELVA.includes(null))("SELVA 2026/1 (raw files): only equity differs", () => {
  let db: Database;
  beforeEach(async () => {
    db = await connect(":memory:");
  });
  afterEach(() => close(db));

  test("total assets alone would not show it", () => {
    const [yearEnd, quarter] = SELVA.map(parse);
    if (!yearEnd || !quarter) throw new Error("no file");
    const cpi = shippedCpiSeries();
    const index = (month: string) => BigInt(Math.round(Number(cpi.values.get(month)?.index) * 1e6));
    const factor = { numerator: index("2026-03"), denominator: index("2025-12") };
    const assets = (f: typeof yearEnd) => balancesOf(f).filter((b) => b.item === "total_assets");
    expect(samePresentation(assets(quarter), assets(yearEnd), factor)).toBe(true);
    expect(samePresentation(balancesOf(quarter), balancesOf(yearEnd), factor)).toBe(false);
  });

  test("twelve-month EBITDA and net debt / EBITDA are not computable; the year to date stays", async () => {
    for (const path of SELVA) {
      const filing = parse(path);
      await loadFiling(db, filing);
      await refreshMetrics(db, filing.disclosure_id);
    }
    const metrics = await readMetrics(db, 1_603_739);
    const of = (code: string, period: string) =>
      metrics.find((m) => m.metric_code === code && m.period_type === period);
    expect(of("ebitda_a_ttm", "ttm")).toMatchObject({
      status: "not_computable",
      reason_code: RESTATED.code,
      reason_message: RESTATED.message,
    });
    expect(of("net_debt_to_ebitda", "ttm")?.status).toBe("not_computable");
    expect(of("ebitda_a", "cumulative")?.status).toBe("ok");
  });
});

describe.skipIf(KATMR.includes(null))("KATMR 2026/2 (raw files): the same presentation", () => {
  test("S2 keeps the ratio worked out by hand in packages/core/test/s2-accrual.test.ts", () => {
    const [yearEnd, half] = KATMR.map(parse);
    if (!yearEnd || !half) throw new Error("no file");
    const r = ttmAccrualRatio(half, { priorYearEnd: yearEnd, cpi: shippedCpiSeries() });
    if (r.status !== "ok") throw new Error("expected a ratio");
    expect(r.value.accruals).toBe(1_156_225_774n);
    expect(r.value.ratio).toBeCloseTo(0.0749227, 7);
  });
});
