/**
 * Export facts, metrics, findings (CSV) and a DuckDB copy for use in external tools (#192).
 *
 *   bun run export
 *   bun run export --db data/vigil.duckdb --out exports/vigil
 *   bun run export --db data/vigil.duckdb --out exports/vigil --overwrite
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { exportUserData } from "../export.ts";

const usage = "Usage: bun run export [--db data/vigil.duckdb] [--out exports/vigil] [--overwrite]";

let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      db: { type: "string", default: join("data", "vigil.duckdb") },
      out: { type: "string", default: join("exports", "vigil") },
      overwrite: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
} catch (err) {
  console.error((err as Error).message);
  console.error(usage);
  process.exit(2);
}

if (parsed.values.help) {
  console.log(usage);
  process.exit(0);
}

const dbPath = String(parsed.values.db);
const outDir = String(parsed.values.out);
const overwrite = Boolean(parsed.values.overwrite);

try {
  const summary = await exportUserData(dbPath, outDir, { overwrite });
  console.log(`Exported user data to ${summary.outDir}`);
  console.log(`  facts.csv:    ${summary.counts.facts} rows`);
  console.log(`  metrics.csv:  ${summary.counts.metrics} rows`);
  console.log(`  findings.csv: ${summary.counts.findings} rows`);
  console.log(`  vigil.duckdb: DuckDB copy`);
  console.log("Note: Exported KAP data remains subject to KAP's terms of use.");
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
