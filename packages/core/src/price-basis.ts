/**
 * Whether a company restates for inflation (#514). Under IAS 29 (TMS 29) every report is in the prices of its own
 * period end, so an amount from an older report is brought to current prices with the CPI (decision 0014). A company
 * whose functional currency is not TL (EREGL, THYAO, ENKAI, …) does not restate: its earlier figures appear unchanged
 * in the next report, and a CPI factor would be wrong.
 *
 * The filings say which it is: both reports show some balance sheet date in common (the previous year end). On 2026/2
 * against 2025/4, total assets at 31.12.2025 were 1.1776 times the earlier figure, the CPI factor, for 555 companies
 * and unchanged for 37. For 36 of the 37 the quarters could be checked: 6M − Q2 was the 1st quarter report's value in
 * all 36, against 1 in 485 of the companies that restate.
 */
import type { Fraction } from "./cpi.ts";
import type { ParsedFiling } from "./parser.ts";
import { canonicalFact, defaultRowMaps, resolveRows } from "./row-map.ts";
import { applyFactor } from "./ttm.ts";

/** A balance at a date, in whole TL, with the unit its report rounds to. */
export interface BalanceAt {
  item: string;
  date: string | null;
  value: bigint;
  unit: bigint;
}

/** Items compared: two totals, and cash, which a reclassification rarely touches. */
export const PRICE_BASIS_ITEMS = ["total_assets", "total_equity", "cash_and_equivalents"] as const;

/**
 * False when a balance both reports show for the same date is unchanged: the company does not restate, and amounts of
 * the older report are used as filed. True otherwise, also when the reports have no date in common. "Unchanged" allows
 * two units of the reporting scale and 0.01%, what rounding explains; the CPI factor of a single month is far above it.
 */
export function restatesForInflation(later: readonly BalanceAt[], earlier: readonly BalanceAt[]): boolean {
  const abs = (n: bigint) => (n < 0n ? -n : n);
  return !later.some((l) =>
    earlier.some((e) => {
      if (l.item !== e.item || l.date === null || l.date !== e.date || e.value === 0n) return false;
      const unit = l.unit > e.unit ? l.unit : e.unit;
      return Number(abs(l.value - e.value)) <= 2 * Number(unit) + 0.0001 * Number(abs(e.value));
    }),
  );
}

/**
 * Whether two reports present the previous year end the same way: total assets and total equity at a common date are the
 * earlier amounts times `factor` (null: as filed), within rounding. When they are not, the company restated that year
 * between the two reports, and figures of the year from one report cannot be subtracted from the other's (#507, #529).
 * True when the reports have no such amount in common, as nothing then speaks against it.
 *
 * Equity catches a corrected result that leaves total assets alone (ZGYO, SELVA). The year's profit within equity is no
 * use: companies move it to and from retained earnings while equity stays the same (KATMR, 23%). Two balances cannot
 * show a reclassification between lines of the income or cash flow statement.
 */
export function samePresentation(
  later: readonly BalanceAt[],
  earlier: readonly BalanceAt[],
  factor: Fraction | null,
): boolean {
  return later.every((l) => {
    if ((l.item !== "total_assets" && l.item !== "total_equity") || l.date === null) return true;
    const e = earlier.find((x) => x.item === l.item && x.date === l.date);
    if (e === undefined) return true;
    const expected = factor === null ? e.value : applyFactor(e.value, factor);
    const unit = l.unit > e.unit ? l.unit : e.unit;
    const gap = Math.abs(Number(l.value - expected));
    return gap <= 2 * Number(unit) + 0.0001 * Math.abs(Number(expected));
  });
}

/** Why a twelve-month value is not computable when `samePresentation` is false (#529). */
export const RESTATED_YEAR_END =
  "Son 12 ay hesaplanamaz: şirket geçen yıl sonunun rakamlarını bu raporda değiştirmiş; iki raporun rakamları birbirinden çıkarılamaz.";

/** The balances of a filing that `restatesForInflation` compares, at every date the filing shows. */
export function balancesOf(filing: ParsedFiling): BalanceAt[] {
  const rows = resolveRows(filing, defaultRowMaps());
  return PRICE_BASIS_ITEMS.flatMap((item) =>
    ["col-order-class-4", "col-order-class-5"].flatMap((column) => {
      const f = canonicalFact(filing, rows, item, column);
      return f === undefined || f.statement_type !== "BALANCE_SHEET"
        ? []
        : [{ item, date: f.period_end, value: f.normalized_value_tl, unit: f.scale_multiplier }];
    }),
  );
}
