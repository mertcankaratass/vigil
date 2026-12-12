/**
 * Concurrent readers (#483): API requests run at the same time, and a DuckDB connection runs one query at a time.
 * Started together on one connection, queries can fail with "Failed to execute prepared statement" (seen in the e2e
 * job: the company page asks for three statements and the metrics at once). `readerOf` gives each query its own
 * connection to the same database.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { close, connect, type Database, readerOf, rows } from "../src/db.ts";

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
  await db.con.run("CREATE TABLE t AS SELECT range AS i, range::VARCHAR AS s FROM range(300000)");
});
afterEach(() => close(db));

/** 40 rounds of 30 queries started together, alternating a scan and a sort; returns the failures. */
async function burst(target: Database): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (let round = 0; round < 40; round++) {
    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, k) =>
        k % 2
          ? rows(target, "SELECT count(*) AS c FROM t WHERE s LIKE $1", [`%${k}%`])
          : rows(target, "SELECT i FROM t WHERE i < $1 ORDER BY i DESC LIMIT 50", [k * 1000]),
      ),
    );
    for (const r of settled) if (r.status === "rejected") failures.push(r.reason);
  }
  return failures;
}

describe("readerOf", () => {
  test("queries started together all succeed, with the right answers", async () => {
    expect(await burst(readerOf(db))).toEqual([]);
    const reader = readerOf(db);
    const [a, b] = await Promise.all([
      rows(reader, "SELECT count(*) AS c FROM t WHERE i < $1", [10]),
      rows(reader, "SELECT max(i) AS m FROM t"),
    ]);
    expect(a).toEqual([{ c: 10n }]);
    expect(b).toEqual([{ m: 299999n }]);
  }, 60_000);

  test("sees what the writing connection has committed", async () => {
    const reader = readerOf(db);
    await db.con.run("CREATE TABLE w (v INTEGER)");
    await db.con.run("INSERT INTO w VALUES (1), (2)");
    expect(await rows(reader, "SELECT sum(v) AS s FROM w")).toEqual([{ s: 2n + 1n }]);
  });

  test("does not see a write that is not committed yet", async () => {
    const reader = readerOf(db);
    await db.con.run("CREATE TABLE w (v INTEGER)");
    await db.con.run("BEGIN TRANSACTION");
    await db.con.run("INSERT INTO w VALUES (7)");
    expect(await rows(reader, "SELECT count(*) AS c FROM w")).toEqual([{ c: 0n }]);
    await db.con.run("COMMIT");
    expect(await rows(reader, "SELECT count(*) AS c FROM w")).toEqual([{ c: 1n }]);
  });

  test("leaves the writing connection to its own queries", async () => {
    expect(readerOf(db).con).toBe(db.con);
    expect(db.connectionPerQuery).toBeUndefined();
    expect(await rows(db, "SELECT count(*) AS c FROM t")).toEqual([{ c: 300000n }]);
  });
});
