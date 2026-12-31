/**
 * Keep the company metadata (#189) up to date (#399): what `bun run companies` does, for the running server too.
 *
 * The financial-report disclosures of the days the companies' latest reports were published give each company its KAP
 * member id, codes and title (#163); the sector reading (#295, read again when a day old) gives its KAP sector by
 * member id (decision 0017). A KAP error is thrown before anything is written, so the metadata already there stays.
 *
 * S1 and S2 depend on the classification (#37), so the findings of every company whose classification changed are
 * computed again in the same write. A change to the reviewed company types or the thresholds is applied when the
 * server starts (`companiesWithStaleFindings`, #403).
 *
 * On a first run no report is loaded yet, so there is no publication day to ask for. `addWaitingCompanies` (#532) finds
 * the companies in the archive instead, before their reports are processed.
 */
import { classifyCompany, previousDay } from "@vigil/core";
import {
  addCompanies,
  type CompanyUpdate,
  companyRows,
  type LatestReport,
  latestReports,
  publicationRange,
  updateCompanies,
} from "./companies.ts";
import { type Database, readerOf, rows } from "./db.ts";
import {
  type Disclosure,
  type DisclosureQuery,
  istanbulToday,
  type ListOptions,
  listDisclosures,
  MAX_WINDOW_DAYS,
  reportDays,
} from "./disclosures.ts";
import type { KapClient } from "./kap.ts";
import { companyTypes, type FindingsRefreshOptions, recomputeCompanyFindings } from "./report-findings.ts";
import { refreshSectors } from "./sectors.ts";
import type { Store } from "./zova.ts";

export interface CompanyRefreshOptions {
  kap?: KapClient;
  now?: () => Date;
  /** Replaceable in tests. */
  listDisclosures?: (query: DisclosureQuery, options: ListOptions) => Promise<Disclosure[]>;
  /** Replaceable in tests. */
  refreshSectors?: typeof refreshSectors;
  /**
   * Runs the database write. The server passes its write queue, so the KAP reads (which can take minutes with the
   * polite-access spacing, #199) do not hold up other writes; only the update waits its turn.
   */
  write?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  /**
   * Financial reports already read, by disclosure id: the refresh does not ask KAP for them again. Both functions add
   * the ones they read; the caller clears the map, so that later refreshes read them again.
   */
  known?: Map<number, Disclosure>;
  /** Aborted at shutdown: KAP is not asked for the rest, since the result could no longer be written. */
  signal?: AbortSignal;
  /** For computing the findings again; the active configuration and the reviewed company types by default. */
  findings?: FindingsRefreshOptions;
}

export interface CompanyRefresh extends CompanyUpdate {
  /** When the sector reading used was read (UTC ISO). */
  sectors_read_at: string;
  /** Companies whose classification for the real-sector rule changed; their findings were computed again. */
  reclassified: string[];
}

const remember = (known: Map<number, Disclosure>, listed: readonly Disclosure[]): void => {
  for (const d of listed) known.set(d.disclosure_id, d);
};

/** Each company's classification for the real-sector rule, as text, so two readings can be compared. */
async function classifications(db: Database, options: FindingsRefreshOptions): Promise<Map<string, string>> {
  const types = options.companyTypes ?? companyTypes();
  const out = new Map<string, string>();
  for (const c of await rows(db, "SELECT company_code, main_sector_name, mkk_member_oid FROM companies")) {
    const k = classifyCompany(
      c.main_sector_name === null ? null : String(c.main_sector_name),
      c.mkk_member_oid === null ? null : String(c.mkk_member_oid),
      types,
    );
    out.set(String(c.company_code), JSON.stringify(k));
  }
  return out;
}

/**
 * Read the disclosures and the sector reading, then write every company's metadata in one transaction. Callers that
 * share the database with other writers run it through their write queue.
 */
export async function refreshCompanyMetadata(
  db: Database,
  store: Store,
  options: CompanyRefreshOptions = {},
): Promise<CompanyRefresh> {
  const list = options.listDisclosures ?? listDisclosures;
  const sectors = options.refreshSectors ?? refreshSectors;
  // Outside the write queue, so on connections of its own (#483).
  const known = options.known ?? new Map<number, Disclosure>();
  const latest = await latestReports(readerOf(db));
  const range = publicationRange(latest.filter((r) => !known.has(r.disclosure_id)));
  // Both reads come first: a KAP error leaves the database as it was.
  const listed =
    range === null
      ? []
      : await list({ ...range, classes: ["FR"] }, { kap: options.kap, now: options.now, signal: options.signal });
  options.signal?.throwIfAborted();
  remember(known, listed);
  const disclosures = [...known.values()];
  const { reading } = await sectors(store, { kap: options.kap, now: options.now });
  const write = options.write ?? ((_name, fn) => fn());
  const findings = options.findings ?? {};
  return write("update company metadata", async () => {
    const before = await classifications(db, findings);
    const update = await updateCompanies(db, disclosures, reading);
    const after = await classifications(db, findings);
    const reclassified = [...after].filter(([code, k]) => before.get(code) !== k).map(([code]) => code);
    await recomputeCompanyFindings(db, reclassified.sort(), findings);
    return { ...update, sectors_read_at: reading.read_at, reclassified };
  });
}

/**
 * The most days `addWaitingCompanies` asks for: four requests, a year of reports. A company that stopped reporting
 * earlier gets its metadata from the refresh after the run.
 */
export const WAITING_DAYS = 4 * MAX_WINDOW_DAYS;

/** A company whose reports wait to be processed, with every report of it in the archive. */
interface WaitingCompany {
  company_code: string;
  reports: { disclosure_id: number; year: number; quarter: number }[];
}

/**
 * The companies of the pending `report_stored` events that have no member id yet. The pending events are a subquery and
 * not a join: `raw_files` has no index on `object_id` alone, so a join reads the whole table once per event.
 */
async function waitingCompanies(db: Database, store: Store): Promise<WaitingCompany[]> {
  const found = store.query(
    `SELECT DISTINCT company_code, disclosure_id, year, quarter FROM raw_files
     WHERE company_code IN (SELECT company_code FROM raw_files WHERE object_id IN
       (SELECT subject FROM events WHERE type = 'report_stored' AND handled_at IS NULL))
     ORDER BY company_code, year, quarter, disclosure_id`,
  );
  if (found.length === 0) return [];
  const named = new Set(
    (await rows(readerOf(db), "SELECT company_code FROM companies WHERE mkk_member_oid IS NOT NULL")).map((r) =>
      String(r.company_code),
    ),
  );
  const out = new Map<string, WaitingCompany>();
  for (const r of found) {
    const code = String(r.company_code);
    if (named.has(code)) continue;
    const company = out.get(code) ?? { company_code: code, reports: [] };
    company.reports.push({ disclosure_id: Number(r.disclosure_id), year: Number(r.year), quarter: Number(r.quarter) });
    out.set(code, company);
  }
  return [...out.values()];
}

export interface WaitingCompaniesOptions extends CompanyRefreshOptions {
  /** Companies already asked for: they are not asked for again, and the ones asked for now are added. */
  asked?: Set<string>;
  /** Awaited before KAP is asked, and only when a company waits: the server's refresh in progress. */
  turn?: () => Promise<void>;
}

export interface AddedCompanies {
  /** Companies that got their metadata. */
  added: string[];
  /** Companies whose reports are not in the disclosures read; the refresh after the run looks for them again. */
  missing: string[];
  /** Companies whose reports were loaded before their metadata was there; their findings were computed again. */
  reclassified: string[];
}

/**
 * Before reports are processed (#532): read the title and sector of the companies in the archive that have none, so
 * that the findings of their reports are computed once, with the sector. The disclosure list is asked for the days
 * on which the reports of each company's newest quarter are published (`reportDays`), at most the last `WAITING_DAYS`
 * of them. Returns null, without asking KAP, when no company waits. As with the refresh, a KAP error is thrown before
 * anything is written.
 */
export async function addWaitingCompanies(
  db: Database,
  store: Store,
  options: WaitingCompaniesOptions = {},
): Promise<AddedCompanies | null> {
  const asked = options.asked ?? new Set<string>();
  const today = istanbulToday((options.now ?? (() => new Date()))());
  const newestDays = (c: WaitingCompany) => {
    const newest = c.reports[c.reports.length - 1] as WaitingCompany["reports"][number];
    return reportDays(newest.year, newest.quarter, today);
  };
  // A file named after a quarter that has not ended has no publication days yet.
  const waiting = (await waitingCompanies(db, store)).filter(
    (c) => !asked.has(c.company_code) && newestDays(c).from <= today,
  );
  if (waiting.length === 0) return null;
  await options.turn?.();
  options.signal?.throwIfAborted();
  const days = waiting.map(newestDays);
  const to = days.map((d) => d.to).sort()[days.length - 1] as string;
  let earliest = to;
  for (let i = 1; i < WAITING_DAYS; i++) earliest = previousDay(earliest);
  const from = [earliest, days.map((d) => d.from).sort()[0] as string].sort()[1] as string;
  const list = options.listDisclosures ?? listDisclosures;
  const listed = await list(
    { from, to, classes: ["FR"] },
    { kap: options.kap, now: options.now, signal: options.signal },
  );
  options.signal?.throwIfAborted();
  const { reading } = await (options.refreshSectors ?? refreshSectors)(store, { kap: options.kap, now: options.now });
  for (const c of waiting) asked.add(c.company_code);
  if (options.known !== undefined) remember(options.known, listed);

  const byId = new Map(listed.map((d) => [d.disclosure_id, d]));
  const latest: LatestReport[] = waiting.map((c) => {
    // The newest report KAP listed; without one, `companyRows` gives the company as missing.
    const found = c.reports.map((r) => byId.get(r.disclosure_id)).filter((d) => d !== undefined);
    const newest = found.reduce<Disclosure | null>(
      (a, d) => (a === null || d.published_at > a.published_at ? d : a),
      null,
    );
    return {
      company_code: c.company_code,
      disclosure_id: newest?.disclosure_id ?? (c.reports[0] as WaitingCompany["reports"][number]).disclosure_id,
      template_family: null,
      published_at: newest?.published_at ?? null,
    };
  });
  const update = companyRows(latest, listed, reading.companies);
  const write = options.write ?? ((_name, fn) => fn());
  const findings = options.findings ?? {};
  return write("add company metadata", async () => {
    const before = await classifications(db, findings);
    await addCompanies(db, update.rows, reading.read_at);
    const after = await classifications(db, findings);
    // Only a company with a row had a report loaded (or removed) before its metadata was there.
    const reclassified = [...before].filter(([code, k]) => after.get(code) !== k).map(([code]) => code);
    await recomputeCompanyFindings(db, reclassified.sort(), findings);
    return { added: update.rows.map((r) => r.company_code), missing: update.missing, reclassified };
  });
}
