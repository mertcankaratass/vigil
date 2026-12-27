/**
 * S1 for first-quarter reports (#524), which have no separate 3-month columns: their year to date (columns 4 and 5) is
 * the quarter. Worked out by hand from the raw cells, in TL:
 *
 * | 2026/1 | Gross profit | Revenue | Margin | Total assets |
 * |---|---:|---:|---:|---:|
 * | ALKIM | 41,721,079 | 1,238,367,115 | 3.369% | 6,853,732,400 |
 * | ALKIM, a year earlier | 222,017,003 | 1,326,890,140 | 16.732% | |
 * | KATMR | 307,228,241 | 634,776,676 | 48.399% | 15,093,930,225 |
 * | KATMR, a year earlier | 310,181,946 | 690,582,893 | 44.916% | |
 *
 * ALKIM: −1,336 bps, worth −165,484,135 TL, 2.41% of total assets. KATMR: +348 bps, below the threshold: no finding.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import { detectGrossMarginDeviation } from "../src/signals.ts";
import { CONFIG, MANUFACTURING, rawFile } from "./helpers.ts";

const ALKIM = rawFile("2026_1", "ALKIM_1605187_2026_1.xls");
const KATMR = rawFile("2026_1", "KATMR_1605154_2026_1.xls");
const load = (path: string | null) => parseKapXls(readFileSync(path as string), basename(path as string));
const detect = (f: ParsedFiling) => detectGrossMarginDeviation(f, CONFIG, MANUFACTURING);

describe.skipIf(ALKIM === null || KATMR === null)("2026/1 (raw files)", () => {
  test("ALKIM: the finding, from the year-to-date columns", () => {
    const s = detect(load(ALKIM));
    expect(s?.summary_metrics).toMatchObject({
      delta_bps: -1336,
      current_q_revenue_tl: 1_238_367_115n,
      prior_year_q_revenue_restated_tl: 1_326_890_140n,
      margin_effect_tl: -165_484_135n,
      total_assets_tl: 6_853_732_400n,
      effect_share_of_total_assets: -0.024145,
    });
    expect(s?.evidence_chain.map((e) => [e.metric, e.column_class])).toEqual([
      ["commercial_gross_profit_current_q", "col-order-class-4"],
      ["revenue_current_q", "col-order-class-4"],
      ["commercial_gross_profit_prior_year_q_restated", "col-order-class-5"],
      ["revenue_prior_year_q_restated", "col-order-class-5"],
      ["total_assets", "col-order-class-4"],
    ]);
    expect(s?.formula).toBe("commercial_gross_profit (row-5) / revenue (row-3) [col-4 vs col-5]");
  });

  test("KATMR: below the threshold, no finding", () => {
    expect(detect(load(KATMR))).toBeNull();
  });

  test("year-to-date columns longer than three months are never taken for a quarter", () => {
    const f = load(ALKIM);
    const facts = f.facts.map((x) => (x.period_type === "Q_STANDALONE" ? { ...x, period_type: "YTD_CUMULATIVE" } : x));
    expect(detect({ ...f, facts } as ParsedFiling)).toBeNull();
  });
});
