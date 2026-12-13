import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { detectGrossMarginDeviation, parseCpiCsv, type SignalObject } from "@vigil/core";
import { CONFIG, katmrFromGolden, MANUFACTURING } from "../../../packages/core/test/helpers.ts";
import { close, connect, connectReadOnly, loadFiling, rows } from "../src/db.ts";
import { exportUserData, isDuckDbLockError } from "../src/export.ts";
import { writeFindings } from "../src/findings-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";

const CLI = join(import.meta.dir, "..", "src", "cli", "export.ts");
const CPI = parseCpiCsv(
  [
    "month,index,base,source,series_code,retrieved_at",
    "2025-12,100,2025=100,test,TEST,2026-11-14T00:00:00Z",
    "2026-06,110,2025=100,test,TEST,2026-11-14T00:00:00Z",
  ].join("\n"),
);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "vigil-export-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedDatabase(dbPath: string) {
  const db = await connect(dbPath);
  try {
    const katmr = katmrFromGolden();
    await loadFiling(db, katmr);
    await refreshMetrics(db, katmr.disclosure_id, { cpi: CPI });
    const s1 = detectGrossMarginDeviation(katmr, CONFIG, MANUFACTURING) as SignalObject;
    await writeFindings(db, [katmr.disclosure_id], [s1], { configVersion: CONFIG.version });

    const [factCount] = await rows(db, "SELECT count(*) AS n FROM facts");
    const [metricCount] = await rows(db, "SELECT count(*) AS n FROM metrics");
    const [findingCount] = await rows(db, "SELECT count(*) AS n FROM findings");
    return {
      facts: Number(factCount?.n ?? 0),
      metrics: Number(metricCount?.n ?? 0),
      findings: Number(findingCount?.n ?? 0),
    };
  } finally {
    close(db);
  }
}

describe("exportUserData (#192)", () => {
  test("exports facts, metrics and findings as CSV and a readable DuckDB copy without modifying source", () =>
    withTempDir(async (dir) => {
      const dbPath = join(dir, "vigil.duckdb");
      const outDir = join(dir, "export");
      const expected = await seedDatabase(dbPath);
      expect(expected.facts).toBeGreaterThan(0);
      expect(expected.metrics).toBeGreaterThan(0);
      expect(expected.findings).toBe(1);

      const sourceHashBefore = sha256(readFileSync(dbPath));
      const summary = await exportUserData(dbPath, outDir);
      const sourceHashAfter = sha256(readFileSync(dbPath));
      expect(sourceHashAfter).toBe(sourceHashBefore);

      expect(summary.counts).toEqual(expected);
      expect(existsSync(summary.files.factsCsv)).toBe(true);
      expect(existsSync(summary.files.metricsCsv)).toBe(true);
      expect(existsSync(summary.files.findingsCsv)).toBe(true);
      expect(existsSync(summary.files.duckdb)).toBe(true);

      // CSVs start with a UTF-8 BOM (for Excel Turkish characters) and parse cleanly in DuckDB.
      for (const csvPath of [summary.files.factsCsv, summary.files.metricsCsv, summary.files.findingsCsv]) {
        const raw = readFileSync(csvPath);
        expect(Array.from(raw.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      }
      const factsText = readFileSync(summary.files.factsCsv, "utf8");
      expect(factsText.startsWith("\uFEFF")).toBe(true);
      expect(factsText).toMatch(/[İışŞğĞüÜöÖçÇ]/);

      const checkInstance = await DuckDBInstance.create(":memory:");
      const checkCon = await checkInstance.connect();
      try {
        for (const [csvPath, count, requiredCol] of [
          [summary.files.factsCsv, expected.facts, "normalized_value_tl"],
          [summary.files.metricsCsv, expected.metrics, "metric_code"],
          [summary.files.findingsCsv, expected.findings, "size_value"],
        ] as const) {
          const escaped = csvPath.replace(/'/g, "''");
          const reader = await checkCon.runAndReadAll(`SELECT * FROM read_csv_auto('${escaped}', header = true)`);
          const parsed = reader.getRowObjectsJS();
          expect(parsed).toHaveLength(count);
          expect(Object.keys(parsed[0] ?? {})).toContain(requiredCol);
        }
      } finally {
        checkCon.closeSync();
        checkInstance.closeSync();
      }

      // The exported DuckDB copy opens in DuckDB with the exact same rows.
      const copyDb = await connectReadOnly(summary.files.duckdb);
      try {
        const [f] = await rows(copyDb, "SELECT count(*) AS n FROM facts");
        const [m] = await rows(copyDb, "SELECT count(*) AS n FROM metrics");
        const [fi] = await rows(copyDb, "SELECT id, size_value, size_unit FROM findings");
        expect(Number(f?.n)).toBe(expected.facts);
        expect(Number(m?.n)).toBe(expected.metrics);
        expect(fi).toEqual({
          id: "2026-2-KATMR-gross_margin_change",
          size_value: "-2596",
          size_unit: "bps",
        });
      } finally {
        close(copyDb);
      }
    }));

  test("refuses to overwrite an existing output directory unless overwrite is true", () =>
    withTempDir(async (dir) => {
      const dbPath = join(dir, "vigil.duckdb");
      const outDir = join(dir, "existing");
      await seedDatabase(dbPath);
      mkdirSync(outDir);
      writeFileSync(join(outDir, "keep.txt"), "safe");

      await expect(exportUserData(dbPath, outDir)).rejects.toThrow(/already exists/);
      expect(readFileSync(join(outDir, "keep.txt"), "utf8")).toBe("safe");

      const summary = await exportUserData(dbPath, outDir, { overwrite: true });
      expect(existsSync(summary.files.duckdb)).toBe(true);
      expect(existsSync(summary.files.factsCsv)).toBe(true);
    }));

  test(
    "CLI exports data and prints summary",
    () =>
      withTempDir(async (dir) => {
        const dbPath = join(dir, "vigil.duckdb");
        const outDir = join(dir, "cli-export");
        await seedDatabase(dbPath);

        const proc = Bun.spawn([process.execPath, CLI, "--db", dbPath, "--out", outDir], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);

        if (exitCode !== 0) throw new Error(`CLI failed (${exitCode}): ${stderr}`);
        expect(exitCode).toBe(0);
        expect(stdout).toContain("facts.csv");
        expect(stdout).toContain("metrics.csv");
        expect(stdout).toContain("findings.csv");
        expect(stdout).toContain("vigil.duckdb");
        expect(existsSync(join(outDir, "vigil.duckdb"))).toBe(true);
      }),
    30_000,
  );

  test("detects DuckDB lock errors across Linux and Windows messages", () => {
    expect(isDuckDbLockError(new Error('IO Error: Could not set lock on file "/data/vigil.duckdb"'))).toBe(true);
    expect(isDuckDbLockError(new Error("IO Error: Conflicting lock is held in bun (PID 123)"))).toBe(true);
    expect(isDuckDbLockError(new Error("IO Error: File is already open in bun.exe (PID 123)"))).toBe(true);
    expect(isDuckDbLockError(new Error("Database not found"))).toBe(false);
  });

  // DuckDB on Windows can allow a second process to open a database read-only while another holds it
  // read-write, so the cross-process lock assertion only holds reliably on Unix (Linux CI / Docker).
  test.skipIf(process.platform === "win32")(
    "tells the user to stop Vigil first when another process holds a read-write DuckDB lock",
    () =>
      withTempDir(async (dir) => {
        const dbPath = join(dir, "vigil.duckdb");
        const outDir = join(dir, "locked-export");
        const holderScript = join(dir, "hold-lock.ts");
        await seedDatabase(dbPath);

        writeFileSync(
          holderScript,
          [
            'import { DuckDBInstance } from "@duckdb/node-api";',
            "const inst = await DuckDBInstance.create(process.env.LOCK_DB as string);",
            "const con = await inst.connect();",
            'process.stdout.write("LOCKED\\n");',
            "for await (const _ of Bun.stdin.stream()) {}",
            "con.closeSync();",
            "inst.closeSync();",
            "",
          ].join("\n"),
        );

        // Hold an open read-write DuckDB connection in a child process (simulating a running Vigil server).
        const holder = Bun.spawn([process.execPath, holderScript], {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, LOCK_DB: dbPath },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        try {
          const reader = holder.stdout.getReader();
          const chunk = await reader.read();
          reader.releaseLock();
          const text = new TextDecoder().decode(chunk.value);
          if (!text.includes("LOCKED")) {
            const errText = await new Response(holder.stderr).text();
            throw new Error(`Lock holder failed: ${errText}`);
          }

          await expect(exportUserData(dbPath, outDir)).rejects.toThrow(/Stop Vigil first/i);
          expect(existsSync(outDir)).toBe(false);
        } finally {
          holder.stdin.end();
          holder.kill();
          await holder.exited;
        }
      }),
    30_000,
  );
});
