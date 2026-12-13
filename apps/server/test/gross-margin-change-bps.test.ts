/**
 * The stored gross margin change is in whole basis points (#473), tested apart from the author of the fix
 * (CONTRIBUTING rule 5). Each report below has only revenue (row 3) and gross profit (row 31) in its 3-month columns,
 * so the change can be worked out by hand:
 *
 *   change = (gross_profit_q / revenue_q − gross_profit_q_prior / revenue_q_prior) × 10,000, rounded half to even.
 *
 * Ties use revenue 320,000 and gross profit in steps of 625 TL, so both margins are exact binary fractions and the
 * change is exactly x.5 (e.g. 10,000 / 320,000 × 10,000 = 312.5). Half to even gives 312, where `Math.round` would
 * give 313; −312.5 gives −312, where `Math.round` would give −312 too but 937.5 / −937.5 tell the two apart again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseKapXls } from "@vigil/core";
import { close, connect, type Database, loadFiling } from "../src/db.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";
import { type FixtureFiling, fileName, kapHtml } from "./fixtures/index.ts";

const HEADERS = [
  "Cari Dönem <br>01.01.2026 - 30.06.2026",
  "Önceki Dönem <br>01.01.2025 - 30.06.2025",
  "Cari Dönem 3 Aylık <br>01.04.2026 - 30.06.2026",
  "Önceki Dönem 3 Aylık <br>01.04.2025 - 30.06.2025",
];

/** A 2026/2 report whose 3-month (and cumulative) revenue and gross profit are the given amounts. */
function report(disclosureId: number, rev: number, gp: number, revPrior: number, gpPrior: number): FixtureFiling {
  return {
    ticker: "TSTBP",
    disclosureId,
    year: 2026,
    quarter: 2,
    family: "general",
    unit: "TL",
    multiplier: 1n,
    consolidation: "Konsolide",
    published: "17.08.2026 19:05:18",
    tables: [
      {
        role: "310003",
        headers: HEADERS,
        rows: [
          { row: 3, label: "Hasılat", values: { 4: rev, 5: revPrior, 6: rev, 7: revPrior } },
          { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: gp, 5: gpPrior, 6: gp, 7: gpPrior } },
        ],
      },
    ],
  };
}

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
});
afterEach(() => close(db));

async function storedChange(f: FixtureFiling) {
  await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
  await refreshMetrics(db, f.disclosureId);
  return (await readMetrics(db, f.disclosureId)).find(
    (m) => m.metric_code === "gross_margin_change" && m.period_type === "three_month",
  );
}

describe("gross_margin_change in whole basis points (#473)", () => {
  test("a change with a fraction is rounded to the nearest basis point", async () => {
    // 100,000 / 300,000 − 100,000 / 400,000 = 0.0833… → 833.33 bps → 833.
    const down = await storedChange(report(9_473_001, 300_000, 100_000, 400_000, 100_000));
    expect(down?.unit).toBe("bps");
    expect(down?.value).toBe("833");
    // 200,000 / 300,000 − 200,000 / 400,000 = 0.1666… → 1,666.67 bps → 1667.
    expect((await storedChange(report(9_473_002, 300_000, 200_000, 400_000, 200_000)))?.value).toBe("1667");
    // 100,000 / 400,000 − 200,000 / 300,000 = −0.4166… → −4,166.67 bps → −4167.
    expect((await storedChange(report(9_473_003, 400_000, 100_000, 300_000, 200_000)))?.value).toBe("-4167");
  });

  test("an exact half rounds to the even basis point, in both directions", async () => {
    const cases: [number, number, number, string][] = [
      // [id, gross profit now, gross profit a year earlier, expected], revenue 320,000 in both quarters
      [9_473_011, 170_000, 160_000, "312"], // +312.5
      [9_473_012, 150_000, 160_000, "-312"], // −312.5
      [9_473_013, 190_000, 160_000, "938"], // +937.5
      [9_473_014, 130_000, 160_000, "-938"], // −937.5
    ];
    for (const [id, gp, gpPrior, expected] of cases) {
      expect((await storedChange(report(id, 320_000, gp, 320_000, gpPrior)))?.value).toBe(expected);
    }
  });

  test("the stored value is always a whole number and the formula says how it was rounded", async () => {
    const m = await storedChange(report(9_473_021, 300_000, 100_000, 400_000, 100_000));
    expect(m?.value).toMatch(/^-?\d+$/);
    expect(m?.formula).toContain("round(");
    expect(m?.formula).toContain("half to even");
  });

  test("a missing margin stays not computable, never 0", async () => {
    const f = report(9_473_031, 300_000, 100_000, 400_000, 100_000);
    const income = f.tables[0];
    if (income) income.rows = income.rows.map((r) => (r.row === 31 ? { ...r, values: { 4: 100_000, 6: 100_000 } } : r));
    const m = await storedChange(f);
    expect(m?.status).toBe("not_computable");
    expect(m?.value ?? null).toBeNull();
  });
});
