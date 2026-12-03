/**
 * Quarter storage & removal (#191, #252), LLM connection test (#253), and DB rebuild endpoint (#173, #162).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmTestResult, QuarterRemoved, RebuildResult, StorageSummary } from "@vigil/api-types";
import { createApp } from "../src/api/app.ts";
import { settingsRoutes } from "../src/api/settings.ts";
import { storageRoutes } from "../src/api/storage.ts";
import { close, connect, type Database, rows } from "../src/db.ts";
import { quarterDiskUsage, removeQuarter } from "../src/quarter-storage.ts";
import { migrateStore } from "../src/store-schema.ts";
import { memoryStore, type Store } from "../src/zova.ts";

let store: Store;
let db: Database;
let dir: string;
let settingsPath: string;

beforeEach(async () => {
  store = memoryStore();
  migrateStore(store);
  db = await connect(":memory:");
  dir = mkdtempSync(join(tmpdir(), "vigil-storage-test-"));
  settingsPath = join(dir, "vigil.settings.json");
});

afterEach(() => {
  close(db);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seedQuarter(year: number, quarter: number, disclosureId: number, content: string) {
  const bytes = new TextEncoder().encode(content);
  const objectId = store.putObject(bytes);
  store.run(
    `INSERT INTO raw_files (
      object_id, disclosure_id, company_code, raw_ticker_group, year, quarter,
      file_name, size_bytes, downloaded_at, source_url, stored_at
    ) VALUES (?1, ?2, 'KATMR', 'KATMR', ?3, ?4, ?5, ?6, '2026-11-01T00:00:00Z', 'https://kap', '2026-11-01T00:00:00Z')`,
    [objectId, disclosureId, year, quarter, `KATMR_${disclosureId}_${year}_${quarter}.xls`, bytes.length],
  );
  store.run(
    `INSERT INTO quarter_downloads (year, quarter, status, requested_at, files_stored)
     VALUES (?1, ?2, 'done', '2026-11-01T00:00:00Z', 1)`,
    [year, quarter],
  );

  await db.con.run(`INSERT OR IGNORE INTO companies (company_code) VALUES ('KATMR')`);
  await db.con.run(
    `INSERT INTO reports (
      disclosure_id, company_code, raw_ticker_group, year, quarter,
      consolidation_type, template_family, scale_unit, scale_multiplier,
      has_tms29_monetary_item, filepath, fact_count, loaded_at
    ) VALUES (${disclosureId}, 'KATMR', 'KATMR', ${year}, ${quarter}, 'C', 'general', 'TL', 1, false, 'f.xls', 1, now())`,
  );
  await db.con.run(
    `INSERT INTO facts (
      disclosure_id, row_id, column_class, role_code, statement_type, label_tr,
      footnote_ref, period_type, period_label, period_start, period_end,
      is_comparative, raw_value, scale_unit, scale_multiplier, normalized_value_tl
    ) VALUES (
      ${disclosureId}, 'r1', 'c1', 'general_role_310003', 'income_statement', 'Hasılat',
      NULL, 'cumulative', 'Cari', DATE '${year}-01-01', DATE '${year}-06-30',
      false, 1000, 'TL', 1, 1000
    )`,
  );
  await db.con.run(
    `INSERT INTO check_results (
      disclosure_id, position, check_group, name, severity, status,
      left_value, right_value, left_source, right_source, tolerance, reason, known_error
    ) VALUES (${disclosureId}, 0, 'balance_sheet', 'chk', 'blocking', 'pass', 1, 1, 'a', 'b', 0, NULL, NULL)`,
  );
  await db.con.run(
    `INSERT INTO findings (
      id, rule, company_code, disclosure_id, year, quarter, title,
      size_value, size_unit, rank_score, summary, formula, config_version, created_at
    ) VALUES (
      '${year}-${quarter}-KATMR-gross_margin_change', 'gross_margin_change', 'KATMR', ${disclosureId},
      ${year}, ${quarter}, 'Başlık', '-1000', 'bps', 1000, '{}', 'a-b', '2026-11-01', now()
    )`,
  );
  return { objectId, size: bytes.length };
}

describe("quarter storage and removal (#191, #252)", () => {
  test("reports disk usage per quarter and deletes all Zova files and DuckDB rows on removal", async () => {
    const q1 = await seedQuarter(2026, 1, 1001, "quarter-one-raw-payload-bytes");
    const q2 = await seedQuarter(2026, 2, 1002, "quarter-two-different-payload-bytes-longer");

    const usageBefore = await quarterDiskUsage(store, db, { freeBytes: () => 10_000_000_000 });
    expect(usageBefore.quarters).toHaveLength(2);
    expect(usageBefore.quarters.find((q) => q.quarter === "2026-1")?.size_bytes).toBe(q1.size);
    expect(usageBefore.quarters.find((q) => q.quarter === "2026-2")?.size_bytes).toBe(q2.size);
    expect(usageBefore.total_bytes).toBe(q1.size + q2.size);

    writeFileSync(settingsPath, JSON.stringify({ data_dir: dir, quarters: ["2026-1", "2026-2"], llm: null }));

    const removed = await removeQuarter(store, db, { year: 2026, quarter: 1 }, { settingsPath });
    expect(removed).toEqual({
      quarter: "2026-1",
      removed_files: 1,
      removed_reports: 1,
      freed_bytes: q1.size,
    });

    // Zova: 2026-1 object and metadata are completely gone; 2026-2 stays intact.
    expect(store.hasObject(q1.objectId)).toBe(false);
    expect(store.hasObject(q2.objectId)).toBe(true);
    expect(store.query("SELECT * FROM raw_files WHERE year = 2026 AND quarter = 1")).toEqual([]);
    expect(store.query("SELECT * FROM quarter_downloads WHERE year = 2026 AND quarter = 1")).toEqual([]);

    // DuckDB: 2026-1 rows are gone across reports, facts, check_results, findings; 2026-2 remains.
    expect(await rows(db, "SELECT disclosure_id FROM reports ORDER BY disclosure_id")).toEqual([
      { disclosure_id: 1002n },
    ]);
    expect(await rows(db, "SELECT disclosure_id FROM facts")).toEqual([{ disclosure_id: 1002n }]);
    expect(await rows(db, "SELECT disclosure_id FROM check_results")).toEqual([{ disclosure_id: 1002n }]);
    expect(await rows(db, "SELECT disclosure_id FROM findings")).toEqual([{ disclosure_id: 1002n }]);
  });

  test("exposes GET /v1/storage, DELETE /v1/quarters/:quarter, and POST /v1/rebuild", async () => {
    await seedQuarter(2026, 2, 2001, "payload-for-http-test");
    const app = createApp({
      routes: [
        storageRoutes({
          store,
          db,
          settingsPath,
          freeBytes: () => 8_000_000_000,
          rebuild: async () => ({ disclosures: 1, loaded: 1, failed: 0, findings: 0 }),
        }),
      ],
    });

    const storageRes = await app.request("/v1/storage");
    expect(storageRes.status).toBe(200);
    const storage = (await storageRes.json()) as StorageSummary;
    expect(storage.free_bytes).toBe(8_000_000_000);
    expect(storage.quarters.map((q) => q.quarter)).toEqual(["2026-2"]);

    const rebuildRes = await app.request("/v1/rebuild", { method: "POST" });
    expect(rebuildRes.status).toBe(200);
    expect((await rebuildRes.json()) as RebuildResult).toEqual({
      disclosures: 1,
      loaded: 1,
      failed: 0,
      findings: 0,
    });

    const delRes = await app.request("/v1/quarters/2026-2", { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const removed = (await delRes.json()) as QuarterRemoved;
    expect(removed.quarter).toBe("2026-2");
    expect(removed.removed_files).toBe(1);
    expect(removed.removed_reports).toBe(1);

    const badDel = await app.request("/v1/quarters/2026-5", { method: "DELETE" });
    expect(badDel.status).toBe(400);
  });
});

describe("POST /v1/settings/llm/test (#253)", () => {
  test("tests each provider using saved or submitted credentials without ever leaking the API key", async () => {
    const secret = "sk-secret-do-not-leak-999";
    writeFileSync(
      settingsPath,
      JSON.stringify({
        data_dir: dir,
        quarters: [],
        llm: { provider: "anthropic", model: "claude-sonnet-4-5", base_url: null, api_key: secret },
      }),
    );

    const seenUrls: string[] = [];
    const app = createApp({
      routes: [
        settingsRoutes(settingsPath, {
          llmFetch: async (url) => {
            seenUrls.push(url);
            return new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        }),
      ],
    });

    const res = await app.request("/v1/settings/llm/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "anthropic", model: "claude-sonnet-4-5" }),
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain(secret);
    const body = JSON.parse(rawText) as LlmTestResult;
    expect(body.ok).toBe(true);
    expect(body.provider).toBe("anthropic");
    expect(seenUrls[0]).toContain("api.anthropic.com");
  });

  test("returns ok: false with a clear message when the provider fails", async () => {
    const app = createApp({
      routes: [
        settingsRoutes(settingsPath, {
          llmFetch: async () => new Response("Unauthorized", { status: 401 }),
        }),
      ],
    });

    const res = await app.request("/v1/settings/llm/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", model: "qwen3:8b", base_url: "http://127.0.0.1:11434" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as LlmTestResult;
    expect(body.ok).toBe(false);
    expect(body.message).toContain("401");
  });
});
