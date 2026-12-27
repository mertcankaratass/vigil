/**
 * Balance sheet ratios and EBITDA (docs/VIGIL.md, docs/DATA_CONTRACT.md, decision 0011). Every metric returns a `Result` (#65): a value, or
 * "not computable" with the reason and the inputs that would make it computable. A missing input, a cell the
 * company left empty or a zero denominator is never turned into 0, NaN or a fallback value.
 *
 * Input names in reasons are glossary codes (`docs/glossary.md`): `financial_debt` for borrowings, `cash` for cash
 * and cash equivalents.
 */
import { ROUNDING_TOLERANCE } from "./checks.ts";
import { INCOME_STATEMENT_ROLES, INCOME_STATEMENT_SUBTOTALS } from "./formulas.ts";
import type { ParsedFiling } from "./parser.ts";
import { collect, type Input, notComputable, notReported, ok, type Result, zeroDenominator } from "./result.ts";
import { canonicalFact, defaultRowMaps, resolveRows } from "./row-map.ts";

export type Amount = number | bigint;

const isZero = (v: Amount) => (typeof v === "bigint" ? v === 0n : v === 0);

/** a - b, exact when both are integers. */
function minus(a: Amount, b: Amount): Amount {
  return typeof a === "bigint" && typeof b === "bigint" ? a - b : Number(a) - Number(b);
}

/** numerator / denominator; the names are glossary codes used in the reason. */
function ratio(
  numeratorCode: string,
  numerator: Input<Amount>,
  denominatorCode: string,
  denominator: Input<Amount>,
): Result<number> {
  const c = collect({ [numeratorCode]: numerator, [denominatorCode]: denominator } as Record<string, Input<Amount>>);
  if (!("values" in c)) return c;
  const d = c.values[denominatorCode] as Amount;
  if (isZero(d)) return zeroDenominator(denominatorCode);
  return ok(Number(c.values[numeratorCode]) / Number(d));
}

/** Cari oran: dönen varlıklar / kısa vadeli yükümlülükler. */
export function currentRatio(currentAssets: Input<Amount>, currentLiabilities: Input<Amount>): Result<number> {
  return ratio("current_assets", currentAssets, "current_liabilities", currentLiabilities);
}

/** Likidite oranı: (dönen varlıklar - stoklar) / kısa vadeli yükümlülükler. */
export function quickRatio(
  currentAssets: Input<Amount>,
  inventories: Input<Amount>,
  currentLiabilities: Input<Amount>,
): Result<number> {
  const c = collect({ current_assets: currentAssets, inventories, current_liabilities: currentLiabilities });
  if (!("values" in c)) return c;
  const { current_assets, inventories: inv, current_liabilities } = c.values;
  return ratio("current_assets", minus(current_assets, inv), "current_liabilities", current_liabilities);
}

/** Nakit oranı: nakit ve nakit benzerleri / kısa vadeli yükümlülükler. */
export function cashRatio(cash: Input<Amount>, currentLiabilities: Input<Amount>): Result<number> {
  return ratio("cash", cash, "current_liabilities", currentLiabilities);
}

/**
 * Net borç: finansal borçlar - nakit ve nakit benzerleri (financial rule 5, decision 0012). Exact (bigint) when
 * both inputs are bigint.
 */
export function netDebt(borrowings: Input<Amount>, cash: Input<Amount>): Result<Amount> {
  const c = collect({ financial_debt: borrowings, cash });
  if (!("values" in c)) return c;
  return ok(minus(c.values.financial_debt, c.values.cash));
}

/** Net borç / özkaynak. */
export function netDebtToEquity(netDebtValue: Input<Amount>, equity: Input<Amount>): Result<number> {
  return ratio("net_debt", netDebtValue, "equity", equity);
}

/** Yükümlülük / varlık: toplam yükümlülükler / toplam varlıklar. */
export function liabilitiesToAssets(totalLiabilities: Input<Amount>, totalAssets: Input<Amount>): Result<number> {
  return ratio("total_liabilities", totalLiabilities, "total_assets", totalAssets);
}

export interface EbitdaInputs {
  /** `BRÜT KAR (ZARAR)`, income statement row 31. */
  gross_profit?: Input<bigint>;
  /** `Genel Yönetim Giderleri`, row 32 (negative). */
  g_and_a?: Input<bigint>;
  /** `Pazarlama Giderleri`, row 33 (negative). */
  selling_expenses?: Input<bigint>;
  /** `Araştırma ve Geliştirme Giderleri`, row 34 (negative). */
  r_and_d?: Input<bigint>;
  /** `ESAS FAALİYET KARI (ZARARI)`, row 38. */
  operating_profit?: Input<bigint>;
  /** Depreciation and amortisation, cash flow statement row 7 (cumulative only). */
  d_and_a?: Input<bigint>;
}

const OPERATING_PROFIT_PARTS = INCOME_STATEMENT_SUBTOTALS.find(([total]) => total === 38)?.[2] ?? [];

/**
 * Whether the operating profit (row 38) of one income statement column is the sum of the rows the company filled in
 * (31 to 37), within the rounding of the subtotal check (#15). Then an expense row left empty is an expense of 0: the
 * company's own total leaves no room for it (decision 0020). `amount` gives a row's TL amount in that column, or
 * undefined when it is empty; `unit` is what one unit of the report is in TL.
 */
export function operatingProfitAddsUp(amount: (row: number) => bigint | undefined, unit: bigint): boolean {
  const total = amount(38);
  if (total === undefined || amount(31) === undefined) return false;
  const difference = OPERATING_PROFIT_PARTS.reduce((rest, row) => rest - (amount(row) ?? 0n), total);
  const tolerance = ROUNDING_TOLERANCE * BigInt(OPERATING_PROFIT_PARTS.length) * unit;
  return (difference < 0n ? -difference : difference) <= tolerance;
}

/**
 * EBITDA definition A (decision 0011, the default): gross profit + general and administrative + selling + R&D
 * expenses + D&A. Expenses are filed as negative numbers, so they are added. Missing D&A makes it not computable;
 * it is never computed with zero D&A. An expense row the company left empty is 0 only when `operatingProfitAddsUp`
 * (decision 0020); the caller passes that 0.
 */
export function ebitdaA(i: EbitdaInputs): Result<bigint> {
  const c = collect({
    gross_profit: i.gross_profit,
    g_and_a: i.g_and_a,
    selling_expenses: i.selling_expenses,
    r_and_d: i.r_and_d,
    d_and_a: i.d_and_a,
  });
  if (!("values" in c)) return c;
  const v = c.values;
  return ok(v.gross_profit + v.g_and_a + v.selling_expenses + v.r_and_d + v.d_and_a);
}

/** EBITDA definition B (decision 0011, shown next to A): operating profit + D&A. */
export function ebitdaB(i: EbitdaInputs): Result<bigint> {
  const c = collect({ operating_profit: i.operating_profit, d_and_a: i.d_and_a });
  if (!("values" in c)) return c;
  return ok(c.values.operating_profit + c.values.d_and_a);
}

export interface Ebitda {
  a: Result<bigint>;
  b: Result<bigint>;
  /** B − A: other operating income and expenses (decision 0011 shows it wherever EBITDA is shown). */
  b_minus_a: Result<bigint>;
}

/** Both EBITDA definitions and their difference. */
export function ebitda(i: EbitdaInputs): Ebitda {
  const a = ebitdaA(i);
  const b = ebitdaB(i);
  const c = collect({ ebitda_b: b, ebitda_a: a });
  return { a, b, b_minus_a: "values" in c ? ok(c.values.ebitda_b - c.values.ebitda_a) : c };
}

/**
 * Net borç / FAVÖK: net debt over trailing-twelve-month EBITDA A (decisions 0011, 0014; TTM from `ttmFlow`, #93).
 * A year-to-date EBITDA must not be passed here.
 */
export function netDebtToEbitda(netDebtValue: Input<Amount>, ttmEbitdaA: Input<Amount>): Result<number> {
  return ratio("net_debt", netDebtValue, "ebitda_a_ttm", ttmEbitdaA);
}

/**
 * Serbest nakit akışı: operating cash flow (cash flow row 2) − capital expenditure. Capex is cash flow row 133,
 * filed as a negative outflow, so it is added.
 */
export function freeCashFlow(cfo: Input<bigint>, capex: Input<bigint>): Result<bigint> {
  const c = collect({ cfo, capex });
  if (!("values" in c)) return c;
  return ok(c.values.cfo + c.values.capex);
}

/** Faaliyet nakit akışı / FAVÖK A, for flows of the same period. */
export function cfoToEbitda(cfo: Input<bigint>, ebitdaAValue: Input<bigint>): Result<number> {
  return ratio("cfo", cfo, "ebitda_a", ebitdaAValue);
}

/** Yatırım harcaması / amortisman: capex as a positive amount (−row 133) over D&A (row 7). */
export function capexToDepreciation(capex: Input<bigint>, dAndA: Input<bigint>): Result<number> {
  const c = collect({ capex, d_and_a: dAndA });
  if (!("values" in c)) return c;
  return ratio("capex", -c.values.capex, "d_and_a", c.values.d_and_a);
}

/**
 * Tahakkuk oranı: (net profit − operating cash flow) / average total assets, where the average is (period end +
 * previous year end) / 2, both from the same report (decision 0014). Flows of any length can be passed; S2 uses
 * TTM flows (decision 0018).
 */
export function accrualRatio(
  netProfit: Input<bigint>,
  cfo: Input<bigint>,
  totalAssets: Input<bigint>,
  totalAssetsPriorYearEnd: Input<bigint>,
): Result<number> {
  const c = collect({
    net_profit: netProfit,
    cfo,
    total_assets: totalAssets,
    "total_assets:prior_year_end": totalAssetsPriorYearEnd,
  });
  if (!("values" in c)) return c;
  const v = c.values;
  const sum = v.total_assets + v["total_assets:prior_year_end"];
  if (sum === 0n) return zeroDenominator("total_assets");
  return ok((Number(v.net_profit - v.cfo) * 2) / Number(sum));
}

export interface BalanceSheetRatios {
  current_ratio: Result<number>;
  quick_ratio: Result<number>;
  cash_ratio: Result<number>;
  net_debt: Result<Amount>;
  net_debt_to_equity: Result<number>;
  liabilities_to_assets: Result<number>;
  /** True when total liabilities were derived as total assets - equity. */
  liabilities_derived: boolean;
}

export interface BalanceSheetInputs {
  current_assets?: Input<Amount>;
  current_liabilities?: Input<Amount>;
  inventories?: Input<Amount>;
  cash_and_equivalents?: Input<Amount>;
  borrowings?: Input<Amount>;
  equity?: Input<Amount>;
  total_assets?: Input<Amount>;
  total_liabilities?: Input<Amount>;
}

/**
 * All balance sheet ratios from the inputs given. Without total liabilities but with total assets and equity,
 * liabilities are derived as total assets - equity and `liabilities_derived` is true.
 */
export function calculateBalanceSheetRatios(inputs: BalanceSheetInputs = {}): BalanceSheetRatios {
  const nd = netDebt(inputs.borrowings, inputs.cash_and_equivalents);
  let liabilities: Input<Amount> = inputs.total_liabilities;
  let derived = false;
  const missingLiabilities =
    liabilities === null ||
    liabilities === undefined ||
    (typeof liabilities === "object" && liabilities.status !== "ok");
  if (missingLiabilities) {
    const c = collect({ total_assets: inputs.total_assets, equity: inputs.equity });
    if ("values" in c) {
      liabilities = minus(c.values.total_assets, c.values.equity);
      derived = true;
    }
  }
  return {
    current_ratio: currentRatio(inputs.current_assets, inputs.current_liabilities),
    quick_ratio: quickRatio(inputs.current_assets, inputs.inventories, inputs.current_liabilities),
    cash_ratio: cashRatio(inputs.cash_and_equivalents, inputs.current_liabilities),
    net_debt: nd,
    net_debt_to_equity: netDebtToEquity(nd, inputs.equity),
    liabilities_to_assets: liabilitiesToAssets(liabilities, inputs.total_assets),
    liabilities_derived: derived,
  };
}

/** Brüt marj: brüt kâr (row 31) / hasılat (row 3), both for the same period (#61). */
export function grossMargin(grossProfit: Input<Amount>, revenue: Input<Amount>): Result<number> {
  return ratio("gross_profit", grossProfit, "revenue", revenue);
}

/**
 * Change of a margin in percentage points: (current − same period a year earlier) × 100 (#61). Unrounded; 21.54% vs
 * 47.50% is −25.96 points, shown as −26.0.
 */
export function marginChangePoints(
  current: Input<number>,
  priorYear: Input<number>,
  code = "gross_margin",
): Result<number> {
  const c = collect({ [code]: current, [`${code}:prior_year`]: priorYear } as Record<string, Input<number>>);
  if (!("values" in c)) return c;
  return ok(((c.values[code] as number) - (c.values[`${code}:prior_year`] as number)) * 100);
}

export interface ThreeMonthGrossMargin {
  /** The quarter of the report: 3-month gross profit / 3-month revenue. */
  current: Result<number>;
  /** The same quarter a year earlier, as restated in this report. */
  prior_year: Result<number>;
  /** current − prior_year, in percentage points. */
  change_points: Result<number>;
  /** The 3-month columns used; null when the report has none for that period. */
  columns: { current: string | null; prior_year: string | null };
}

/**
 * Three-month gross margin of a report and of the same quarter a year earlier, from the report's own 3-month columns
 * (#61): columns 6 and 7 in the 2nd and 3rd quarter, 4 and 5 in the 1st, whose cumulative columns are three months.
 * Rows (`gross_profit`, `revenue`) are resolved through the row maps (#410). A report without 3-month columns (a
 * year-end report) gives "not computable"; deriving the quarter from the previous report is #48. Templates other than
 * `general` have no gross profit: "not applicable".
 */
export function threeMonthGrossMargin(filing: ParsedFiling): ThreeMonthGrossMargin {
  if (filing.template_family !== "general") {
    const na = notComputable("not_applicable", `Brüt marj ${filing.template_family} şablonunda tanımlı değil.`);
    return { current: na, prior_year: na, change_points: na, columns: { current: null, prior_year: null } };
  }
  const resolved = resolveRows(filing, defaultRowMaps());
  const role = INCOME_STATEMENT_ROLES.find((r) => filing.role_codes.includes(r));
  const revenueRow = role === undefined ? undefined : resolved.items.get("revenue")?.find((r) => r.role_code === role);
  const end = filing.period_end;
  const priorEnd = end === null ? null : `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`;
  // The 3-month column ending at a date: its revenue cell says which column it is and what period it covers.
  const column = (periodEnd: string | null): string | null => {
    if (revenueRow === undefined) return null;
    const cells = filing.facts.filter(
      (f) => f.row_id === revenueRow.row_id && f.period_type === "Q_STANDALONE" && f.period_end === periodEnd,
    );
    // In the 1st quarter columns 4 and 6 can both cover the quarter; they hold the same numbers.
    return cells.map((f) => f.column_class).sort()[0] ?? null;
  };
  const margin = (col: string | null): Result<number> => {
    if (col === null) {
      return notComputable(
        "period_mismatch",
        "Raporda bu dönemin 3 aylık kolonu yok; önceki rapordan türetilmesi gerekir.",
        ["gross_profit:three_month", "revenue:three_month"],
      );
    }
    const value = (item: string): Result<bigint> => {
      const fact = canonicalFact(filing, resolved, item, col, [role as string]);
      return fact === undefined ? notReported() : ok(fact.normalized_value_tl);
    };
    return grossMargin(value("gross_profit"), value("revenue"));
  };
  const columns = { current: role ? column(end) : null, prior_year: role ? column(priorEnd) : null };
  const current = margin(columns.current);
  const prior_year = margin(columns.prior_year);
  return { current, prior_year, change_points: marginChangePoints(current, prior_year), columns };
}

export interface MonetaryAndFinanceInputs {
  /** `Net Parasal Pozisyon Kazançları (Kayıpları)` (TMS 29, pre-tax). Never removed; read alongside finance expense. */
  net_monetary_position?: Input<bigint>;
  /** `Finansman Giderleri` as filed (usually negative; preserved as filed). */
  finance_expenses?: Input<bigint>;
  /** `Finansman Gelirleri` as filed (optional). */
  finance_income?: Input<bigint>;
}

export interface MonetaryAndFinance {
  /** Net monetary position gain/loss (TMS 29, pre-tax). */
  net_monetary_position: Result<bigint>;
  /** Finance expenses as filed. */
  finance_expenses: Result<bigint>;
  /** Finance income as filed. */
  finance_income: Result<bigint>;
  /** Net finance: `finance_income + finance_expenses` when both are available. */
  net_finance: Result<bigint>;
}

/** Normalize a single `Input<bigint>` into a `Result<bigint>`, never turning missing into 0. */
function singleResult(code: string, input: Input<bigint>): Result<bigint> {
  if (input !== null && input !== undefined && typeof input === "object") return input;
  const c = collect({ [code]: input });
  return "values" in c ? ok(c.values[code] as bigint) : c;
}

/**
 * Net monetary position gain/loss reported side by side with finance expense (financial rule 8, #64).
 * Net monetary position is never stripped out, and it is not added to finance expense either: the lines are shown side by
 * side and read together.
 * Missing or unreported inputs stay `not_computable` / `not_reported` (#65), never 0.
 */
export function monetaryPositionAndFinance(inputs: MonetaryAndFinanceInputs = {}): MonetaryAndFinance {
  const net_monetary_position = singleResult("net_monetary_position_gain", inputs.net_monetary_position);
  const finance_expenses = singleResult("finance_expenses", inputs.finance_expenses);
  const finance_income = singleResult("finance_income", inputs.finance_income);

  const netFinanceCheck = collect({ finance_income, finance_expenses });
  const net_finance: Result<bigint> =
    "values" in netFinanceCheck
      ? ok(netFinanceCheck.values.finance_income + netFinanceCheck.values.finance_expenses)
      : netFinanceCheck;

  return { net_monetary_position, finance_expenses, finance_income, net_finance };
}

export interface MonetaryAndFinancePeriod extends MonetaryAndFinance {
  column: string;
  period_type: string | null;
  period_start: string | null;
  period_end: string | null;
}

/** Numeric position of a `col-order-class-N` column, so `col-order-class-10` sorts after `col-order-class-4`. */
function columnOrder(column: string): number {
  const n = /(\d+)$/.exec(column)?.[1];
  return n === undefined ? Number.MAX_SAFE_INTEGER : Number(n);
}

/**
 * Extract net monetary position and finance expense side by side for every period column of a filing's income
 * statement (#64), resolving rows through the row maps (`net_monetary_position_gain`, `finance_expenses`,
 * `finance_income`).
 */
export function monetaryPositionAndFinanceFromFiling(filing: ParsedFiling): MonetaryAndFinancePeriod[] {
  const resolved = resolveRows(filing, defaultRowMaps());
  const role =
    INCOME_STATEMENT_ROLES.find((r) => filing.role_codes.includes(r)) ??
    filing.facts.find((f) => f.statement_type === "INCOME_STATEMENT")?.role_code;
  if (role === undefined) return [];

  const incomeFacts = filing.facts.filter((f) => f.role_code === role);
  const byColumn = new Map<
    string,
    { period_type: string | null; period_start: string | null; period_end: string | null }
  >();
  for (const f of incomeFacts) {
    if (!byColumn.has(f.column_class)) {
      byColumn.set(f.column_class, {
        period_type: f.period_type,
        period_start: f.period_start,
        period_end: f.period_end,
      });
    }
  }
  const columns = [...byColumn.keys()].sort((a, b) => columnOrder(a) - columnOrder(b) || a.localeCompare(b));
  return columns.map((column) => {
    const meta = byColumn.get(column) ?? { period_type: null, period_start: null, period_end: null };
    const read = (item: string): Result<bigint> => {
      const f = canonicalFact(filing, resolved, item, column, [role]);
      return f === undefined ? notReported() : ok(f.normalized_value_tl);
    };
    const values = monetaryPositionAndFinance({
      net_monetary_position: read("net_monetary_position_gain"),
      finance_expenses: read("finance_expenses"),
      finance_income: read("finance_income"),
    });
    return { column, ...meta, ...values };
  });
}

export const DAYS_PER_YEAR = 365;

export interface DayCount {
  /** Balance at period end / annual flow × 365. */
  period_end: Result<number>;
  /** Average balance ((period end + prior year end) / 2) / annual flow × 365. */
  average: Result<number>;
}

/** Positive magnitude of a flow (cost of sales is filed negative in KAP). */
function absAmount(v: Amount): number {
  return Math.abs(Number(v));
}

function dayCount(
  balanceCode: string,
  balanceEnd: Input<Amount>,
  balancePriorYearEnd: Input<Amount>,
  flowCode: string,
  annualFlow: Input<Amount>,
  useAbsFlow: boolean,
): DayCount {
  const denom = (v: Amount) => (useAbsFlow ? absAmount(v) : Number(v));

  const endCheck = collect({ [balanceCode]: balanceEnd, [flowCode]: annualFlow } as Record<string, Input<Amount>>);
  let period_end: Result<number>;
  if (!("values" in endCheck)) {
    period_end = endCheck;
  } else {
    const flow = denom(endCheck.values[flowCode] as Amount);
    period_end =
      flow === 0
        ? zeroDenominator(flowCode)
        : ok((Number(endCheck.values[balanceCode] as Amount) / flow) * DAYS_PER_YEAR);
  }

  const priorCode = `${balanceCode}:prior_year_end`;
  const avgCheck = collect({
    [balanceCode]: balanceEnd,
    [priorCode]: balancePriorYearEnd,
    [flowCode]: annualFlow,
  } as Record<string, Input<Amount>>);
  let average: Result<number>;
  if (!("values" in avgCheck)) {
    average = avgCheck;
  } else {
    const flow = denom(avgCheck.values[flowCode] as Amount);
    if (flow === 0) {
      average = zeroDenominator(flowCode);
    } else {
      const endVal = avgCheck.values[balanceCode] as Amount;
      const priorVal = avgCheck.values[priorCode] as Amount;
      const avgBalance =
        typeof endVal === "bigint" && typeof priorVal === "bigint"
          ? Number(endVal + priorVal) / 2
          : (Number(endVal) + Number(priorVal)) / 2;
      average = ok((avgBalance / flow) * DAYS_PER_YEAR);
    }
  }

  return { period_end, average };
}

/**
 * Alacak gün sayısı (DSO): trade receivables / TTM revenue × 365, on both period-end and average bases
 * (decision 0014, #59). Flows are TTM (from `ttmFlow`), never multiplied inside this function.
 */
export function receivablesDays(
  receivablesEnd: Input<Amount>,
  receivablesPriorYearEnd: Input<Amount>,
  ttmRevenue: Input<Amount>,
): DayCount {
  return dayCount("trade_receivables", receivablesEnd, receivablesPriorYearEnd, "revenue_ttm", ttmRevenue, false);
}

/**
 * Stok gün sayısı (DIO): inventories / |TTM cost of sales| × 365, on both period-end and average bases
 * (decision 0014, #59). Cost of sales is filed negative in KAP; its magnitude is used.
 */
export function inventoryDays(
  inventoriesEnd: Input<Amount>,
  inventoriesPriorYearEnd: Input<Amount>,
  ttmCostOfSales: Input<Amount>,
): DayCount {
  return dayCount("inventories", inventoriesEnd, inventoriesPriorYearEnd, "cost_of_sales_ttm", ttmCostOfSales, true);
}

/**
 * Borç gün sayısı (DPO): trade payables / |TTM cost of sales| × 365, on both period-end and average bases
 * (decision 0014, #59). Cost of sales is filed negative in KAP; its magnitude is used.
 */
export function payablesDays(
  payablesEnd: Input<Amount>,
  payablesPriorYearEnd: Input<Amount>,
  ttmCostOfSales: Input<Amount>,
): DayCount {
  return dayCount("trade_payables", payablesEnd, payablesPriorYearEnd, "cost_of_sales_ttm", ttmCostOfSales, true);
}

export interface WorkingCapitalDaysInputs {
  trade_receivables?: Input<Amount>;
  trade_receivables_prior_year_end?: Input<Amount>;
  inventories?: Input<Amount>;
  inventories_prior_year_end?: Input<Amount>;
  trade_payables?: Input<Amount>;
  trade_payables_prior_year_end?: Input<Amount>;
  revenue_ttm?: Input<Amount>;
  cost_of_sales_ttm?: Input<Amount>;
}

export interface WorkingCapitalDays {
  receivables: DayCount;
  inventory: DayCount;
  payables: DayCount;
  /** Cash conversion cycle: receivables + inventory − payables, on both bases. */
  cash_conversion_cycle: DayCount;
}

function ccc(rec: Result<number>, inv: Result<number>, pay: Result<number>): Result<number> {
  const c = collect({ receivables_days: rec, inventory_days: inv, payables_days: pay });
  if (!("values" in c)) return c;
  return ok(c.values.receivables_days + c.values.inventory_days - c.values.payables_days);
}

/**
 * All working capital day counts (receivables, inventory, payables, and cash conversion cycle) on both period-end
 * and average balance bases (decision 0014, #59).
 */
export function workingCapitalDays(inputs: WorkingCapitalDaysInputs = {}): WorkingCapitalDays {
  const receivables = receivablesDays(
    inputs.trade_receivables,
    inputs.trade_receivables_prior_year_end,
    inputs.revenue_ttm,
  );
  const inventory = inventoryDays(inputs.inventories, inputs.inventories_prior_year_end, inputs.cost_of_sales_ttm);
  const payables = payablesDays(inputs.trade_payables, inputs.trade_payables_prior_year_end, inputs.cost_of_sales_ttm);
  return {
    receivables,
    inventory,
    payables,
    cash_conversion_cycle: {
      period_end: ccc(receivables.period_end, inventory.period_end, payables.period_end),
      average: ccc(receivables.average, inventory.average, payables.average),
    },
  };
}
