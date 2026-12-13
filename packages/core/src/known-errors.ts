/**
 * Blocking check failures confirmed to be errors in the filing itself, not in Vigil (#148, decision 0006).
 *
 * A filing listed here is still blocked from findings (`blockingFailures` keeps returning the failure); the data
 * quality report shows it as `known_error` with the reason instead of `fail`. Add an entry only after reading the raw
 * file. Key: `${disclosure_id}|${check name}`.
 */
export const KNOWN_FILING_ERRORS: ReadonlyMap<string, string> = new Map([
  [
    "1647085|balance_sheet_profit_equals_parent_profit",
    "AKTVK 2026/2: income statement row 62 (Ana Ortaklık Payları) is filed as 0 in both title and text; " +
      "the profit (-682,616) is in row 59 and in row 151 (comprehensive income, parent share).",
  ],
  [
    "1695410|balance_sheet_profit_equals_parent_profit",
    "TRMEN-TVM 2026/3: balance sheet row 294 (-101,012,967) includes income statement row 73 (-386,900, an OCI item) " +
      "on top of parent-company profit (-100,626,067 in rows 59, 62 and equity row 52).",
  ],
]);

export const knownErrorKey = (disclosureId: number, checkName: string) => `${disclosureId}|${checkName}`;
