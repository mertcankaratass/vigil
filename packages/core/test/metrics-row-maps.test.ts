/**
 * The 3-month gross margin and the cash flow bridge read their rows by canonical item (#410), tested apart from the
 * author (CONTRIBUTING rule 5). Written from the issue: rows that have a canonical item go through the row maps, the
 * rest stay by number, and the values do not change.
 *
 * The gross margin uses the KATMR golden file. The bridge uses KATMR's 6M 2026 cash flow statement as read by hand
 * for `cashflow.test.ts` (#62), given the labels the row map has for each row, so that `cashFlowBridgeFromFiling`
 * can be compared with `cashFlowBridge` on the same numbers.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type BridgeLine,
  CASH_FLOW_ROLE,
  type CashFlowBridge,
  cashFlowBridge,
  cashFlowBridgeFromFiling,
} from "../src/cashflow.ts";
import { threeMonthGrossMargin } from "../src/metrics.ts";
import type { ParsedFiling } from "../src/parser.ts";
import { ok } from "../src/result.ts";
import { fact, filing, katmrFromGolden, REPO, readCsv } from "./helpers.ts";

/** The filing with every row of `role` moved down by `by`. */
function shifted(f: ParsedFiling, role: string, by: number): ParsedFiling {
  return {
    ...f,
    facts: f.facts.map((x) =>
      x.role_code === role ? { ...x, row_id: x.row_id.replace(/-row-(\d+)$/, (_m, n) => `-row-${Number(n) + by}`) } : x,
    ),
  };
}
const unknownLabels = (f: ParsedFiling, role: string): ParsedFiling => ({
  ...f,
  facts: f.facts.map((x) => (x.role_code === role ? { ...x, label_tr: `${x.label_tr} (yeni)` } : x)),
});

describe("3-month gross margin by canonical item (KATMR 2026/2)", () => {
  const katmr = katmrFromGolden();
  const base = threeMonthGrossMargin(katmr);

  test("the golden filing has both margins", () => {
    expect(base.current.status).toBe("ok");
    expect(base.prior_year.status).toBe("ok");
    expect(base.change_points.status).toBe("ok");
  });

  test("income statement rows moved down by 2: the same margins, from the same columns", () => {
    expect(threeMonthGrossMargin(shifted(katmr, "310003", 2))).toEqual(base);
  });

  test("without the rows' labels in any map, no margin is computed (nothing is read by number)", () => {
    const m = threeMonthGrossMargin(unknownLabels(katmr, "310003"));
    expect(m.current.status).not.toBe("ok");
    expect(m.prior_year.status).not.toBe("ok");
  });
});

/** KATMR 6M 2026 cash flow statement (role 520003, col-4), in TL; the same cells as `cashflow.test.ts`. */
const CF_2026: [number, bigint][] = [
  [2, -40878967n],
  [3, 318919663n],
  [6, 79271672n],
  [7, 45937129n],
  [65, -453441665n],
  [66, 651771n],
  [68, 289461740n],
  [72, 20768497n],
  [81, 201915791n],
  [83, 368834563n],
  [84, -241256975n],
  [88, -46139950n],
  [93, 8160444n],
  [98, -1056971443n],
  [99, 1133897n],
  [102, -55250330n],
  [114, 12345405n],
  [116, 2025958n],
  [133, -69247061n],
];
const NET_PROFIT_2026 = 318664612n; // income statement row 59, col-4
const COL = "col-order-class-4";

/** Row labels of the general template's cash flow statement, from the row map itself. */
const LABELS = new Map(
  readCsv(join(REPO, "packages", "core", "maps", "general.csv"))
    .filter((r) => r.role_code === CASH_FLOW_ROLE)
    .map((r) => [Number(r.row_2026_2), r.label_tr as string]),
);

function katmrCashFlow(): ParsedFiling {
  const cf = CF_2026.map(([row, v]) =>
    fact({
      role_code: CASH_FLOW_ROLE,
      statement_type: "CASH_FLOW_INDIRECT",
      row_id: `general_role_${CASH_FLOW_ROLE}-row-${row}`,
      label_tr: LABELS.get(row) ?? `row ${row}`,
      column_class: COL,
      raw_value: v,
      normalized_value_tl: v,
    }),
  );
  const np = fact({
    role_code: "310003",
    statement_type: "INCOME_STATEMENT",
    row_id: "general_role_310003-row-59",
    label_tr: "DÖNEM KARI (ZARARI)",
    column_class: COL,
    raw_value: NET_PROFIT_2026,
    normalized_value_tl: NET_PROFIT_2026,
  });
  return filing({ role_codes: ["310003", CASH_FLOW_ROLE], facts: [np, ...cf] });
}

describe("cash flow bridge by canonical item (KATMR 6M 2026)", () => {
  const f = katmrCashFlow();
  const byNumber = cashFlowBridge(new Map(CF_2026), ok(NET_PROFIT_2026));

  test("every cash flow row of the test has its label in the map", () => {
    for (const [row] of CF_2026) expect(LABELS.has(row)).toBe(true);
  });

  test("the same bridge as by row number, line for line, and it closes", () => {
    const b = cashFlowBridgeFromFiling(f, COL, ok(NET_PROFIT_2026));
    expect(b).toEqual(byNumber);
    expect(b.closes).toBe(true);
  });

  test("without a net profit given, it is read from the income statement", () => {
    expect(cashFlowBridgeFromFiling(f, COL)).toEqual(byNumber);
  });

  test("rows moved down by 3: the lines with a canonical item keep their values, on the new rows", () => {
    const b = cashFlowBridgeFromFiling(shifted(f, CASH_FLOW_ROLE, 3), COL, ok(NET_PROFIT_2026));
    const lines = (x: CashFlowBridge): BridgeLine[] => [
      x.profit_in_cash_flow,
      x.d_and_a,
      x.working_capital_change,
      x.cash_from_operations,
      x.operating_cash_flow,
      ...x.working_capital_components.slice(0, 3),
    ];
    const before = lines(byNumber);
    lines(b).forEach((moved, i) => {
      expect(moved).toEqual({ ...(before[i] as BridgeLine), row: Number(before[i]?.row) + 3 });
    });
  });

  test("rows moved down by 3: the lines without a canonical item are found by their labels too (#522)", () => {
    const b = cashFlowBridgeFromFiling(shifted(f, CASH_FLOW_ROLE, 3), COL, ok(NET_PROFIT_2026));
    expect(b.non_cash_adjustments).toEqual({ ...byNumber.non_cash_adjustments, row: 9 });
    expect(b.working_capital_components.slice(3).map((l) => l.value)).toEqual(
      byNumber.working_capital_components.slice(3).map((l) => l.value),
    );
    expect(b.payments.map((l) => [l.row, l.code, l.value])).toEqual(
      byNumber.payments.map((l) => [Number(l.row) + 3, l.code, l.value]),
    );
    expect(b.closes).toBe(true);
  });

  test("lines the maps do not know are not reported, whatever their number", () => {
    const b = cashFlowBridgeFromFiling(unknownLabels(f, CASH_FLOW_ROLE), COL, ok(NET_PROFIT_2026));
    expect(b.non_cash_adjustments.value.status).toBe("not_reported");
    expect(b.payments).toEqual([]);
  });

  test("a canonical row the maps cannot find is not reported, never zero, and the bridge does not claim to close", () => {
    const b = cashFlowBridgeFromFiling(unknownLabels(f, CASH_FLOW_ROLE), COL, ok(NET_PROFIT_2026));
    for (const l of [b.profit_in_cash_flow, b.working_capital_change, b.cash_from_operations, b.operating_cash_flow]) {
      expect(l.value.status).toBe("not_reported");
    }
    expect(b.closes).toBeNull();
  });
});
