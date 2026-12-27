/** Removing a quarter in small steps (#526): the server answers meanwhile, and an interrupted removal is finished. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { katmrFromGolden } from "../../../packages/core/test/helpers.ts";
import { loadFiling, rows } from "../src/db.ts";
import { finishRemoval, startRemoval, unfinishedRemovals } from "../src/quarter-storage.ts";
import { computeAndStore } from "../src/report-metrics.ts";
import { startServer, type VigilServer } from "../src/server.ts";
import { migrateStore } from "../src/store-schema.ts";
import { openStore, type Store } from "../src/zova.ts";

let dir: string;
let server: VigilServer | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigil-removal-"));
});
afterEach(async () => {
  await server?.stop();
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

const start = async () => {
  server = await startServer({ dataDir: dir, port: 0, collect: false });
  await server.processed();
  return server;
};

/** A stored file without an event, so the processor leaves it alone. */
function addFile(store: Store, disclosureId: number, quarter: number, bytes: Uint8Array): string {
  const id = store.putObject(bytes);
  store.run(
    `INSERT INTO raw_files (object_id, disclosure_id, company_code, raw_ticker_group, year, quarter, file_name,
       size_bytes, downloaded_at, source_url, stored_at)
     VALUES (?1, ?2, 'TEST', 'TEST', 2026, ?3, ?4, ?5, '2026-11-01T00:00:00Z', 'https://kap', '2026-11-01T00:00:00Z')`,
    [id, disclosureId, quarter, `TEST_${disclosureId}_2026_${quarter}.xls`, bytes.length],
  );
  return id;
}
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const count = (store: Store, sql: string) => Number(store.query(sql)[0]?.n);
const leftOver = (store: Store) =>
  ["quarter_removals", "removed_objects", "removal_recomputes"].map((t) => count(store, `SELECT count(*) n FROM ${t}`));

test("while a quarter with 400 objects is removed, /v1/ready answers", async () => {
  const s = await start();
  s.store.transaction((store) => {
    for (let i = 0; i < 400; i++) addFile(store, 5_000 + i, 1, random(60_000));
    addFile(store, 9_000, 2, random(60_000));
  });

  let removing = true;
  const removal = fetch(`${s.url}/v1/quarters/2026-1`, { method: "DELETE" }).finally(() => {
    removing = false;
  });
  const during: number[] = [];
  while (removing) {
    const res = await fetch(`${s.url}/v1/ready`);
    if (removing) during.push(res.status);
  }
  expect((await removal).status).toBe(200);
  expect(during.length).toBeGreaterThan(3);
  expect(new Set(during)).toEqual(new Set([200]));
  expect(count(s.store, "SELECT count(*) n FROM raw_files")).toBe(1);
  expect(count(s.store, "SELECT count(DISTINCT object_id) n FROM _zova_object_chunks")).toBe(1);
  expect(leftOver(s.store)).toEqual([0, 0, 0]);
}, 30_000);

test("a removal that was interrupted is finished at the next start", async () => {
  const store = openStore(dir);
  migrateStore(store);
  const ids = [1, 2, 3].map((i) => addFile(store, 5_000 + i, 1, random(1_000)));
  const kept = addFile(store, 9_000, 2, random(1_000));
  expect(startRemoval(store, { year: 2026, quarter: 1 })).toBe(3);
  expect(unfinishedRemovals(store)).toEqual([{ year: 2026, quarter: 1 }]);
  store.close(); // the server ends here, before any object is deleted

  const s = await start();
  await s.queue.idle();
  expect(ids.map((id) => s.store.hasObject(id))).toEqual([false, false, false]);
  expect(s.store.hasObject(kept)).toBe(true);
  expect(leftOver(s.store)).toEqual([0, 0, 0]);
});

test("reports that read figures of the removed quarter are computed again, also after an interruption", async () => {
  const s = await start();
  const report = katmrFromGolden();
  await loadFiling(s.db, report);
  await computeAndStore(s.db, report.disclosure_id);
  const metrics = () =>
    rows(
      s.db,
      "SELECT metric_code, period_type, status, value FROM metrics ORDER BY metric_code, period_type, period_end",
    );
  const right = await metrics();
  expect(right.length).toBeGreaterThan(0);

  // As the server left it when it ended after the DuckDB rows were deleted: only the archive knows this report is stale.
  await s.db.con.run("UPDATE metric_inputs SET source_disclosure_id = 1 WHERE position = 0");
  await s.db.con.run("UPDATE metrics SET value = '1' WHERE value IS NOT NULL");
  startRemoval(s.store, { year: 2026, quarter: 1 });
  s.store.run("INSERT INTO removal_recomputes VALUES (?1, 'metrics')", [report.disclosure_id]);

  await finishRemoval(s.store, s.db, { year: 2026, quarter: 1 });
  expect(await metrics()).toEqual(right);
  expect(await rows(s.db, "SELECT * FROM metric_inputs WHERE source_disclosure_id = 1")).toEqual([]);
  expect(leftOver(s.store)).toEqual([0, 0, 0]);
});

test("an object that another quarter uses, or that is stored again meanwhile, stays", async () => {
  const s = await start();
  const [shared, again, gone] = [random(1_000), random(1_000), random(1_000)];
  const ids = [shared, again, gone].map((bytes, i) => addFile(s.store, 5_000 + i, 1, bytes));
  addFile(s.store, 9_000, 2, shared);
  startRemoval(s.store, { year: 2026, quarter: 1 });
  addFile(s.store, 9_001, 2, again);
  await finishRemoval(s.store, s.db, { year: 2026, quarter: 1 });
  expect(ids.map((id) => s.store.hasObject(id))).toEqual([true, true, false]);
});

test("a quarter cannot be downloaded while its removal is not finished", async () => {
  const s = await start();
  startRemoval(s.store, { year: 2026, quarter: 1 });
  const res = await fetch(`${s.url}/v1/downloads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quarters: ["2026-1"] }),
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: "conflict", details: { quarter: "2026-1" } } });
  expect(count(s.store, "SELECT count(*) n FROM quarter_downloads")).toBe(0);
});

test("Zova's lookup of a chunk's other users has an index", () => {
  const store = openStore(dir);
  migrateStore(store);
  const plan = store.query("EXPLAIN QUERY PLAN SELECT 1 FROM _zova_object_chunks WHERE chunk_hash = x'00'");
  expect(String(plan[0]?.detail)).toContain("vigil_object_chunks_hash");
  store.close();
});
