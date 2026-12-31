/**
 * The server process (#168, decision 0010): the collector, the processor and the API in one Bun process, which owns
 * the Zova archive and the DuckDB connection (DuckDB allows one writing process per file).
 *
 * Start-up, in order: read the settings file (#195), open Zova and run its migrations, connect DuckDB (it migrates
 * itself), then start the processor, the collector (poller with downloads, #50; reconciler, #205) and the API. `/v1/ready`
 * answers 200 only between a finished start-up and the start of shutdown. Once ready, the findings computed under other
 * thresholds or company types than this release's are computed again, one company per write job (#403), then the metrics
 * stored under other definitions, one report per write job (#518).
 *
 * The processor runs the pending `report_stored` events through the write queue (#197): at start, after each
 * collector run that stored files, and every `PROCESS_EVERY_MS` for events stored by other means (`bun run import`).
 * Before a batch with companies that have no metadata yet, their titles and sectors are read from KAP (#532), so their
 * findings are computed once, with the sector. The batch waits for that at most `COMPANIES_WAIT_MS`; without internet
 * it goes on, and the refresh after the run tries again.
 *
 * Shutdown (#198): stop answering ready, stop the collector (it finishes the poll or download in progress), close the
 * write queue (the jobs already added finish, no new ones are taken), stop the API, then close DuckDB and Zova. A
 * time limit ends the wait; the caller then exits anyway. Every DuckDB write runs in its own transaction, so a write
 * cut off by the limit leaves the database as it was before it.
 */
import { join } from "node:path";
import type { CompanyTypeEntry } from "@vigil/core";
import { createApp, DEFAULT_PORT, type Routes, type RunningServer, serve } from "./api/app.ts";
import { companyRoutes } from "./api/companies.ts";
import { Downloads, downloadRoutes } from "./api/downloads.ts";
import { factVersionRoutes } from "./api/fact-versions.ts";
import { findingRoutes } from "./api/findings.ts";
import { metaRoutes } from "./api/meta.ts";
import { metricRoutes } from "./api/metrics.ts";
import { qualityRoutes } from "./api/quality.ts";
import { reportRoutes } from "./api/reports.ts";
import { settingsRoutes } from "./api/settings.ts";
import { statementRoutes } from "./api/statements.ts";
import { storageRoutes } from "./api/storage.ts";
import {
  type AddedCompanies,
  addWaitingCompanies,
  type CompanyRefresh,
  refreshCompanyMetadata,
} from "./company-refresh.ts";
import { loadConfig } from "./config.ts";
import type { LinkResult } from "./corrections.ts";
import { close, connect, type Database, readerOf } from "./db.ts";
import type { Disclosure } from "./disclosures.ts";
import { deleteDownloads } from "./downloader.ts";
import type { KapClient } from "./kap.ts";
import { METRIC_DEFINITIONS_VERSION, reportsWithStaleMetrics } from "./metrics-store.ts";
import { type PollResult, startPolling } from "./poller.ts";
import { loadInto, type ProcessSummary, processPending } from "./processor.ts";
import { deleteFinishedDownloads, quarterDownloads } from "./quarter-downloads.ts";
import { finishRemoval, unfinishedRemovals } from "./quarter-storage.ts";
import { QueueClosedError, WriteQueue } from "./queue.ts";
import { type Reconciliation, startReconciling } from "./reconcile.ts";
import type { PendingDownloads } from "./report-downloads.ts";
import { companiesWithStaleFindings, recomputeCompanyFindings } from "./report-findings.ts";
import { computeAndStore } from "./report-metrics.ts";
import { defaultSettingsPath, readSettings, type StoredSettings } from "./settings.ts";
import { migrateStore } from "./store-schema.ts";
import { openStore, type Store, upgradeMessage } from "./zova.ts";

/** How often the processor looks for pending reports besides after collector runs. */
export const PROCESS_EVERY_MS = 60_000;
/** How often the company metadata is refreshed when no new reports were loaded (#399). */
export const COMPANIES_EVERY_MS = 24 * 3_600_000;
/** How long to wait after a failed company metadata refresh before trying again. */
export const COMPANIES_RETRY_MS = 3_600_000;
/** How long the processor waits for the metadata of new companies before it goes on without it (#532). */
export const COMPANIES_WAIT_MS = 60_000;
/** How long shutdown waits for the work in progress before giving up. */
export const SHUTDOWN_TIMEOUT_MS = 30_000;

export type LogLevel = "info" | "warn" | "error";
export type Log = (level: LogLevel, message: string, fields?: Record<string, unknown>) => void;

export interface ServerOptions {
  /** The data folder: Zova archive, DuckDB file, settings file and the bulk zips. */
  dataDir: string;
  /** Defaults to `<dataDir>/vigil.duckdb`. */
  dbPath?: string;
  /** Defaults to `<dataDir>/vigil.settings.json`. */
  settingsPath?: string;
  /** Defaults to 8787; 0 picks a free port. */
  port?: number;
  /** Defaults to 127.0.0.1; `bun run start` passes `listenHost()` (`VIGIL_HOST=0.0.0.0` in the Docker image). */
  host?: string;
  /** Run the collector (KAP polling, downloads, reconciliation). On by default; tests turn it off. */
  collect?: boolean;
  /** Shared by the poller, the downloads and the reconciler, so the polite-access spacing (#199) holds across them. */
  kap?: KapClient;
  /**
   * Refreshes the company metadata (#399); `refreshCompanyMetadata` through KAP by default when the collector runs, off
   * otherwise. Replaceable in tests.
   */
  refreshCompanies?: ((db: Database, store: Store, write: WriteQueue["add"]) => Promise<CompanyRefresh>) | null;
  /**
   * Reads the metadata of the companies whose reports wait, before they are processed (#532); null when none waits.
   * `addWaitingCompanies` through KAP by default when the collector runs and `refreshCompanies` is not replaced, off
   * otherwise. Replaceable in tests.
   */
  addCompanies?: ((db: Database, store: Store, write: WriteQueue["add"]) => Promise<AddedCompanies | null>) | null;
  /** The reviewed company types; `data/company-types.json` by default. Replaceable in tests. */
  companyTypes?: ReadonlyMap<string, Pick<CompanyTypeEntry, "type">>;
  /** Current time; replaceable in tests. */
  now?: () => Date;
  /** Extra API routes (#78). */
  routes?: Routes[];
  log?: Log;
  /** Replaceable in tests: schedules `fn` after `ms`, returns a cancel function. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface StopResult {
  /** Everything finished and was closed in time. */
  clean: boolean;
  /** What was still running when the time limit ended the wait. */
  pending: string[];
}

export interface VigilServer {
  url: string;
  port: number;
  settings: StoredSettings;
  store: Store;
  db: Database;
  queue: WriteQueue;
  /** Resolves when the processor has nothing left to do and the start's findings and metrics are computed again (tests). */
  processed(): Promise<void>;
  /** Resolves when no company metadata refresh is running (tests). */
  companiesRefreshed(): Promise<void>;
  /** Run the processor now (or once more after the run in progress). */
  process(): void;
  stop(options?: { timeoutMs?: number }): Promise<StopResult>;
}

const realSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const quiet: Log = () => {};

const describe = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** Start the server process. Throws, with everything it opened closed again, when start-up fails. */
export async function startServer(options: ServerOptions): Promise<VigilServer> {
  const log = options.log ?? quiet;
  const schedule = options.schedule ?? realSchedule;
  const dataDir = options.dataDir;
  const settingsPath = options.settingsPath ?? defaultSettingsPath(dataDir);
  const settings = readSettings(settingsPath);
  let ready = false;

  const store = openStore(dataDir, { onUpgrade: (u) => log("info", upgradeMessage(u)) });
  let db: Database;
  try {
    migrateStore(store);
    db = await connect(options.dbPath ?? join(dataDir, "vigil.duckdb"));
  } catch (e) {
    store.close();
    throw e;
  }

  const queue = new WriteQueue((job, error) =>
    log("error", "write job failed", { job: job.name, error: describe(error) }),
  );

  // The processor: one run at a time; a request during a run asks for one more run after it.
  const handle = loadInto(db, { companyTypes: options.companyTypes });
  let processing: Promise<void> | null = null;
  let again = false;
  let stopping = false;
  const idle: (() => void)[] = [];
  const runProcessor = (): void => {
    if (stopping) return;
    if (processing !== null) {
      again = true;
      return;
    }
    again = false;
    processing = processPending(store, queue, { handle, beforeBatch: newCompaniesFirst })
      .then((s: ProcessSummary) => {
        // Newly loaded reports may be companies without metadata yet, or newer reports of known ones.
        if (s.processed > 0) companiesDue = true;
        if (s.processed + s.failed + s.errors.length > 0) {
          log(s.errors.length > 0 ? "warn" : "info", "processed reports", {
            processed: s.processed,
            failed: s.failed,
            errors: s.errors.length,
            gave_up: s.gave_up.length,
          });
        }
      })
      .catch((e) => log("error", "processor run failed", { error: describe(e) }))
      .finally(() => {
        processing = null;
        refreshCompaniesIfDue();
        if (again && !stopping) runProcessor();
        else for (const r of idle.splice(0)) r();
      });
  };
  // Company metadata (#399): after start-up, after a processor run that loaded reports, and once a day; one run at a
  // time. The KAP reads run outside the write queue; only the update goes through it.
  const now = options.now ?? (() => new Date());
  // Disclosures read before a run, so the refresh after it does not ask KAP for them again (#532). Cleared once
  // no run is in progress: the daily refresh reads them again.
  const known = new Map<number, Disclosure>();
  // Aborted at shutdown, so neither read asks KAP for what can no longer be written.
  const kapReads = new AbortController();
  const asked = new Set<string>();
  const refreshCompanies =
    options.refreshCompanies !== undefined
      ? options.refreshCompanies
      : options.collect === false
        ? null
        : (d: Database, s: Store, write: WriteQueue["add"]) =>
            refreshCompanyMetadata(d, s, {
              kap: options.kap,
              write,
              known,
              signal: kapReads.signal,
              findings: { companyTypes: options.companyTypes },
            });
  const addCompanies =
    options.addCompanies !== undefined
      ? options.addCompanies
      : options.collect === false || options.refreshCompanies !== undefined
        ? null
        : (d: Database, s: Store, write: WriteQueue["add"]) =>
            addWaitingCompanies(d, s, {
              kap: options.kap,
              write,
              known,
              asked,
              turn: () => companiesRun ?? Promise.resolve(),
              signal: kapReads.signal,
              findings: { companyTypes: options.companyTypes },
            });
  let companiesDue = true;
  let companiesNextAt = 0;
  let companiesRun: Promise<void> | null = null;
  const refreshCompaniesIfDue = (): void => {
    // While the processor reads new companies, the refresh waits: it stays due and runs after that.
    if (stopping || refreshCompanies === null || companiesRun !== null || newCompaniesRun !== null) return;
    if (!companiesDue && now().getTime() < companiesNextAt) return;
    if (!companiesDue) known.clear(); // the daily refresh, or one after an error, reads everything again
    companiesDue = false;
    companiesRun = refreshCompanies(db, store, (name, fn) => queue.add(name, fn))
      .then((u) => {
        companiesNextAt = now().getTime() + COMPANIES_EVERY_MS;
        newCompaniesNextAt = 0; // KAP answers
        if (processing === null) known.clear();
        log(u.missing.length > 0 ? "warn" : "info", "company metadata refreshed", {
          updated: u.rows.length,
          without_disclosure: u.missing,
          without_sector: u.without_sector.length,
          reclassified: u.reclassified.length,
          sectors_read_at: u.sectors_read_at,
        });
      })
      .catch((e) => {
        companiesNextAt = now().getTime() + COMPANIES_RETRY_MS;
        if (!stopping && !(e instanceof QueueClosedError)) {
          log("warn", "company metadata refresh failed", { error: describe(e) });
        }
      })
      .finally(() => {
        companiesRun = null;
        // Reports loaded during this run were not in it.
        if (companiesDue) refreshCompaniesIfDue();
      });
  };

  // The metadata of new companies, read before their reports are processed (#532). After a KAP error or the time limit
  // this and later runs go on without waiting, until a refresh succeeds or an hour has passed. Shutdown ends the wait.
  let newCompaniesRun: Promise<void> | null = null;
  let newCompaniesNextAt = 0;
  let endWait: () => void = () => {};
  async function newCompaniesFirst(): Promise<void> {
    if (addCompanies === null || stopping || now().getTime() < newCompaniesNextAt) return;
    const goOn = () => {
      newCompaniesNextAt = now().getTime() + COMPANIES_RETRY_MS;
    };
    newCompaniesRun ??= addCompanies(db, store, (name, fn) => queue.add(name, fn))
      .then((a) => {
        if (a === null) return;
        newCompaniesNextAt = 0; // KAP answers, also after the time limit
        log("info", "company metadata read before processing", {
          added: a.added.length,
          without_disclosure: a.missing,
          reclassified: a.reclassified.length,
        });
      })
      .catch((e) => {
        goOn();
        if (stopping || e instanceof QueueClosedError) return;
        log("warn", "company metadata not read before processing", { error: describe(e) });
      })
      .finally(() => {
        newCompaniesRun = null;
      });
    let cancelLimit: () => void = () => {};
    const limit = new Promise<void>((done) => {
      cancelLimit = schedule(() => {
        goOn();
        log("warn", "processing without waiting for company metadata", { waited_ms: COMPANIES_WAIT_MS });
        done();
      }, COMPANIES_WAIT_MS);
      endWait = done;
    });
    await Promise.race([newCompaniesRun, limit]);
    cancelLimit();
  }

  let cancelTimer: () => void = () => {};
  const tick = () => {
    runProcessor();
    refreshCompaniesIfDue();
    if (!stopping) cancelTimer = schedule(tick, PROCESS_EVERY_MS);
  };

  // The collector's downloads go here, not to `raw`: that folder also has the files of `bun run download` (#534). The
  // first download and the reconciler each have their own, since both can work on the same quarter.
  const incoming = {
    downloads: join(dataDir, "incoming", "downloads"),
    reconcile: join(dataDir, "incoming", "reconcile"),
  };

  // A quarter whose removal the last shutdown or crash interrupted (#526). First in the queue, before the processor.
  for (const q of unfinishedRemovals(store)) {
    const quarter = `${q.year}-${q.quarter}`;
    queue
      .add(`finish removing quarter ${quarter}`, () =>
        finishRemoval(store, db, q, {
          rawDir: join(dataDir, "raw"),
          downloadsDir: incoming.downloads,
          settingsPath,
        }),
      )
      .then((r) => log("info", "finished removing a quarter", { quarter, ...r }))
      .catch(() => {}); // the queue has logged it; tried again at the next start
  }

  // What a stop left behind of quarters that are done, and of every reconciliation. The files of a quarter not done yet
  // stay until its next download replaces them.
  for (const r of [
    deleteFinishedDownloads(store, incoming.downloads),
    deleteDownloads(incoming.reconcile, () => true),
  ]) {
    if (r.deleted.length > 0) log("info", "deleted files of finished downloads", { deleted: r.deleted });
    if (r.left.length > 0) log("warn", "files of finished downloads not deleted", { left: r.left });
  }

  const collectors: { stop: () => Promise<void> }[] = [];
  let downloads: Downloads | null = null;
  let api: RunningServer;
  try {
    tick();
    if (options.collect !== false) {
      const onError = (e: unknown) => log("warn", "collector error", { error: describe(e) });
      collectors.push(
        startPolling(store, {
          kap: options.kap,
          download: true,
          onPoll: (r: PollResult) => {
            if (r.new.length > 0) log("info", "new financial reports", { from: r.from, to: r.to, new: r.new.length });
          },
          onLink: (r: LinkResult) => {
            if (r.linked.length > 0) log("info", "corrections linked", { linked: r.linked.length });
          },
          onDownload: (r: PendingDownloads) => {
            if (r.closed.length + r.failed.length > 0) {
              log("info", "reports downloaded", { closed: r.closed.length, failed: r.failed.length });
            }
            if (r.closed.length > 0) runProcessor();
          },
          onError,
        }),
        startReconciling(store, {
          kap: options.kap,
          rawDir: incoming.reconcile,
          temporary: true,
          onReconcile: (r: Reconciliation) => {
            log(r.error === null ? "info" : "warn", "quarter reconciled", {
              year: r.year,
              quarter: r.quarter,
              stored: r.stored.length,
              not_in_archive: r.not_in_archive.length,
              error: r.error,
            });
            if (r.stored.length > 0) runProcessor();
          },
          onError,
        }),
      );
    }
    // The first download of the chosen quarters (#206, #227); the processor loads what it stored.
    downloads = new Downloads(store, {
      kap: options.kap,
      rawDir: incoming.downloads,
      temporary: true,
      now,
      onFinished: () => runProcessor(),
      onError: (e) => log("error", "quarter download failed", { error: describe(e) }),
    });
    // A download stopped by the last shutdown continues (#206).
    if (options.collect !== false && quarterDownloads(store).some((q) => q.status !== "done")) downloads.start([]);
    // Requests run at the same time; read routes take a connection per query (#483). Writes go through the queue.
    const reader = readerOf(db);
    const app = createApp({
      routes: [
        companyRoutes(reader, { store }),
        downloadRoutes(downloads),
        factVersionRoutes(reader),
        findingRoutes(reader),
        metaRoutes({ db: reader }),
        metricRoutes(reader),
        qualityRoutes(reader),
        reportRoutes(reader),
        statementRoutes(reader),
        settingsRoutes(settingsPath),
        storageRoutes({
          store,
          db,
          rawDir: join(dataDir, "raw"),
          downloadsDir: incoming.downloads,
          settingsPath,
          downloads,
          enqueue: (name, fn) => queue.add(name, fn),
        }),
        ...(options.routes ?? []),
      ],
      isReady: () => ready,
      onInternalError: (e) => log("error", "API error", { error: describe(e) }),
    });
    api = serve(app, options.port ?? DEFAULT_PORT, options.host);
  } catch (e) {
    stopping = true;
    cancelTimer();
    endWait();
    kapReads.abort();
    await Promise.allSettled(collectors.map((c) => c.stop()));
    await Promise.all([queue.close(), processing ?? Promise.resolve()]);
    close(db);
    store.close();
    throw e;
  }
  ready = true;
  log("info", "server started", { url: api.url, data_dir: dataDir, collect: options.collect !== false });

  // Findings computed under other thresholds or company types than this release's (#403). In the background, one job
  // per company: the API answers meanwhile and other writes take their turn; what is left is done at the next start.
  const refreshFindings = async (): Promise<void> => {
    const config = loadConfig();
    const stale = await queue.add("find findings to compute again", () =>
      companiesWithStaleFindings(db, config, options.companyTypes),
    );
    if (stale.length === 0) return;
    log("info", "computing findings again", { companies: stale.length, config_version: config.version });
    for (const code of stale) {
      await queue.add("compute findings again", () =>
        recomputeCompanyFindings(db, [code], { companyTypes: options.companyTypes }),
      );
    }
    log("info", "findings computed again", { companies: stale.length });
  };
  // Metrics stored under other definitions than this release's (#518). A metric reads only the reports' own figures,
  // never another stored metric, so the order does not matter. A report that fails keeps its old values and does not
  // hold up the others; it is tried again at the next start.
  const refreshStoredMetrics = async (): Promise<void> => {
    const stale = await queue.add("find metrics to compute again", () => reportsWithStaleMetrics(db));
    if (stale.length === 0) return;
    log("info", "computing metrics again", { reports: stale.length, definitions: METRIC_DEFINITIONS_VERSION });
    let failed = 0;
    for (const id of stale) {
      try {
        await queue.add("compute metrics again", () => computeAndStore(db, id));
      } catch (e) {
        if (e instanceof QueueClosedError) throw e;
        failed += 1; // the queue has logged it
      }
    }
    log(failed > 0 ? "warn" : "info", "metrics computed again", { reports: stale.length - failed, failed });
  };
  const failedRun = (what: string) => (e: unknown) => {
    if (!(e instanceof QueueClosedError)) log("error", `computing ${what} again failed`, { error: describe(e) });
  };
  const refreshRun = refreshFindings()
    .catch(failedRun("findings"))
    .then(refreshStoredMetrics)
    .catch(failedRun("metrics"));

  let stopped: Promise<StopResult> | null = null;
  const stop = (stopOptions: { timeoutMs?: number } = {}): Promise<StopResult> => {
    stopped ??= (async () => {
      ready = false;
      stopping = true;
      cancelTimer();
      endWait();
      kapReads.abort();
      log("info", "shutting down");
      const steps: [string, () => Promise<unknown>][] = [
        ["collector", () => Promise.all(collectors.map((c) => c.stop()))],
        ["downloads", () => downloads?.stop() ?? Promise.resolve()],
        // Closing the queue makes the next job of the processor, and of the values computed again, fail with
        // QueueClosedError, which ends their run.
        ["processor", () => Promise.all([queue.close(), processing ?? Promise.resolve(), refreshRun])],
        // It reads the archive (the sector reading); its update finds the queue closed and is dropped.
        ["company metadata", () => Promise.all([companiesRun, newCompaniesRun])],
        ["api", () => api.stop()],
      ];
      const pending = new Set(steps.map(([name]) => name));
      const work = Promise.all(
        steps.map(([name, run]) =>
          run()
            .catch((e) => log("error", `${name} did not stop cleanly`, { error: describe(e) }))
            .finally(() => pending.delete(name)),
        ),
      );
      let cancelLimit: () => void = () => {};
      const limit = new Promise<"timeout">((r) => {
        cancelLimit = schedule(() => r("timeout"), stopOptions.timeoutMs ?? SHUTDOWN_TIMEOUT_MS);
      });
      const outcome = await Promise.race([work.then(() => "done" as const), limit]);
      cancelLimit();
      if (outcome === "timeout") {
        const left = [...pending];
        const running = queue.stats().running;
        if (running !== null) left.push(`write job "${running.name}"`);
        log("error", "shutdown time limit reached", { pending: left });
        return { clean: false, pending: left };
      }
      close(db);
      store.close();
      log("info", "server stopped");
      return { clean: true, pending: [] };
    })();
    return stopped;
  };

  return {
    url: api.url,
    port: api.port,
    settings,
    store,
    db,
    queue,
    processed: async () => {
      await refreshRun;
      if (processing !== null || again) await new Promise<void>((r) => idle.push(r));
    },
    companiesRefreshed: async () => {
      await newCompaniesRun;
      await companiesRun;
    },
    process: runProcessor,
    stop,
  };
}
