/**
 * Compute a report's metrics after it is loaded (#209, processor #166) and store them with `writeMetrics` (#184): each
 * metric as a value or the reason it cannot be computed (#65), with every input and the cell it was read from (#72).
 *
 * The metrics are those defined so far (#60 EBITDA, #61 gross margin, #62 cash quality, the balance sheet ratios and
 * net debt of decision 0012, TTM EBITDA of decision 0014). They are read from the report's own facts in DuckDB, so a
 * metric always matches the stored report. The row numbers below are those of 2026/2: older templates number some
 * lines differently, so each stored row is first matched by its label through the row maps (#522).
 *
 * | Metric | Period | Rows (general template) |
 * |---|---|---|
 * | `current_ratio`, `quick_ratio`, `cash_ratio` | point in time | balance sheet 55, 40, 4 over 191 |
 * | `net_debt`, `net_debt_to_equity` | point in time | 132 + 143 + 193 − 4; over 296 |
 * | `liabilities_to_assets` | point in time | 242 / 129 (242 = 129 − 296 when not reported) |
 * | `gross_margin` | cumulative, 3 months, 3 months a year earlier | income statement 31 / 3 |
 * | `gross_margin_change` | 3 months, in basis points | the 3-month margin against the same quarter a year earlier |
 * | `ebitda_a`, `ebitda_b` | cumulative, 3 months | 31 + 32 + 33 + 34 + cash flow 7; 38 + 7 |
 * | `ebitda_b_minus_a` | cumulative | EBITDA B − EBITDA A |
 * | `cfo` | 3 months | cash flow 2 |
 * | `fcf`, `cfo_to_ebitda`, `capex_to_d_and_a` | cumulative | cash flow 2 + 133; 2 / EBITDA A; −133 / 7 |
 * | `accrual_ratio` | cumulative | (59 − cash flow 2) / average of 129 now and at the previous year end |
 * | `ebitda_a_ttm`, `net_debt_to_ebitda` | TTM | EBITDA A with the previous year-end report, CPI-adjusted (#93) |
 *
 * Quarterly flows use the preceding quarter's cumulative figures. Last year's Q4 comes from the comparative columns of
 * the same two reports (#516), and interim TTM metrics use last year's Q4. Corrections and removals refresh all these
 * dependent reports.
 *
 * Templates other than the general and holding ones (banks, insurance, finance) have none of these rows: their metrics
 * are stored as "not applicable".
 */
import {
  accrualRatio,
  type BalanceAt,
  type CpiSeries,
  capexToDepreciation,
  cashRatio,
  cfoToEbitda,
  collect,
  currentRatio,
  defaultRowMaps,
  ebitdaA,
  ebitdaB,
  freeCashFlow,
  grossMargin,
  INCOME_STATEMENT_ROLES,
  type Input,
  type IsoDate,
  isFullYear,
  liabilitiesToAssets,
  monthEndBefore,
  monthsCovered,
  netDebtToEbitda,
  netDebtToEquity,
  nextDay,
  notComputable,
  notReported,
  ok,
  operatingProfitAddsUp,
  pyRound,
  quickRatio,
  RESTATED_YEAR_END,
  type Reason,
  type Result,
  resolveRows,
  restatesForInflation,
  samePresentation,
  type ThreeMonth,
  threeMonthFlow,
  ttmFlow,
} from "@vigil/core";
import { CPI_FILE, readCpiFile } from "./cpi.ts";
import { type Database, rows } from "./db.ts";
import {
  type FactRef,
  type MetricInputValue,
  type MetricUnit,
  type MetricValue,
  type PeriodType,
  writeMetrics,
} from "./metrics-store.ts";

const BALANCE_SHEET = "210015";
const CASH_FLOW = "520003";
const CURRENT = "col-order-class-4";
const PRIOR = "col-order-class-5";

interface Cell {
  value: bigint;
  ref: FactRef;
  period_start: string | null;
  period_end: string | null;
  period_type: string;
  /** An expense row the company left empty, counted as 0 because the operating profit adds up without it (0020). */
  countedAsZero?: true;
}

/** A loaded report, as metrics need it: its facts by role, 2026/2 row number and column. */
export interface ReportCells {
  disclosure_id: number;
  company_code: string;
  year: number;
  quarter: number;
  consolidation_type: string;
  template_family: string;
  /** What one unit of the report's figures is in TL (1, 1,000 or 1,000,000). */
  scale_multiplier: bigint;
  cells: Map<string, Cell>;
}

const key = (role: string, row: number | string, column: string) => `${role}|${row}|${column}`;

/** Read a report from DuckDB; null when it is not loaded. */
export async function readReportCells(db: Database, disclosureId: number): Promise<ReportCells | null> {
  const id = BigInt(disclosureId);
  const [r] = await rows(
    db,
    "SELECT company_code, year, quarter, consolidation_type, template_family, scale_multiplier::VARCHAR AS scale FROM reports WHERE disclosure_id = $1",
    [id],
  );
  if (r === undefined) return null;
  const facts = await rows(
    db,
    `SELECT role_code, row_id, label_tr, column_class, period_type, strftime(period_start, '%Y-%m-%d') AS period_start,
       strftime(period_end, '%Y-%m-%d') AS period_end, normalized_value_tl::VARCHAR AS value
     FROM facts WHERE disclosure_id = $1`,
    [id],
  );
  const family = String(r.template_family);
  const { templateRows } = resolveRows(
    {
      facts: facts.map((f) => ({
        template_family: family,
        role_code: String(f.role_code),
        row_id: String(f.row_id),
        label_tr: String(f.label_tr),
      })),
    },
    defaultRowMaps(),
  );
  const cells = new Map<string, Cell>();
  for (const f of facts) {
    // A line the maps do not know keeps its own id: it still tells the report's periods, but is no metric's input.
    const row = templateRows.get(String(f.row_id)) ?? String(f.row_id);
    cells.set(key(String(f.role_code), row, String(f.column_class)), {
      value: BigInt(String(f.value)),
      ref: { disclosure_id: disclosureId, row_id: String(f.row_id), column_class: String(f.column_class) },
      period_start: f.period_start === null ? null : String(f.period_start),
      period_end: f.period_end === null ? null : String(f.period_end),
      period_type: String(f.period_type),
    });
  }
  return {
    disclosure_id: disclosureId,
    company_code: String(r.company_code),
    year: Number(r.year),
    quarter: Number(r.quarter),
    consolidation_type: String(r.consolidation_type),
    template_family: family,
    scale_multiplier: BigInt(String(r.scale)),
    cells,
  };
}

/** The balances that say whether the company restates for inflation (`PRICE_BASIS_ITEMS`: rows 129, 296 and 4). */
function balances(report: ReportCells): BalanceAt[] {
  return (
    [
      [129, "total_assets"],
      [296, "total_equity"],
      [4, "cash_and_equivalents"],
    ] as const
  ).flatMap(([row, item]) =>
    [CURRENT, PRIOR].flatMap((column) => {
      const c = report.cells.get(key(BALANCE_SHEET, row, column));
      return c === undefined ? [] : [{ item, date: c.period_end, value: c.value, unit: report.scale_multiplier }];
    }),
  );
}

/** The CPI for bringing amounts of `earlier` to the prices of `later`; null when the company does not restate (#514). */
function cpiBetween(later: ReportCells, earlier: ReportCells | null, cpi: CpiSeries): CpiSeries | null {
  return earlier === null || restatesForInflation(balances(later), balances(earlier)) ? cpi : null;
}

/** An input read from one cell: its value (or "not reported") and where it was read. */
interface Read {
  code: string;
  result: Result<bigint>;
  source: FactRef | null;
}

export interface MetricContext {
  /** Previous year end, for the TTM of an interim report. */
  priorYearEnd: ReportCells | null;
  previousQuarter?: ReportCells | null;
  cpi: CpiSeries;
  /**
   * The balance sheet passed the reconciliation checks: then a borrowing row left empty counts as no borrowings
   * (decision 0012); otherwise net debt is not computable without it.
   */
  balanceSheetComplete: boolean;
}

const tl = (r: Read): MetricInputValue => ({ code: r.code, result: r.result, unit: "TRY", source: r.source });
const derived = (code: string, result: Result<bigint | number>, unit: MetricUnit): MetricInputValue => ({
  code,
  result,
  unit,
  source: null,
});

/** The value of a Result for use as an input of another metric. */
const asInput = <T>(r: Result<T>): Input<T> => r;

function incomeRole(report: ReportCells | null) {
  if (!report) return undefined;
  const keys = [...report.cells.keys()];
  return INCOME_STATEMENT_ROLES.find((role) => keys.some((k) => k.startsWith(`${role}|`)));
}

/** Income statement rows of EBITDA A that count as 0 when they are empty and the operating profit adds up (0020). */
const EXPENSE_ROWS: readonly number[] = [32, 33, 34];

/**
 * A cell of the income statement. An empty expense row is a cell of 0 when the operating profit of the same report and
 * column adds up without it (decision 0020); any other empty cell stays missing.
 */
function incomeCell(report: ReportCells, role: string | undefined, row: number, column: string): Cell | undefined {
  if (role === undefined) return undefined;
  const at = (r: number) => report.cells.get(key(role, r, column));
  const cell = at(row);
  const total = at(38);
  if (cell !== undefined || total === undefined || !EXPENSE_ROWS.includes(row)) return cell;
  if (!operatingProfitAddsUp((r) => at(r)?.value, report.scale_multiplier)) return undefined;
  return { ...total, value: 0n, countedAsZero: true };
}

/**
 * An input read from a cell. "Not reported" says that the company left the cell empty, so it is only for a cell of a
 * statement that was read; `absent` is the reason when there was no cell to read (#573).
 */
function readCell(cell: Cell | undefined, code: string, absent: Reason | null = null): Read {
  // The input stays what the filing says, "not reported"; only the calculation uses 0.
  if (cell?.countedAsZero) return { code, result: notReported(), source: null };
  if (cell !== undefined) return { code, result: ok(cell.value), source: cell.ref };
  return { code, result: absent === null ? notReported() : { status: "not_computable", reason: absent }, source: null };
}

const STATEMENTS = {
  balance_sheet: "finansal durum tablosundan",
  income_statement: "gelir tablosundan",
  cash_flow: "nakit akış tablosundan",
} as const;

/** The report has no such statement in a form the metrics read: another template, or the direct cash flow. */
const unreadStatement = (statement: keyof typeof STATEMENTS, report = "bu raporun"): Reason => ({
  code: "template_not_supported",
  message: `Vigil, ölçütleri ${report} ${STATEMENTS[statement]} henüz hesaplamıyor.`,
  needs: [], // nothing the user could load
});

/** The company's report of another quarter, with the same consolidation, is not loaded. */
const reportNotLoaded = (report: ReportCells, year: number, quarter: number, code: string): Reason => ({
  code: "missing_input",
  message: `Şirketin ${year} yılı ${quarter}. çeyrek raporu (${report.consolidation_type}) yüklü değil.`,
  needs: [code],
  report: `${year}-${quarter}`,
});

/** A result that lacks an input names the report the input lacks. A metric needs one other report at most. */
function withReport<T>(result: Result<T>, inputs: readonly Result<unknown>[]): Result<T> {
  if (result.status !== "not_computable" || result.reason.code !== "missing_input" || result.reason.report)
    return result;
  const missing = inputs.find((i) => i.status === "not_computable" && i.reason.report !== undefined);
  if (missing?.status !== "not_computable") return result;
  return { status: "not_computable", reason: { ...result.reason, report: missing.reason.report } };
}

const resultOf = (i: MetricInputValue) => i.result;

interface QuarterFlow {
  code: string;
  result: Result<bigint>;
  inputs: MetricInputValue[];
  flow?: ThreeMonth;
}

/** The year to date a report covers, from its income statement. */
function currentPeriod(report: ReportCells, role: string | undefined): { start: IsoDate; end: IsoDate } | null {
  const c = role === undefined ? undefined : report.cells.get(key(role, 3, CURRENT));
  return c?.period_start && c.period_end ? { start: c.period_start, end: c.period_end } : null;
}

/** Choose the income column once for all rows. An empty cell in a reported column stays missing. */
function quarterReader(
  report: ReportCells,
  context: MetricContext,
  role: string | undefined,
  end: string,
  priorYear = false,
) {
  const standalone = [...report.cells.entries()]
    .filter(([k, c]) => k.startsWith(`${role}|`) && c.period_type === "Q_STANDALONE" && c.period_end === end)
    .map(([, c]) => c)
    .sort((a, b) => a.ref.column_class.localeCompare(b.ref.column_class))[0];
  // Last year's Q4 comes from the comparative columns of this year's two reports, as in S1 (#507, #516): both show it
  // in this year's presentation and in their own prices, so this year's factor applies.
  const comparative = priorYear && !standalone && report.quarter === 4;
  const cumulative = comparative ? PRIOR : CURRENT;
  const previous = context.previousQuarter ?? null;
  const previousRole = incomeRole(previous);
  const previousHasCashFlow =
    previous !== null && [...previous.cells.keys()].some((k) => k.startsWith(`${CASH_FLOW}|`));
  /** Why there is no cell of the previous quarter's report, or null when its cell is empty. */
  const previousAbsent = (cashFlow: boolean, code: string): Reason | null => {
    if (previous === null) {
      // A first quarter that does not cover three months: no report of the year comes before it.
      return report.quarter === 1
        ? { code: "missing_input", message: "Bu dönemden önceki aylar için rapor yok.", needs: [code] }
        : reportNotLoaded(report, report.year, report.quarter - 1, code);
    }
    if (cashFlow) return previousHasCashFlow ? null : unreadStatement("cash_flow", "önceki çeyrek raporunun");
    return previousRole === undefined ? unreadStatement("income_statement", "önceki çeyrek raporunun") : null;
  };
  const cpi = cpiBetween(report, previous, context.cpi);
  const suffix = priorYear ? ":prior_year" : "";
  return (row: number, name: string): QuarterFlow => {
    const code = `${name}:three_month${suffix}`;
    const currentName = name + suffix;
    const previousName = `${name}:previous_year_to_date${suffix}`;
    const cashFlow = name === "cfo" || name === "d_and_a";
    const reported = cashFlow ? undefined : standalone;
    if (priorYear && !reported && report.quarter !== 4) {
      return { code, result: notComputable("missing_input", `${end} tarihli 3 aylık sütun yok.`, [code]), inputs: [] };
    }
    const column = reported?.ref.column_class ?? cumulative;
    const cellOf = (r: ReportCells, incomeStatement: string | undefined, col: string) =>
      cashFlow ? r.cells.get(key(CASH_FLOW, row, col)) : incomeCell(r, incomeStatement, row, col);
    const cell = cellOf(report, role, column);
    if (!cell) {
      return {
        code,
        result: notComputable("missing_input", `${end} tarihli raporda gerekli değer yok.`, [code]),
        inputs: [tl(readCell(cell, code))],
      };
    }
    const start = cell.period_start;
    if (!start || cell.period_end !== end) {
      return {
        code,
        result: notComputable("period_mismatch", `Rapor dönemi ${end} ile uyuşmuyor.`, [code]),
        inputs: [tl(readCell(cell, code))],
      };
    }
    const direct = monthsCovered({ start, end }) === 3;
    const prev = direct || !previous ? undefined : cellOf(previous, previousRole, cumulative);
    const inputs = direct
      ? [tl(readCell(cell, code))]
      : [tl(readCell(cell, currentName)), tl(readCell(prev, previousName, previousAbsent(cashFlow, previousName)))];
    if (!direct && previous && !prev) {
      return {
        code,
        result: notComputable("missing_input", "Önceki çeyrek raporunda gerekli değer yok.", [previousName]),
        inputs,
      };
    }
    if (prev && prev.period_start !== start) {
      return {
        code,
        result: notComputable("period_mismatch", "Raporların dönem başlangıçları farklı.", [previousName]),
        inputs,
      };
    }
    // The factor is between the two reports' own period ends, also for their comparative columns.
    const own = comparative ? currentPeriod(report, role) : { start, end };
    const ownPrevious = comparative && prev && previous ? currentPeriod(previous, previousRole)?.end : prev?.period_end;
    const flow = threeMonthFlow({
      name,
      period: own ?? { start, end },
      current: cell.value,
      previous: prev?.value,
      previousEnd: ownPrevious,
      cpi,
    });
    if (comparative && flow.status === "ok" && previous) {
      if (!samePresentation(balances(report), balances(previous), flow.value.cpi_factor)) {
        const message =
          "Geçen yılın rakamları 9 aylık ve yıl sonu raporu arasında yeniden düzenlenmiş; 4. çeyrek türetilemez.";
        return { code, result: notComputable("period_mismatch", message, [previousName]), inputs };
      }
    }
    if (flow.status === "not_computable" && priorYear) {
      // Match the stored input codes without changing date-specific CPI needs.
      const { code: reason, message, needs } = flow.reason;
      const scoped = needs.map((need) => {
        if (need === name) return currentName;
        if (need === `${name}:previous_year_to_date`) return previousName;
        return need;
      });
      return { code, result: withReport(notComputable(reason, message, scoped), inputs.map(resultOf)), inputs };
    }
    if (flow.status !== "ok") return { code, result: withReport(flow, inputs.map(resultOf)), inputs };
    const result = ok(flow.value.value);
    return { code, result, inputs, flow: flow.value };
  };
}

/** Preserve the underlying Turkish reasons (including missing report dates) as well as the combined needs. */
function withReasons<T>(result: Result<T>, parts: Result<unknown>[]): Result<T> {
  if (result.status !== "not_computable" || result.reason.code !== "missing_input") return result;
  const reasons = parts.flatMap((p) => (p.status === "not_computable" ? [p.reason.message] : []));
  return reasons.length
    ? withReport(notComputable(result.reason.code, [...new Set(reasons)].join(" "), result.reason.needs), parts)
    : result;
}

/** All derived flows for a single quarter share one exact CPI fraction. */
function quarterCalculation<T>(result: Result<T>, parts: QuarterFlow[], operation: string, suffix = "") {
  const inputs = parts.flatMap((p) => p.inputs);
  const factor = parts.find((p) => p.flow?.cpi_factor)?.flow?.cpi_factor;
  const terms = parts.map(({ code, inputs, flow }) => {
    if (!flow) return code;
    const [current, previous] = inputs;
    if (current && previous) {
      return flow.cpi_factor === null
        ? `(${current.code} - ${previous.code}) (${flow.source})`
        : `(${current.code} - round(${previous.code} × CPI)) (${flow.source})`;
    }
    return `${code} (${flow.source})`;
  });
  let formula = terms.join(operation);
  if (factor) {
    inputs.push(
      derived(`cpi_factor:numerator${suffix}`, ok(factor.numerator), "count"),
      derived(`cpi_factor:denominator${suffix}`, ok(factor.denominator), "count"),
    );
    formula += ` (CPI = ${factor.numerator}/${factor.denominator}, round half away from zero)`;
  }
  return {
    result: withReasons(
      result,
      parts.map((p) => p.result),
    ),
    inputs,
    formula,
    derived: result.status === "ok" && parts.some((p) => p.flow?.derived),
  };
}

/** EBITDA A of one column of a report, and the expense rows that were empty and counted as 0 (decision 0020). */
function ebitdaAOf(report: ReportCells, column: string): { result: Result<bigint>; countedAsZero: string[] } {
  const role = incomeRole(report);
  const countedAsZero: string[] = [];
  const income = (row: number, code: string) => {
    const cell = incomeCell(report, role, row, column);
    if (cell?.countedAsZero) countedAsZero.push(code);
    return cell?.value;
  };
  const result = ebitdaA({
    gross_profit: income(31, "gross_profit"),
    g_and_a: income(32, "g_and_a"),
    selling_expenses: income(33, "selling_expenses"),
    r_and_d: income(34, "r_and_d"),
    d_and_a: report.cells.get(key(CASH_FLOW, 7, column))?.value,
  });
  return { result, countedAsZero };
}

/** Compute every metric of one report. */
export function computeReportMetrics(report: ReportCells, context: MetricContext): MetricValue[] {
  const { cells } = report;
  const isRole = incomeRole(report);
  const hasBalanceSheet = [...cells.keys()].some((k) => k.startsWith(`${BALANCE_SHEET}|`));
  const hasCashFlow = [...cells.keys()].some((k) => k.startsWith(`${CASH_FLOW}|`));
  const read = (
    statement: keyof typeof STATEMENTS,
    role: string | undefined,
    row: number,
    column: string,
    code: string,
  ): Read =>
    role === undefined
      ? readCell(undefined, code, unreadStatement(statement))
      : readCell(cells.get(key(role, row, column)), code);

  // The report's periods, from its own columns.
  const anyCell = (role: string | undefined, column: string) =>
    [...cells.entries()].find(([k]) => role !== undefined && k.startsWith(`${role}|`) && k.endsWith(`|${column}`))?.[1];
  const balanceEnd = anyCell(BALANCE_SHEET, CURRENT)?.period_end ?? null;
  const flowColumn = anyCell(isRole, CURRENT) ?? anyCell(CASH_FLOW, CURRENT);
  const flowStart = flowColumn?.period_start ?? null;
  // A report without these statements (banks, insurance) still has a period end, from any current column.
  const anyEnd =
    [...cells.entries()].find(([k, c]) => k.endsWith(`|${CURRENT}`) && c.period_end !== null)?.[1].period_end ?? null;
  const flowEnd = flowColumn?.period_end ?? balanceEnd ?? anyEnd;

  const out: MetricValue[] = [];
  const add = (
    metric_code: string,
    period_type: PeriodType,
    period: { start: string | null; end: string | null },
    result: Result<bigint | number>,
    unit: MetricUnit,
    formula: string,
    inputs: MetricInputValue[],
    isDerived = false,
  ) => {
    if (period.end === null) return; // the report has no column for this period at all
    out.push({
      metric_code,
      period_type,
      derived: isDerived,
      period_start: period.start,
      period_end: period.end,
      result,
      unit,
      formula,
      inputs,
    });
  };
  const na = (what: string) =>
    notComputable("not_applicable", `${what} ${report.template_family} şablonunda tanımlı değil.`);

  // Balance sheet: point in time.
  const pit = { start: null, end: balanceEnd ?? flowEnd };
  const bs = (row: number, code: string, column = CURRENT) =>
    read("balance_sheet", hasBalanceSheet ? BALANCE_SHEET : undefined, row, column, code);
  const currentAssets = bs(55, "current_assets");
  const currentLiabilities = bs(191, "current_liabilities");
  const inventories = bs(40, "inventories");
  const cash = bs(4, "cash");
  const equity = bs(296, "equity");
  const totalAssets = bs(129, "total_assets");
  const totalLiabilities = bs(242, "total_liabilities");
  const borrowings = [
    bs(132, "financial_debt:short_term"),
    bs(143, "financial_debt:current_portion"),
    bs(193, "financial_debt:long_term"),
  ];

  let netDebt: Result<bigint>;
  if (!hasBalanceSheet) {
    netDebt = na("Net borç");
    for (const [code, what] of [
      ["current_ratio", "Cari oran"],
      ["quick_ratio", "Likidite oranı"],
      ["cash_ratio", "Nakit oranı"],
      ["net_debt", "Net borç"],
      ["net_debt_to_equity", "Net borç / özkaynak"],
      ["liabilities_to_assets", "Yükümlülük / varlık"],
    ] as const) {
      add(code, "point_in_time", pit, na(what), code === "net_debt" ? "TRY" : "ratio", "", []);
    }
  } else {
    add(
      "current_ratio",
      "point_in_time",
      pit,
      currentRatio(currentAssets.result, currentLiabilities.result),
      "ratio",
      "current_assets / current_liabilities",
      [tl(currentAssets), tl(currentLiabilities)],
    );
    add(
      "quick_ratio",
      "point_in_time",
      pit,
      quickRatio(currentAssets.result, inventories.result, currentLiabilities.result),
      "ratio",
      "(current_assets - inventories) / current_liabilities",
      [tl(currentAssets), tl(inventories), tl(currentLiabilities)],
    );
    add(
      "cash_ratio",
      "point_in_time",
      pit,
      cashRatio(cash.result, currentLiabilities.result),
      "ratio",
      "cash / current_liabilities",
      [tl(cash), tl(currentLiabilities)],
    );

    // Decision 0012: an empty borrowing row is no borrowings only in a balance sheet that reconciles.
    const missing = borrowings.filter((b) => b.result.status !== "ok");
    if (cash.result.status !== "ok") {
      netDebt = notComputable("missing_input", "Net borç hesaplanamaz: nakit ve nakit benzerleri raporda yok.", [
        "cash",
      ]);
    } else if (missing.length > 0 && !context.balanceSheetComplete) {
      netDebt = notComputable(
        "missing_input",
        "Net borç hesaplanamaz: borçlanma satırı boş ve bilanço tutarlılık kontrollerini geçmedi.",
        missing.map((b) => b.code),
      );
    } else {
      const debt = borrowings.reduce((s, b) => s + (b.result.status === "ok" ? b.result.value : 0n), 0n);
      netDebt = ok(debt - cash.result.value);
    }
    add(
      "net_debt",
      "point_in_time",
      pit,
      netDebt,
      "TRY",
      "financial_debt:short_term + financial_debt:current_portion + financial_debt:long_term - cash",
      [...borrowings.map(tl), tl(cash)],
    );
    add(
      "net_debt_to_equity",
      "point_in_time",
      pit,
      netDebtToEquity(asInput(netDebt), equity.result),
      "ratio",
      "net_debt / equity",
      [derived("net_debt", netDebt, "TRY"), tl(equity)],
    );

    if (totalLiabilities.result.status === "ok") {
      add(
        "liabilities_to_assets",
        "point_in_time",
        pit,
        liabilitiesToAssets(totalLiabilities.result, totalAssets.result),
        "ratio",
        "total_liabilities / total_assets",
        [tl(totalLiabilities), tl(totalAssets)],
      );
    } else {
      const c = collect({ total_assets: totalAssets.result, equity: equity.result });
      const liabilities: Result<bigint> = "values" in c ? ok(c.values.total_assets - c.values.equity) : c;
      add(
        "liabilities_to_assets",
        "point_in_time",
        pit,
        liabilitiesToAssets(asInput(liabilities), totalAssets.result),
        "ratio",
        "(total_assets - equity) / total_assets",
        [tl(totalAssets), tl(equity)],
      );
    }
  }

  // Income statement and cash flow: cumulative.
  const cum = { start: flowStart, end: flowEnd };
  const is = (row: number, code: string, column = CURRENT) => read("income_statement", isRole, row, column, code);
  const cf = (row: number, code: string, column = CURRENT) =>
    read("cash_flow", hasCashFlow ? CASH_FLOW : undefined, row, column, code);

  const ei = {
    gross_profit: is(31, "gross_profit"),
    g_and_a: is(32, "g_and_a"),
    selling_expenses: is(33, "selling_expenses"),
    r_and_d: is(34, "r_and_d"),
    d_and_a: cf(7, "d_and_a"),
  };
  const operatingProfit = is(38, "operating_profit");
  const cfo = cf(2, "cfo");
  const capex = cf(133, "capex");
  const netProfit = is(59, "net_profit");
  const generalIs = isRole !== undefined && report.template_family === "general";

  const ebitdaAValue: Result<bigint> = generalIs && hasCashFlow ? ebitdaAOf(report, CURRENT).result : na("FAVÖK");
  const ebitdaBValue: Result<bigint> =
    isRole !== undefined && hasCashFlow
      ? ebitdaB({ operating_profit: operatingProfit.result, d_and_a: ei.d_and_a.result })
      : na("FAVÖK");
  const ab = collect({ ebitda_b: ebitdaBValue, ebitda_a: ebitdaAValue });
  const ebitdaInputList = [ei.gross_profit, ei.g_and_a, ei.selling_expenses, ei.r_and_d, ei.d_and_a].map(tl);

  add(
    "gross_margin",
    "cumulative",
    cum,
    generalIs ? grossMargin(is(31, "gross_profit").result, is(3, "revenue").result) : na("Brüt marj"),
    "ratio",
    "gross_profit / revenue",
    [tl(is(31, "gross_profit")), tl(is(3, "revenue"))],
  );
  add(
    "ebitda_a",
    "cumulative",
    cum,
    ebitdaAValue,
    "TRY",
    "gross_profit + g_and_a + selling_expenses + r_and_d + d_and_a",
    ebitdaInputList,
  );
  add("ebitda_b", "cumulative", cum, ebitdaBValue, "TRY", "operating_profit + d_and_a", [
    tl(operatingProfit),
    tl(ei.d_and_a),
  ]);
  add(
    "ebitda_b_minus_a",
    "cumulative",
    cum,
    "values" in ab ? ok(ab.values.ebitda_b - ab.values.ebitda_a) : isRole === undefined ? na("FAVÖK") : ab,
    "TRY",
    "ebitda_b - ebitda_a",
    [derived("ebitda_b", ebitdaBValue, "TRY"), derived("ebitda_a", ebitdaAValue, "TRY")],
  );
  add(
    "fcf",
    "cumulative",
    cum,
    hasCashFlow ? freeCashFlow(cfo.result, capex.result) : na("Serbest nakit akışı"),
    "TRY",
    "cfo + capex",
    [tl(cfo), tl(capex)],
  );
  add(
    "cfo_to_ebitda",
    "cumulative",
    cum,
    hasCashFlow ? cfoToEbitda(cfo.result, asInput(ebitdaAValue)) : na("FNA / FAVÖK"),
    "ratio",
    "cfo / ebitda_a",
    [tl(cfo), derived("ebitda_a", ebitdaAValue, "TRY")],
  );
  add(
    "capex_to_d_and_a",
    "cumulative",
    cum,
    hasCashFlow ? capexToDepreciation(capex.result, ei.d_and_a.result) : na("Yatırım / amortisman"),
    "ratio",
    "-capex / d_and_a",
    [tl(capex), tl(ei.d_and_a)],
  );
  const assetsPrior = bs(129, "total_assets:prior_year_end", PRIOR);
  add(
    "accrual_ratio",
    "cumulative",
    cum,
    isRole !== undefined && hasCashFlow && hasBalanceSheet
      ? accrualRatio(netProfit.result, cfo.result, totalAssets.result, assetsPrior.result)
      : na("Tahakkuk oranı"),
    "ratio",
    "(net_profit - cfo) / ((total_assets + total_assets:prior_year_end) / 2)",
    [tl(netProfit), tl(cfo), tl(totalAssets), tl(assetsPrior)],
  );

  if (flowEnd !== null) {
    const quarterPeriod = (end: string) => ({ start: nextDay(monthEndBefore(end, 3)), end });
    const quarter = quarterPeriod(flowEnd);
    const current = quarterReader(report, context, isRole, flowEnd);
    const gp = current(31, "gross_profit");
    const addQuarter = (
      code: string,
      m: ReturnType<typeof quarterCalculation<bigint | number>>,
      unit: MetricUnit,
      period = quarter,
    ) => add(code, "three_month", period, m.result, unit, m.formula, m.inputs, m.derived);

    if (generalIs) {
      const priorEnd = `${Number(flowEnd.slice(0, 4)) - 1}${flowEnd.slice(4)}`;
      const prior = quarterReader(report, context, isRole, priorEnd, true);
      const margin = (profit: QuarterFlow, revenue: QuarterFlow, suffix = "") =>
        quarterCalculation(grossMargin(profit.result, revenue.result), [profit, revenue], " / ", suffix);
      const now = margin(gp, current(3, "revenue"));
      const before = margin(prior(31, "gross_profit"), prior(3, "revenue"), ":prior_year");
      addQuarter("gross_margin", now, "ratio");
      addQuarter("gross_margin", before, "ratio", quarterPeriod(priorEnd));

      const margins = collect({ gross_margin: now.result, "gross_margin:prior_year": before.result });
      const change =
        "values" in margins
          ? ok(pyRound((margins.values.gross_margin - margins.values["gross_margin:prior_year"]) * 10_000))
          : withReasons<number>(margins, [now.result, before.result]);
      const inputs = [
        derived("gross_margin", now.result, "ratio"),
        derived("gross_margin:prior_year", before.result, "ratio"),
      ];
      let formula = "round((gross_margin - gross_margin:prior_year) × 10000) (half to even)";
      if (now.derived || before.derived) {
        inputs.push(...now.inputs, ...before.inputs);
        formula += ` (gross_margin = ${now.formula}, gross_margin:prior_year = ${before.formula})`;
      }
      add(
        "gross_margin_change",
        "three_month",
        quarter,
        change,
        "bps",
        formula,
        inputs,
        change.status === "ok" && (now.derived || before.derived),
      );
    }

    const da = current(7, "d_and_a");
    if (generalIs && hasCashFlow) {
      const ga = current(32, "g_and_a");
      const selling = current(33, "selling_expenses");
      const rd = current(34, "r_and_d");
      const value = ebitdaA({
        gross_profit: gp.result,
        g_and_a: ga.result,
        selling_expenses: selling.result,
        r_and_d: rd.result,
        d_and_a: da.result,
      });
      addQuarter("ebitda_a", quarterCalculation(value, [gp, ga, selling, rd, da], " + "), "TRY");
    } else add("ebitda_a", "three_month", quarter, na("FAVÖK"), "TRY", "", []);
    if (isRole !== undefined && hasCashFlow) {
      const op = current(38, "operating_profit");
      const value = ebitdaB({ operating_profit: op.result, d_and_a: da.result });
      addQuarter("ebitda_b", quarterCalculation(value, [op, da], " + "), "TRY");
    } else add("ebitda_b", "three_month", quarter, na("FAVÖK"), "TRY", "", []);
    if (hasCashFlow) {
      const cash = current(2, "cfo");
      addQuarter("cfo", quarterCalculation(cash.result, [cash], ""), "TRY");
    } else add("cfo", "three_month", quarter, na("İşletme nakit akışı"), "TRY", "", []);
  }

  // TTM (decision 0014): EBITDA A over the last twelve months, with the previous year-end report.
  const ttmPeriod = { start: null, end: flowEnd };
  if (generalIs && hasCashFlow && flowStart !== null && flowEnd !== null) {
    const prior = report.quarter === 4 ? null : context.priorYearEnd;
    const { result: priorYtd, countedAsZero: ytdZeros } = ebitdaAOf(report, PRIOR);
    const fullYear = isFullYear(flowStart as IsoDate, flowEnd as IsoDate);
    let priorFull: Result<bigint> = {
      status: "not_computable",
      reason:
        report.quarter === 4
          ? {
              code: "missing_input",
              message: "Yıl sonu raporu on iki ayı kapsamıyor.",
              needs: ["ebitda_a:prior_full_year"],
            }
          : reportNotLoaded(report, report.year - 1, 4, "ebitda_a:prior_full_year"),
    };
    let fullZeros: string[] = [];
    let priorEnd: IsoDate | null = null;
    if (prior !== null) {
      const priorCells = (role: string, row: number) => prior.cells.get(key(role, row, CURRENT));
      const pRole = incomeRole(prior);
      ({ result: priorFull, countedAsZero: fullZeros } = ebitdaAOf(prior, CURRENT));
      priorEnd =
        (pRole === undefined ? undefined : priorCells(pRole, 3))?.period_end ??
        [...prior.cells.entries()].find(([k]) => k.endsWith(`|${CURRENT}`))?.[1].period_end ??
        null;
    }
    const priceCpi = cpiBetween(report, prior, context.cpi);
    const adjustment = priceCpi === null ? "" : " × CPI(period end) / CPI(previous year end)";
    const ttm = ttmFlow({
      name: "ebitda_a",
      current: ebitdaAValue,
      period: { start: flowStart as IsoDate, end: flowEnd as IsoDate },
      priorYearToDate: priorYtd,
      priorFullYear: priorFull,
      priorFullYearEnd: priorEnd,
      cpi: priceCpi,
    });
    const restated =
      ttm.status === "ok" &&
      !ttm.value.from_full_year_report &&
      prior !== null &&
      !samePresentation(balances(report), balances(prior), ttm.value.cpi_factor);
    const ttmValue: Result<bigint> = restated
      ? notComputable("period_mismatch", RESTATED_YEAR_END, ["ebitda_a:prior_full_year"])
      : ttm.status === "ok"
        ? ok(ttm.value.value)
        : withReport(ttm, fullYear ? [] : [priorFull]);
    const source =
      prior === null ? "no previous year-end report" : `previous year end: disclosure ${prior.disclosure_id}`;
    // The two earlier EBITDA A values are not metrics of their own, so the rows counted as 0 in them are named here.
    const zeros = [
      ...fullZeros.map((code) => `${code}:prior_full_year`),
      ...ytdZeros.map((code) => `${code}:prior_year_to_date`),
    ];
    const assumed = zeros.length > 0 && ttm.status === "ok" ? ` (not reported, counted as 0: ${zeros.join(", ")})` : "";
    add(
      "ebitda_a_ttm",
      "ttm",
      ttmPeriod,
      ttmValue,
      "TRY",
      fullYear
        ? "ebitda_a (the report covers a full year)"
        : `ebitda_a + ebitda_a:prior_full_year${adjustment} - ebitda_a:prior_year_to_date (${source})${assumed}`,
      // The report covers the twelve months itself; the two earlier values are not used.
      fullYear
        ? [derived("ebitda_a", ebitdaAValue, "TRY")]
        : [
            derived("ebitda_a", ebitdaAValue, "TRY"),
            derived("ebitda_a:prior_full_year", priorFull, "TRY"),
            derived("ebitda_a:prior_year_to_date", priorYtd, "TRY"),
          ],
    );
    add(
      "net_debt_to_ebitda",
      "ttm",
      ttmPeriod,
      withReport(netDebtToEbitda(asInput(netDebt), asInput(ttmValue)), [ttmValue]),
      "ratio",
      "net_debt / ebitda_a_ttm",
      [derived("net_debt", netDebt, "TRY"), derived("ebitda_a_ttm", ttmValue, "TRY")],
    );
  } else {
    add("ebitda_a_ttm", "ttm", ttmPeriod, na("Son 12 ay FAVÖK"), "TRY", "", []);
    add("net_debt_to_ebitda", "ttm", ttmPeriod, na("Net borç / FAVÖK"), "ratio", "", []);
  }
  return out;
}

/** The shipped CPI series, read once. */
export function shippedCpiSeries(): CpiSeries {
  shippedCpi ??= readCpiFile(CPI_FILE);
  return shippedCpi;
}
let shippedCpi: CpiSeries | null = null;

/** Latest loaded version for the same company and consolidation, in API version order. */
export async function latestReportId(
  db: Database,
  report: { company_code: string; consolidation_type: string },
  year: number,
  quarter: number,
): Promise<number | null> {
  const [r] = await rows(
    db,
    `SELECT disclosure_id FROM reports
     WHERE company_code = $1 AND consolidation_type = $2 AND year = $3 AND quarter = $4
     ORDER BY published_at DESC NULLS LAST, disclosure_id DESC LIMIT 1`,
    [report.company_code, report.consolidation_type, year, quarter],
  );
  return r === undefined ? null : Number(r.disclosure_id);
}

async function latestReport(db: Database, report: ReportCells, year: number, quarter: number) {
  const id = await latestReportId(db, report, year, quarter);
  return id === null ? null : readReportCells(db, id);
}

async function balanceSheetComplete(db: Database, disclosureId: number): Promise<boolean> {
  const [r] = await rows(
    db,
    `SELECT count(*) AS n FROM check_results
     WHERE disclosure_id = $1 AND check_group IN ('reconciliation', 'balance_sheet') AND status = 'fail'`,
    [BigInt(disclosureId)],
  );
  return Number(r?.n) === 0;
}

export interface RefreshOptions {
  /** The CPI series; defaults to the one that ships with Vigil. */
  cpi?: CpiSeries;
  computedAt?: Date;
}

/** Compute and store the metrics of one loaded report. Returns false when the report is not loaded. */
export async function computeAndStore(db: Database, disclosureId: number, options: RefreshOptions = {}) {
  const report = await readReportCells(db, disclosureId);
  if (report === null) return false;
  const metrics = computeReportMetrics(report, {
    priorYearEnd: report.quarter === 4 ? null : await latestReport(db, report, report.year - 1, 4),
    previousQuarter: report.quarter > 1 ? await latestReport(db, report, report.year, report.quarter - 1) : null,
    cpi: options.cpi ?? shippedCpiSeries(),
    balanceSheetComplete: await balanceSheetComplete(db, disclosureId),
  });
  await writeMetrics(db, report, metrics, { computedAt: options.computedAt });
  return true;
}

/** Reports that may use this period: the next quarter's flows, and next year's TTM and findings (S2, S3). */
async function dependents(
  db: Database,
  period: { company_code: string; consolidation_type: string; year: number; quarter: number },
): Promise<number[]> {
  return (
    await rows(
      db,
      `SELECT disclosure_id FROM reports
       WHERE company_code = $1 AND consolidation_type = $2 AND (
         (year = $3 AND quarter = $4 + 1 AND $4 < 4) OR
         (year = $3 + 1 AND $4 = 4)
       ) ORDER BY disclosure_id`,
      [period.company_code, period.consolidation_type, period.year, period.quarter],
    )
  ).map((r) => Number(r.disclosure_id));
}

export async function periodOf(db: Database, disclosureId: number) {
  const [r] = await rows(
    db,
    "SELECT company_code, consolidation_type, year, quarter FROM reports WHERE disclosure_id = $1",
    [BigInt(disclosureId)],
  );
  return r === undefined
    ? null
    : {
        company_code: String(r.company_code),
        consolidation_type: String(r.consolidation_type),
        year: Number(r.year),
        quarter: Number(r.quarter),
      };
}

/**
 * Refresh the report and its dependents. `removed` gives the period of a report that is
 * no longer loaded. Returns the reports whose metrics were written.
 */
export async function refreshMetrics(
  db: Database,
  disclosureId: number,
  options: RefreshOptions & {
    removed?: { company_code: string; consolidation_type: string; year: number; quarter: number } | null;
  } = {},
): Promise<number[]> {
  const out: number[] = [];
  if (await computeAndStore(db, disclosureId, options)) out.push(disclosureId);
  const period = options.removed ?? (await periodOf(db, disclosureId));
  if (period === null) return out;
  for (const id of await dependents(db, period)) {
    if (id !== disclosureId && (await computeAndStore(db, id, options))) out.push(id);
  }
  return out;
}
