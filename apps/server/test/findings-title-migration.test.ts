/**
 * Migration 10 drops `findings.title` (#411), tested apart from the author of the migration (CONTRIBUTING rule 5).
 * The migration rebuilds the table, so besides "the column is gone" it must keep every other column's data, the
 * primary key and the CHECK and NOT NULL constraints, and leave the finding steps alone.
 */
import { describe, expect, test } from "bun:test";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { detectGrossMarginDeviation, type SignalObject } from "@vigil/core";
import { CONFIG, katmrFromGolden, MANUFACTURING } from "../../../packages/core/test/helpers.ts";
import { close, connect, loadFiling, rows } from "../src/db.ts";
import { writeFindings } from "../src/findings-store.ts";
import { migrate } from "../src/migrate.ts";
import { MIGRATIONS } from "../src/schema.ts";

const COLUMNS_AFTER = [
  "id",
  "rule",
  "company_code",
  "disclosure_id",
  "year",
  "quarter",
  "size_value",
  "size_unit",
  "rank_score",
  "summary",
  "formula",
  "config_version",
  "created_at",
  "calculation_formula",
  "definition_id",
];

const read = async (con: DuckDBConnection, sql: string) => (await con.runAndReadAll(sql)).getRowObjectsJS();

/** A version 9 database with one finding per rule: one stored before version 8 (no steps), two with steps. */
async function version9(): Promise<DuckDBConnection> {
  const con = await (await DuckDBInstance.create(":memory:")).connect();
  await migrate(
    con,
    MIGRATIONS.filter((m) => m.version <= 9),
  );
  await con.run(`
    INSERT INTO findings (id, rule, company_code, disclosure_id, year, quarter, title, size_value, size_unit,
      rank_score, summary, formula, config_version, created_at, calculation_formula, definition_id)
    VALUES
      ('2026-2-AAAAA-gross_margin_change', 'gross_margin_change', 'AAAAA', 1000001, 2026, 2, 'Başlık A',
       '-2596', 'bps', 2.6, '{"delta_bps":-2596}', 'f1', '2026-11-01', TIMESTAMP '2026-11-16 08:00:00', 'cf1',
       'gross_margin_change'),
      ('2026-2-BBBBB-profit_cash_divergence', 'profit_cash_divergence', 'BBBBB', 1000002, 2026, 2, 'Başlık B',
       '1399269000', 'TRY', 1.4, '{}', 'f2', '2026-11-01', TIMESTAMP '2026-11-17 09:30:00', 'cf2',
       'profit_cash_divergence'),
      ('2025-4-CCCCC-restated_comparatives', 'restated_comparatives', 'CCCCC', 1000003, 2025, 4, 'Başlık C',
       '71', 'count', 0.71, '{}', 'f3', '2026-10-01', TIMESTAMP '2026-10-02 10:00:00', NULL, NULL)`);
  await con.run(`
    INSERT INTO finding_steps (rule, disclosure_id, config_version, position, step_id, label, formula, result)
    VALUES ('gross_margin_change', 1000001, '2026-11-01', 0, 'revenue_q', 'Hasılat', NULL, '879599263'),
           ('gross_margin_change', 1000001, '2026-11-01', 1, 'margin_q', 'Brüt marj', 'gp / rev', '0.215430')`);
  return con;
}

describe("migration 10: findings.title (#411)", () => {
  test("keeps every finding and every other column exactly, and the steps", async () => {
    const con = await version9();
    const before = await read(con, "SELECT * EXCLUDE (title) FROM findings ORDER BY id");
    const steps = await read(con, "SELECT * FROM finding_steps ORDER BY position");

    expect(await migrate(con)).toEqual([10]);

    expect(await read(con, "SELECT * FROM findings ORDER BY id")).toEqual(before);
    expect(await read(con, "SELECT * FROM finding_steps ORDER BY position")).toEqual(steps);
    expect(before).toHaveLength(3);
  });

  test("leaves the columns in their order, without title", async () => {
    const con = await version9();
    await migrate(con);
    const columns = await read(
      con,
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'findings' ORDER BY ordinal_position",
    );
    expect(columns.map((c) => c.column_name)).toEqual(COLUMNS_AFTER);
  });

  test("keeps the primary key, the CHECKs and NOT NULL", async () => {
    const con = await version9();
    await migrate(con);
    const insert = (rule: string, disclosure: number, unit: string, company: string | null = "'ZZZZZ'") =>
      con.run(`
        INSERT INTO findings (id, rule, company_code, disclosure_id, year, quarter, size_value, size_unit, rank_score,
          summary, formula, config_version, created_at)
        VALUES ('x', '${rule}', ${company}, ${disclosure}, 2026, 2, '1', '${unit}', 1, '{}', 'f', '2026-11-01', now())`);

    await expect(insert("gross_margin_change", 1000001, "bps")).rejects.toThrow(); // same (rule, disclosure, config)
    await expect(insert("buy_signal", 1000009, "bps")).rejects.toThrow(); // rule not allowed
    await expect(insert("gross_margin_change", 1000009, "USD")).rejects.toThrow(); // unit not allowed
    await expect(insert("gross_margin_change", 1000009, "bps", "NULL")).rejects.toThrow(); // company_code NOT NULL
    await insert("gross_margin_change", 1000009, "bps");
    expect(await read(con, "SELECT count(*) AS n FROM findings")).toEqual([{ n: 4n }]);
  });

  test("runs once", async () => {
    const con = await version9();
    expect(await migrate(con)).toEqual([10]);
    expect(await migrate(con)).toEqual([]);
  });

  test("a new database stores KATMR's S1 finding without a title, size −2596 bps", async () => {
    const db = await connect(":memory:");
    try {
      const katmr = katmrFromGolden();
      await loadFiling(db, katmr);
      const s1 = detectGrossMarginDeviation(katmr, CONFIG, MANUFACTURING) as SignalObject;
      await writeFindings(db, [katmr.disclosure_id], [s1], { configVersion: CONFIG.version });
      const stored = await rows(db, "SELECT * FROM findings");
      expect(stored).toHaveLength(1);
      expect(stored[0]).not.toHaveProperty("title");
      expect(stored[0]).toMatchObject({ rule: "gross_margin_change", size_value: "-2596", size_unit: "bps" });
    } finally {
      close(db);
    }
  });
});
