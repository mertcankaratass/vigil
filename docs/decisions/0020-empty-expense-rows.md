# 0020. Empty expense rows in EBITDA A

- **Status:** accepted
- **Date:** 2026-12-27
- **Decided by:** @BerkeDurdu
- **Discussion:** #528

## Context

EBITDA A ([0011](0011-ebitda-definition.md)) adds the general and administrative (row 32), selling (33) and R&D (34) expenses to gross profit. Most companies have no R&D and leave that row empty. An empty row was *not reported*, so EBITDA A, and every metric that uses it, was *not computable* for them.

General-template filings of 2026/2 with gross profit and depreciation:

| | Filings |
|---|---:|
| EBITDA A computable | 188 |
| R&D empty | 333 |
| Selling and R&D empty | 104 |
| Selling empty | 3 |

In all 440 filings without EBITDA A, the operating profit check (row 38 = rows 31 to 37) passes with the empty rows left out: the company's own total says that the missing expense is zero.

## Options considered

1. **Keep it not computable.** Never assumes anything, but the metric is missing for 70% of the filings although their own totals give the answer.
2. **An empty expense row is 0 when the operating profit adds up without it.** The assumption is checked against the filing, as [0012](0012-net-debt-scope.md) does for empty borrowing rows.
3. **Show EBITDA B when A is missing.** Mixes two definitions in one column; B can differ from A by more than 25% (0011).

## Decision

Option 2.

- An empty row 32, 33 or 34 counts as 0 in EBITDA A when, **in the same report and the same column**, gross profit (31) and operating profit (38) are filled in and row 38 equals the sum of the filled rows 31 to 37. The tolerance is that of the subtotal check: one reporting unit per row of the formula.
- Otherwise the row stays *not reported* and EBITDA A is *not computable*.
- The check is made separately for every column EBITDA A reads: the year to date, the three-month column, the previous quarter's report, last year's comparative column and the previous year end.
- Depreciation, gross profit and operating profit are never counted as 0.
- The input stays "not reported" wherever it is shown, with the note that it was counted as 0 and why.

## Consequences

- An expense smaller than the rounding tolerance can go unnoticed; the subtotal check has the same limit.
- A company that files an expense inside another row (for example other operating expenses) passes the check too. EBITDA A then follows the filing's own classification, as it does for every other row.
- Stored metrics are computed again at the next start, because the metric definitions version changes.
