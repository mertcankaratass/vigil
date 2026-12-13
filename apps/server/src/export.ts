/**
 * Export user data from Vigil's DuckDB database (#192):
 * - `facts.csv`, `metrics.csv`, `findings.csv` (RFC 4180 CSV with headers, spreadsheet-ready)
 * - `vigil.duckdb` (a self-contained DuckDB copy built via `COPY FROM DATABASE`)
 *
 * The source database is opened read-only and never modified. Output is staged in a sibling
 * temporary directory and moved into place only once every file is written.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { close, connectReadOnly, rows } from "./db.ts";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const LOCK_ERROR_RE =
  /Could not set lock on file|Conflicting lock is held|File is already open in|being used by another process/i;

/** Detect DuckDB file-lock errors raised when another process (e.g. a running Vigil server) holds the DB. */
export function isDuckDbLockError(err: unknown): boolean {
  return err instanceof Error && LOCK_ERROR_RE.test(err.message);
}

function wrapLockError(err: unknown, sourcePath: string): Error {
  if (isDuckDbLockError(err)) {
    return new Error(`Database is locked by another process (${sourcePath}). Stop Vigil first, then run export again.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function prependUtf8Bom(filePath: string): void {
  const bytes = readFileSync(filePath);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return;
  writeFileSync(filePath, Buffer.concat([UTF8_BOM, bytes]));
}

export interface ExportOptions {
  /** Replace an existing output directory. Default false (refuses to overwrite). */
  overwrite?: boolean;
}

export interface ExportSummary {
  outDir: string;
  files: {
    factsCsv: string;
    metricsCsv: string;
    findingsCsv: string;
    duckdb: string;
  };
  counts: {
    facts: number;
    metrics: number;
    findings: number;
  };
}

const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;
const sqlIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

export async function exportUserData(
  dbPath: string,
  outDir: string,
  options: ExportOptions = {},
): Promise<ExportSummary> {
  const sourcePath = resolve(dbPath);
  const targetDir = resolve(outDir);

  if (!existsSync(sourcePath)) {
    throw new Error(`Database not found: ${sourcePath}`);
  }
  if (existsSync(targetDir) && !options.overwrite) {
    throw new Error(`Output directory already exists: ${targetDir} (pass --overwrite to replace it)`);
  }

  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = mkdtempSync(join(parentDir, ".vigil-export-"));

  const stagedFacts = join(stagingDir, "facts.csv");
  const stagedMetrics = join(stagingDir, "metrics.csv");
  const stagedFindings = join(stagingDir, "findings.csv");
  const stagedDuckdb = join(stagingDir, "vigil.duckdb");

  let db: Awaited<ReturnType<typeof connectReadOnly>>;
  try {
    db = await connectReadOnly(sourcePath);
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw wrapLockError(err, sourcePath);
  }
  let counts: ExportSummary["counts"];
  try {
    const [factCount] = await rows(db, "SELECT count(*) AS n FROM facts");
    const [metricCount] = await rows(db, "SELECT count(*) AS n FROM metrics");
    const [findingCount] = await rows(db, "SELECT count(*) AS n FROM findings");
    counts = {
      facts: Number(factCount?.n ?? 0),
      metrics: Number(metricCount?.n ?? 0),
      findings: Number(findingCount?.n ?? 0),
    };

    await db.con.run(
      `COPY (SELECT * FROM facts ORDER BY disclosure_id, role_code, row_id, column_class)
       TO ${sqlString(stagedFacts)} (HEADER, DELIMITER ',')`,
    );
    await db.con.run(
      `COPY (SELECT * FROM metrics ORDER BY disclosure_id, metric_code, period_type, period_end)
       TO ${sqlString(stagedMetrics)} (HEADER, DELIMITER ',')`,
    );
    await db.con.run(
      `COPY (SELECT * FROM findings ORDER BY rule, disclosure_id, config_version)
       TO ${sqlString(stagedFindings)} (HEADER, DELIMITER ',')`,
    );
    for (const csvPath of [stagedFacts, stagedMetrics, stagedFindings]) {
      prependUtf8Bom(csvPath);
    }
  } catch (err) {
    close(db);
    rmSync(stagingDir, { recursive: true, force: true });
    throw wrapLockError(err, sourcePath);
  }
  close(db);

  // Build a self-contained DuckDB copy from a writable destination attaching the source read-only.
  const copyInstance = await DuckDBInstance.create(stagedDuckdb);
  const copyCon = await copyInstance.connect();
  try {
    const destCatalogRow = (await copyCon.runAndReadAll("SELECT current_database() AS name")).getRowObjectsJS()[0];
    const destCatalog = String(destCatalogRow?.name ?? "vigil");
    await copyCon.run(`ATTACH ${sqlString(sourcePath)} AS vigil_source (READ_ONLY)`);
    try {
      await copyCon.run(`COPY FROM DATABASE vigil_source TO ${sqlIdent(destCatalog)}`);
    } finally {
      await copyCon.run("DETACH vigil_source");
    }
    await copyCon.run("CHECKPOINT");
  } catch (err) {
    copyCon.closeSync();
    copyInstance.closeSync();
    rmSync(stagingDir, { recursive: true, force: true });
    throw wrapLockError(err, sourcePath);
  }
  copyCon.closeSync();
  copyInstance.closeSync();

  try {
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    renameSync(stagingDir, targetDir);
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  return {
    outDir: targetDir,
    files: {
      factsCsv: join(targetDir, "facts.csv"),
      metricsCsv: join(targetDir, "metrics.csv"),
      findingsCsv: join(targetDir, "findings.csv"),
      duckdb: join(targetDir, "vigil.duckdb"),
    },
    counts,
  };
}
