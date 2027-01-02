/**
 * API read-route query benchmark (#190): starts the server on an ephemeral localhost port against the loaded data
 * folder, measures every read route (including `/v1/companies/{code}/facts/{row}/versions`), prints median and
 * maximum timings, and exits 1 when any route's median exceeds the threshold (default 200 ms).
 *
 *   bun run benchmark [data_dir=$VIGIL_DATA_DIR or data] [--runs=7] [--threshold=200]
 */
import { get as httpGetRequest } from "node:http";
import type { CompanyDetail, Finding, ListResponse, Meta, Report, Statement, StatementRow } from "@vigil/api-types";
import { startServer } from "../server.ts";
import { DEFAULT_DATA_DIR } from "../settings.ts";

export interface BenchmarkTarget {
  label: string;
  path: string;
}

export interface BenchmarkResult {
  label: string;
  path: string;
  status: number;
  medianMs: number;
  maxMs: number;
  ok: boolean;
}

interface CliOptions {
  dataDir: string;
  runs: number;
  thresholdMs: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let dataDir = DEFAULT_DATA_DIR;
  let hasDataDir = false;
  let runs = 7;
  let thresholdMs = 200;

  for (const arg of argv) {
    if (arg.startsWith("--runs=")) {
      const value = Number(arg.slice("--runs=".length));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`--runs must be a positive integer, got ${arg.slice("--runs=".length)}`);
      }
      runs = value;
    } else if (arg.startsWith("--threshold=")) {
      const value = Number(arg.slice("--threshold=".length));
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`--threshold must be a positive number (ms), got ${arg.slice("--threshold=".length)}`);
      }
      thresholdMs = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!hasDataDir) {
      dataDir = arg;
      hasDataDir = true;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { dataDir, runs, thresholdMs };
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Localhost-only HTTP GET via `node:http` (keeps `fetch` reserved for `kap.ts` and `llm.ts`). */
function localGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpGetRequest(url, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
  });
}

async function fetchJson<T>(baseUrl: string, path: string): Promise<T | null> {
  const res = await localGet(`${baseUrl}${path}`);
  if (res.status < 200 || res.status >= 300) return null;
  return JSON.parse(res.body) as T;
}

function pickFactRow(
  statement: Statement | null,
): { row: string; periodEnd: string; periodStart: string | null } | null {
  if (!statement) return null;
  for (const row of statement.rows as readonly StatementRow[]) {
    for (const cell of Object.values(row.values)) {
      if (cell.status === "ok" && cell.source?.row && cell.period?.end) {
        return {
          row: cell.source.row,
          periodEnd: cell.period.end,
          periodStart: cell.period.start,
        };
      }
    }
  }
  return null;
}

async function discoverTargets(baseUrl: string): Promise<{ targets: BenchmarkTarget[]; quarters: number }> {
  const targets: BenchmarkTarget[] = [
    { label: "GET /v1/health", path: "/v1/health" },
    { label: "GET /v1/ready", path: "/v1/ready" },
    { label: "GET /v1/meta", path: "/v1/meta" },
    { label: "GET /v1/openapi.json", path: "/v1/openapi.json" },
    { label: "GET /v1/settings", path: "/v1/settings" },
    { label: "GET /v1/storage", path: "/v1/storage" },
    { label: "GET /v1/downloads", path: "/v1/downloads" },
    { label: "GET /v1/quality", path: "/v1/quality" },
    { label: "GET /v1/companies", path: "/v1/companies" },
    { label: "GET /v1/findings", path: "/v1/findings" },
  ];

  const meta = await fetchJson<Meta>(baseUrl, "/v1/meta");
  const quarters = meta?.quarters.length ?? 0;
  const latestQuarter = meta?.quarters
    .map((q) => q.quarter)
    .sort()
    .at(-1);

  if (latestQuarter) {
    targets.push({
      label: "GET /v1/quality?quarter=...",
      path: `/v1/quality?quarter=${encodeURIComponent(latestQuarter)}`,
    });
    targets.push({
      label: "GET /v1/findings?quarter=...",
      path: `/v1/findings?quarter=${encodeURIComponent(latestQuarter)}`,
    });
  }

  const findings = await fetchJson<ListResponse<Finding>>(baseUrl, "/v1/findings?limit=1");
  const sampleFinding = findings?.items[0];
  if (sampleFinding) {
    targets.push({ label: "GET /v1/findings/{id}", path: `/v1/findings/${encodeURIComponent(sampleFinding.id)}` });
  }

  const companies = await fetchJson<ListResponse<{ code: string }>>(baseUrl, "/v1/companies?limit=1");
  const sampleCode = sampleFinding?.company_code ?? companies?.items[0]?.code;

  if (sampleCode) {
    const encodedCode = encodeURIComponent(sampleCode);
    targets.push({ label: "GET /v1/companies?q=...", path: `/v1/companies?q=${encodedCode}` });
    targets.push({ label: "GET /v1/companies/{code}", path: `/v1/companies/${encodedCode}` });
    targets.push({ label: "GET /v1/companies/{code}/metrics", path: `/v1/companies/${encodedCode}/metrics` });

    const company = await fetchJson<CompanyDetail>(baseUrl, `/v1/companies/${encodedCode}`);
    const latestReport = company?.reports[0];

    if (latestReport) {
      const docId = encodeURIComponent(latestReport.document_id);
      targets.push({ label: "GET /v1/reports/{id}", path: `/v1/reports/${docId}` });
      targets.push({
        label: "GET /v1/reports/{id}/statements/balance_sheet",
        path: `/v1/reports/${docId}/statements/balance_sheet`,
      });
      targets.push({
        label: "GET /v1/reports/{id}/statements/income_statement",
        path: `/v1/reports/${docId}/statements/income_statement`,
      });
      targets.push({
        label: "GET /v1/reports/{id}/statements/cash_flow",
        path: `/v1/reports/${docId}/statements/cash_flow`,
      });

      const report = await fetchJson<Report>(baseUrl, `/v1/reports/${docId}`);
      const income = await fetchJson<Statement>(baseUrl, `/v1/reports/${docId}/statements/income_statement`);
      const balance = income
        ? null
        : await fetchJson<Statement>(baseUrl, `/v1/reports/${docId}/statements/balance_sheet`);
      const fact = pickFactRow(income ?? balance);

      if (fact) {
        const params = new URLSearchParams({ period_end: fact.periodEnd });
        if (fact.periodStart) params.set("period_start", fact.periodStart);
        if (report?.consolidation) params.set("consolidation", report.consolidation);
        targets.push({
          label: "GET /v1/companies/{code}/facts/{row}/versions",
          path: `/v1/companies/${encodedCode}/facts/${encodeURIComponent(fact.row)}/versions?${params.toString()}`,
        });
      }
    }
  }

  return { targets, quarters };
}

async function measureTarget(
  baseUrl: string,
  target: BenchmarkTarget,
  runs: number,
  thresholdMs: number,
): Promise<BenchmarkResult> {
  const url = `${baseUrl}${target.path}`;

  // Warm-up run so first-call DuckDB / JS compilation cost is separated from steady-state latency.
  const warmup = await localGet(url);
  if (warmup.status < 200 || warmup.status >= 300) {
    return {
      label: target.label,
      path: target.path,
      status: warmup.status,
      medianMs: 0,
      maxMs: 0,
      ok: false,
    };
  }

  const timings: number[] = [];
  let lastStatus = warmup.status;
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    const res = await localGet(url);
    const elapsed = performance.now() - start;
    lastStatus = res.status;
    if (res.status < 200 || res.status >= 300) {
      return {
        label: target.label,
        path: target.path,
        status: res.status,
        medianMs: computeMedian(timings),
        maxMs: Math.max(...timings, elapsed),
        ok: false,
      };
    }
    timings.push(elapsed);
  }

  const medianMs = computeMedian(timings);
  const maxMs = Math.max(...timings);
  return {
    label: target.label,
    path: target.path,
    status: lastStatus,
    medianMs,
    maxMs,
    ok: medianMs <= thresholdMs,
  };
}

function printTable(results: readonly BenchmarkResult[], thresholdMs: number): void {
  const routeWidth = Math.max("Route".length, ...results.map((r) => r.label.length));
  const header = `${"Route".padEnd(routeWidth)}  ${"Median".padStart(9)}  ${"Max".padStart(9)}  Status`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const r of results) {
    const median = `${r.medianMs.toFixed(1)} ms`.padStart(9);
    const max = `${r.maxMs.toFixed(1)} ms`.padStart(9);
    const status = r.status >= 400 ? `HTTP ${r.status}` : r.ok ? "PASS" : `FAIL (>${thresholdMs} ms)`;
    console.log(`${r.label.padEnd(routeWidth)}  ${median}  ${max}  ${status}`);
  }
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    console.error("Usage: bun run benchmark [data_dir=$VIGIL_DATA_DIR or data] [--runs=7] [--threshold=200]");
    process.exit(2);
  }

  const server = await startServer({ dataDir: options.dataDir, port: 0, collect: false });
  try {
    const { targets, quarters } = await discoverTargets(server.url);
    console.log(
      `Benchmarking ${targets.length} read routes (${options.runs} runs each, threshold ${options.thresholdMs} ms, ${quarters} loaded quarter(s))`,
    );
    if (quarters < 3) {
      console.log(
        "Note: fewer than 3 quarters are loaded; load at least 3 quarters to test against the 3-quarter target.",
      );
    }
    console.log("");

    const results: BenchmarkResult[] = [];
    for (const target of targets) {
      results.push(await measureTarget(server.url, target, options.runs, options.thresholdMs));
    }

    printTable(results, options.thresholdMs);

    const failed = results.filter((r) => !r.ok);
    if (failed.length > 0) {
      console.error(`\n${failed.length} route(s) failed the ${options.thresholdMs} ms benchmark threshold.`);
      process.exit(1);
    }
  } finally {
    await server.stop();
  }
}

if (import.meta.main) {
  await main();
}
