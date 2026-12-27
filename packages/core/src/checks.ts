/**
 * Consistency checks on one filing (#15-#18, decisions 0003 and 0006).
 *
 * Every check compares values from the same filing, so both are in the same reporting unit and purchasing power.
 * Supported templates: `general` and `holding`, which share the balance sheet and cash flow layout. Other
 * templates are reported as `not_checked` with the reason; nothing is guessed.
 *
 * Row numbers in the formulas and the check names are those of the row maps (2026/2). A filing's lines are matched to
 * them by label, because older templates number the same lines differently (#523).
 *
 * - `blocking`: the balance sheet balances, its profit equals the parent-company profit, and every subtotal equals
 *   the sum of its components. A filing that fails one of these produces no findings.
 * - `informational`: cash in the cash flow statement versus cash in the balance sheet (IAS 7 allows a different
 *   definition of cash; the difference is reported but does not block the filing).
 */
import {
  BALANCE_SHEET_COLUMNS,
  BALANCE_SHEET_ROLES,
  BALANCE_SHEET_SUBTOTALS,
  CASH_FLOW_COLUMNS,
  CASH_FLOW_DIRECT_SUBTOTALS,
  CASH_FLOW_ROLES,
  CASH_FLOW_SUBTOTALS,
  type Formula,
  INCOME_STATEMENT_COLUMNS,
  INCOME_STATEMENT_ROLES,
  INCOME_STATEMENT_SUBTOTALS,
} from "./formulas.ts";
import type { ParsedFiling, ParsedFinancialFact } from "./parser.ts";
import { defaultRowMaps, type RowResolution, resolveRows, type UnknownRow } from "./row-map.ts";
import { pyRepr } from "./text.ts";

export const SUPPORTED_FAMILIES = ["general", "holding"] as const;
export const CURRENT = "col-order-class-4";
export const PRIOR = "col-order-class-5";

/** One unit of the reporting unit (1 TL, 1,000 TL or 1,000,000 TL) per component of a subtotal. */
export const ROUNDING_TOLERANCE = 1n;
/**
 * Two reported figures compared directly (e.g. balance sheet profit vs parent-company profit) may each be the result
 * of several rounded amounts; 2026/1-2 show differences of 2 to 4 units (#148, decision 0006).
 */
export const SINGLE_VALUE_TOLERANCE = 5n;

export type Severity = "blocking" | "informational";
export type CheckStatus = "pass" | "fail" | "not_checked";

export interface CheckResult {
  name: string;
  severity: Severity;
  status: CheckStatus;
  /** Raw values, in the filing's reporting unit. */
  left: bigint | null;
  right: bigint | null;
  /** "row_id column" */
  left_source: string | null;
  right_source: string | null;
  reason: string | null;
  /** Largest difference accepted as a pass, in the filing's reporting unit (#183); null when not checked. */
  tolerance: bigint | null;
}

export function result(
  name: string,
  severity: Severity,
  status: CheckStatus,
  fields: Partial<Pick<CheckResult, "left" | "right" | "left_source" | "right_source" | "reason" | "tolerance">> = {},
): CheckResult {
  return {
    name,
    severity,
    status,
    left: fields.left ?? null,
    right: fields.right ?? null,
    left_source: fields.left_source ?? null,
    right_source: fields.right_source ?? null,
    reason: fields.reason ?? null,
    tolerance: fields.tolerance ?? null,
  };
}

export function difference(r: Pick<CheckResult, "left" | "right">): bigint | null {
  return r.left === null || r.right === null ? null : r.left - r.right;
}

const abs = (n: bigint) => (n < 0n ? -n : n);

/** (role code, map row number) candidates and the label of that row. */
type RowSpec = readonly [readonly (readonly [string, number])[], string];

const TOTAL_ASSETS: RowSpec = [[["210015", 129]], "TOPLAM VARLIKLAR"];
const TOTAL_LIABILITIES_AND_EQUITY: RowSpec = [[["210015", 297]], "TOPLAM KAYNAKLAR"];
const BS_NET_PROFIT: RowSpec = [[["210015", 294]], "Net Dönem Karı veya Zararı"];
const BS_CASH: RowSpec = [[["210015", 4]], "Nakit ve Nakit Benzerleri"];
const PARENT_PROFIT: RowSpec = [
  [
    ["310003", 62],
    ["310000", 62],
    ["310002", 62],
    ["310004", 64],
  ],
  "Ana Ortaklık Payları",
];
const CF_CASH_END: RowSpec = [
  [
    ["520003", 209],
    ["510011", 121],
  ],
  "DÖNEM SONU NAKİT VE NAKİT BENZERLERİ",
];
const CF_CASH_BEGIN: RowSpec = [
  [
    ["520003", 207],
    ["510011", 119],
  ],
  "DÖNEM BAŞI NAKİT VE NAKİT BENZERLERİ",
];

/** The filing's facts by role, map row number and column. */
type FactIndex = Map<string, ParsedFinancialFact>;
const key = (role: string, row: number, column: string) => `${role}|${row}|${column}`;
const rowNumber = (rowId: string) => Number(rowId.slice(rowId.lastIndexOf("-row-") + 5));

function index(facts: readonly ParsedFinancialFact[], resolved: RowResolution): FactIndex {
  const out: FactIndex = new Map();
  for (const f of facts) {
    const row = resolved.templateRows.get(f.row_id);
    if (row !== undefined) out.set(key(f.role_code, row, f.column_class), f);
  }
  return out;
}

function find(
  facts: FactIndex,
  unknown: readonly UnknownRow[],
  spec: RowSpec,
  column: string,
): [ParsedFinancialFact | null, string | null] {
  const [candidates, label] = spec;
  for (const [role, row] of candidates) {
    const fact = facts.get(key(role, row, column));
    if (fact !== undefined) return [fact, null];
    const other = unknown.find((u) => u.role_code === role && u.row === row);
    if (other !== undefined) return [null, `${other.row_id} is ${pyRepr(other.label_tr)}, expected ${pyRepr(label)}`];
  }
  const rows = candidates.map(([role, row]) => `${role}-row-${row}`).join(", ");
  return [null, `no value for ${pyRepr(label)} (${rows}) in ${column}`];
}

function compare(
  name: string,
  severity: Severity,
  facts: FactIndex,
  unknown: readonly UnknownRow[],
  left: RowSpec,
  leftColumn: string,
  right: RowSpec,
  rightColumn: string,
): CheckResult {
  const [lf, lReason] = find(facts, unknown, left, leftColumn);
  const [rf, rReason] = find(facts, unknown, right, rightColumn);
  if (lf === null || rf === null) {
    return result(name, severity, "not_checked", { reason: [lReason, rReason].filter((r) => r).join("; ") });
  }
  return result(name, severity, abs(lf.raw_value - rf.raw_value) <= SINGLE_VALUE_TOLERANCE ? "pass" : "fail", {
    left: lf.raw_value,
    right: rf.raw_value,
    left_source: `${lf.row_id} ${leftColumn}`,
    right_source: `${rf.row_id} ${rightColumn}`,
    tolerance: SINGLE_VALUE_TOLERANCE,
  });
}

const CHECKS: readonly (readonly [string, Severity, RowSpec, string, RowSpec, string])[] = [
  [
    "total_assets_equal_liabilities_and_equity_current",
    "blocking",
    TOTAL_ASSETS,
    CURRENT,
    TOTAL_LIABILITIES_AND_EQUITY,
    CURRENT,
  ],
  [
    "total_assets_equal_liabilities_and_equity_prior",
    "blocking",
    TOTAL_ASSETS,
    PRIOR,
    TOTAL_LIABILITIES_AND_EQUITY,
    PRIOR,
  ],
  ["balance_sheet_profit_equals_parent_profit", "blocking", BS_NET_PROFIT, CURRENT, PARENT_PROFIT, CURRENT],
  ["cash_flow_end_cash_equals_balance_sheet_cash", "informational", CF_CASH_END, CURRENT, BS_CASH, CURRENT],
  ["cash_flow_begin_cash_equals_prior_balance_sheet_cash", "informational", CF_CASH_BEGIN, CURRENT, BS_CASH, PRIOR],
];

/** Cross-statement checks on one filing (#18). Unsupported templates give `not_checked`. */
export function reconcile(filing: ParsedFiling): CheckResult[] {
  if (!(SUPPORTED_FAMILIES as readonly string[]).includes(filing.template_family)) {
    const reason = `template ${pyRepr(filing.template_family)} is not supported yet`;
    return CHECKS.map(([name, severity]) => result(name, severity, "not_checked", { reason }));
  }
  const resolved = resolveRows(filing, defaultRowMaps());
  const facts = index(filing.facts, resolved);
  return CHECKS.map(([name, severity, l, lc, r, rc]) => compare(name, severity, facts, resolved.unknown, l, lc, r, rc));
}

/** Blocking checks that failed. A filing with any of these produces no findings. */
export function blockingFailures<T extends CheckResult>(results: readonly T[]): T[] {
  return results.filter((r) => r.severity === "blocking" && r.status === "fail");
}

/** Recompute each income statement subtotal from its components, per column (#15). */
export function incomeStatementSubtotals(filing: ParsedFiling): CheckResult[] {
  return subtotals(
    filing,
    "income_statement",
    ["general"],
    INCOME_STATEMENT_ROLES,
    INCOME_STATEMENT_COLUMNS,
    INCOME_STATEMENT_SUBTOTALS,
  );
}

/** Recompute each balance sheet subtotal from its components, per column (#16). */
export function balanceSheetSubtotals(filing: ParsedFiling): CheckResult[] {
  return subtotals(
    filing,
    "balance_sheet",
    SUPPORTED_FAMILIES,
    BALANCE_SHEET_ROLES,
    BALANCE_SHEET_COLUMNS,
    BALANCE_SHEET_SUBTOTALS,
  );
}

/** Recompute each cash flow statement subtotal from its components, per column (#17). */
export function cashFlowSubtotals(filing: ParsedFiling): CheckResult[] {
  const direct = !filing.role_codes.includes("520003") && filing.role_codes.includes("510011");
  return subtotals(
    filing,
    "cash_flow",
    SUPPORTED_FAMILIES,
    CASH_FLOW_ROLES,
    CASH_FLOW_COLUMNS,
    direct ? CASH_FLOW_DIRECT_SUBTOTALS : CASH_FLOW_SUBTOTALS,
  );
}

/**
 * Recompute subtotals from their components, per column.
 *
 * - A subtotal whose components are all unreported is `not_checked`: the company gave only the total.
 * - Each component may be rounded by one reporting unit, so the tolerance is the number of components.
 * - A group total left empty while its components are filled still counts in the group above it: its value is then
 *   the sum of its own components (a company may fill a breakdown without the total).
 * - A difference is a failure only when every line among the components is known. A line the row maps do not know may be
 *   the missing amount: then the check is `not_checked` (#523).
 */
function subtotals(
  filing: ParsedFiling,
  statement: string,
  families: readonly string[],
  roles: readonly string[],
  columns: readonly string[],
  formulas: readonly Formula[],
): CheckResult[] {
  const family = filing.template_family;
  const role = roles.find((r) => filing.role_codes.includes(r));
  if (!families.includes(family) || role === undefined) {
    const reason = `${statement} subtotals are defined for ${families.join("/")} (${roles.join(", ")})`;
    return [result(`${statement}_subtotals`, "blocking", "not_checked", { reason })];
  }
  const own = filing.facts.filter((f) => f.role_code === role);
  const resolved = resolveRows({ facts: own }, defaultRowMaps());
  const facts = index(own, resolved);
  if (own.length === 0) {
    const reason = `no ${statement.replaceAll("_", " ")} values were parsed for ${role}`;
    return [result(`${statement}_subtotals`, "blocking", "not_checked", { reason })];
  }

  const at = (n: number, column: string) => facts.get(key(role, n, column));
  // The filing's own row ids; a line it does not have is named by its map number.
  const ids = new Map([...facts.values()].map((f) => [resolved.templateRows.get(f.row_id) as number, f.row_id]));
  const rowId = (n: number) => ids.get(n) ?? `${family}_role_${role}-row-${n}`;
  const groups = new Map<number, readonly number[]>();
  for (const [total, , parts] of formulas) if (!groups.has(total)) groups.set(total, parts);

  const value = (n: number, column: string): bigint | null => {
    const fact = at(n, column);
    if (fact !== undefined) return fact.raw_value;
    const parts = groups.get(n);
    if (parts === undefined) return null;
    const values = parts.map((p) => value(p, column)).filter((v): v is bigint => v !== null);
    return values.length > 0 ? values.reduce((a, b) => a + b, 0n) : null;
  };

  // Lines the maps do not know, with the map row of the known line before them: which formula they may belong to.
  const known = [...resolved.templateRows]
    .map(([id, row]) => [rowNumber(id), row] as const)
    .sort((a, b) => a[0] - b[0]);
  const unknown = resolved.unknown.map((u): [UnknownRow, number] => [
    u,
    known.filter(([n]) => n < u.row).at(-1)?.[1] ?? 0,
  ]);
  const unknownAmong = (totalRow: number, parts: readonly number[], column: string) => {
    const rows = [totalRow, ...parts, ...parts.flatMap((p) => groups.get(p) ?? [])];
    const [first, last] = [Math.min(...rows), Math.max(...rows)];
    return unknown.find(
      ([u, after]) =>
        after >= first && after <= last && own.some((f) => f.row_id === u.row_id && f.column_class === column),
    )?.[0];
  };

  const results: CheckResult[] = [];
  for (const [totalRow, , parts] of formulas) {
    const name = `${statement}_row_${totalRow}_equals_rows_${parts.join("+")}`;
    for (const column of columns) {
      const components = new Map<number, bigint>();
      for (const p of parts) {
        const v = value(p, column);
        if (v !== null && !components.has(p)) components.set(p, v);
      }
      const total = at(totalRow, column);
      const source = `${rowId(totalRow)} ${column}`;
      if (components.size === 0) {
        if (total !== undefined) {
          results.push(
            result(name, "blocking", "not_checked", {
              left_source: source,
              reason: `${source}: components not reported`,
            }),
          );
        }
        continue;
      }
      if (total === undefined) {
        const reason = `${source}: total not reported; its components count in the group above`;
        results.push(result(name, "blocking", "not_checked", { left_source: source, reason }));
        continue;
      }
      const sum = [...components.values()].reduce((a, b) => a + b, 0n);
      // One unit per component of the formula, reported or not.
      const tolerance = ROUNDING_TOLERANCE * BigInt(parts.length);
      const passes = abs(total.raw_value - sum) <= tolerance;
      const stranger = passes ? undefined : unknownAmong(totalRow, parts, column);
      if (stranger !== undefined) {
        const reason = `${source}: ${stranger.row_id} (${pyRepr(stranger.label_tr)}) is not in the row maps`;
        results.push(result(name, "blocking", "not_checked", { left_source: source, reason }));
        continue;
      }
      results.push(
        result(name, "blocking", passes ? "pass" : "fail", {
          left: total.raw_value,
          right: sum,
          left_source: source,
          right_source: [...components.keys()].map(rowId).join(", "),
          tolerance,
        }),
      );
    }
  }
  return results;
}
