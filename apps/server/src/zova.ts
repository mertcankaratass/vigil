/**
 * The Zova archive (#175, decision 0009): raw KAP files, collector state and app events.
 * This is the only module that imports `zova-js`; the rest of the server uses the typed functions here.
 *
 * Zova allows the same file to be opened twice, so `openStore` takes a lock next to it: a second Vigil process on the
 * same data folder is refused instead of writing next to the first.
 */
import { Database as LockDatabase } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  Database,
  formatVersion,
  migrateDatabase,
  objectIdFromHex,
  objectIdToHex,
  probeFormat,
  Step,
  ZovaError,
} from "zova-js";

export const STORE_FILE = "vigil.zova";

/**
 * `outdated_format`: too old for this Vigil to migrate; `newer_format`: made by a newer Vigil; `migration_failed`: the
 * upgrade to the current format failed and the file was left as it was (#181).
 */
export type StoreErrorKind = "not_zova" | "locked" | "outdated_format" | "newer_format" | "migration_failed" | "io";

/** A store problem the user can act on; `kind` says which. */
export class StoreError extends Error {
  override name = "StoreError";
  constructor(
    readonly kind: StoreErrorKind,
    message: string,
    readonly path: string,
  ) {
    super(message);
  }
}

export type SqlValue = bigint | number | string | Uint8Array | null;
export type SqlRow = Record<string, SqlValue>;

export interface Store {
  readonly path: string;
  readonly closed: boolean;
  /** Run SQL that returns nothing; several statements allowed, no parameters. */
  exec(sql: string): void;
  /** Run one statement with `?1, ?2…` parameters; returns the rows. Integers come back as bigint. */
  query(sql: string, params?: readonly SqlValue[]): SqlRow[];
  /** Run one statement with parameters; returns the number of changed rows. */
  run(sql: string, params?: readonly SqlValue[]): number;
  /** Run `fn` in a transaction; a throw rolls back. `fn` must be synchronous. */
  transaction<T>(fn: (store: Store) => T): T;
  /** Store bytes; returns the object id (SHA-256 of the content, hex). Same bytes give the same id. */
  putObject(data: Uint8Array): string;
  getObject(id: string): Uint8Array;
  hasObject(id: string): boolean;
  objectSize(id: string): bigint;
  deleteObject(id: string): void;
  close(): void;
}

/** The locks this process holds. Without a reference, the garbage collector closes the connection and drops the lock. */
const heldLocks = new Set<LockDatabase>();

const remove = (file: string) => {
  try {
    rmSync(file, { force: true });
  } catch {
    // Windows does not delete an open file: it is still ours, or another process has just taken it.
  }
};

/**
 * Lock the archive at `path` for this process; returns how to release it.
 *
 * The lock is SQLite's exclusive lock on `{path}.lock.db`: the operating system drops it when the process ends, however
 * it ends. A process id in a file cannot tell a lock left behind from one in use, because in a container the server is
 * always process 1 (#525). Two containers on one volume see each other's lock, since they share the kernel.
 * `{path}.lock` holds our process id, only to name the holder in the message.
 */
function takeLock(path: string): () => void {
  const lock = `${path}.lock`;
  const guard = `${path}.lock.db`;
  const fileId = () => statSync(guard, { bigint: true, throwIfNoEntry: false })?.ino;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Only SQLite may open this file: on Linux a process loses its lock when it closes any other handle to the file.
    if (fileId() === undefined) new LockDatabase(guard, { create: true }).close();
    const before = fileId();
    const db = new LockDatabase(guard);
    try {
      db.run("PRAGMA busy_timeout = 0");
      db.run("PRAGMA journal_mode = MEMORY"); // no journal file next to it
      db.run("BEGIN EXCLUSIVE");
    } catch (e) {
      db.close();
      if ((e as { code?: string }).code !== "SQLITE_BUSY") throw e;
      const pid = existsSync(lock) ? readFileSync(lock, "utf8").trim() : "";
      const holder = pid === "" ? "" : ` (pid ${pid})`;
      throw new StoreError("locked", `${path} is in use by another Vigil process${holder}; close it first`, path);
    }
    // A holder that was just ending may have deleted the file after we opened it: then ours locks nothing.
    if (before === undefined || fileId() !== before) {
      db.close();
      continue;
    }
    heldLocks.add(db);
    writeFileSync(lock, String(process.pid));
    return () => {
      if (!heldLocks.delete(db)) return;
      // Delete before unlocking, so that a process that takes the lock next never has its file deleted.
      remove(lock);
      remove(guard);
      db.close();
      if (process.platform === "win32") remove(guard);
    };
  }
  throw new StoreError("locked", `could not take the lock ${guard}`, path);
}

/**
 * Take the lock `openStore` uses, without opening the archive; returns how to release it. For work on the file itself
 * (backup, restore); `openStore` with `lockHeld` then opens it under the same lock.
 */
export function lockStoreFile(path: string): () => void {
  return takeLock(path);
}

/** The Zova format of a file, read without opening it as a database, so nothing is upgraded or written. */
export function probeStoreFormat(path: string): ReturnType<typeof probeFormat> {
  try {
    return probeFormat(path);
  } catch (e) {
    throw new StoreError("not_zova", `${path} is not a Zova file or is damaged: ${(e as Error).message}`, path);
  }
}

function bind(stmt: ReturnType<Database["prepare"]>, params: readonly SqlValue[]): void {
  params.forEach((v, i) => {
    const at = i + 1;
    if (v === null) stmt.bindNull(at);
    else if (typeof v === "bigint") stmt.bindInteger(at, v);
    else if (typeof v === "number") {
      if (Number.isInteger(v)) stmt.bindInteger(at, BigInt(v));
      else stmt.bindFloat(at, v);
    } else if (typeof v === "string") stmt.bindText(at, v);
    else stmt.bindBlob(at, v);
  });
}

function wrap(db: Database, path: string, release: () => void): Store {
  const prepared = <T>(sql: string, params: readonly SqlValue[], use: (s: ReturnType<Database["prepare"]>) => T) => {
    const stmt = db.prepare(sql);
    try {
      bind(stmt, params);
      return use(stmt);
    } finally {
      stmt.close();
    }
  };
  const store: Store = {
    path,
    get closed() {
      return db.closed;
    },
    exec: (sql) => db.exec(sql),
    query: (sql, params = []) =>
      prepared(sql, params, (stmt) => {
        const rows: SqlRow[] = [];
        const names = Array.from({ length: stmt.columnCount() }, (_, i) => stmt.columnName(i));
        while (stmt.step() === Step.Row) {
          const row: SqlRow = {};
          names.forEach((name, i) => {
            const type = stmt.columnType(i);
            row[name] =
              type === "integer"
                ? stmt.columnInteger(i)
                : type === "float"
                  ? stmt.columnFloat(i)
                  : type === "text"
                    ? stmt.columnText(i)
                    : type === "blob"
                      ? stmt.columnBlob(i)
                      : null;
          });
          rows.push(row);
        }
        return rows;
      }),
    run: (sql, params = []) =>
      prepared(sql, params, (stmt) => {
        while (stmt.step() === Step.Row) {
          // drain
        }
        return Number(db.changes());
      }),
    transaction: (fn) => db.transaction(() => fn(store)),
    putObject: (data) => objectIdToHex(db.putObject(data)),
    getObject: (id) => db.getObject(objectIdFromHex(id)),
    hasObject: (id) => db.hasObject(objectIdFromHex(id)),
    objectSize: (id) => db.objectSize(objectIdFromHex(id)),
    deleteObject: (id) => db.deleteObject(objectIdFromHex(id)),
    close: () => {
      if (db.closed) return;
      try {
        db.close();
      } finally {
        release();
      }
    },
  };
  return store;
}

/** A store file that was upgraded to the current Zova format on open (#181). */
export interface FormatUpgrade {
  from: number;
  to: number;
  /** The file as it was before the upgrade; kept until the user removes it. */
  backup: string;
  /** Raw files whose object was read back and matched its SHA-256 and size. */
  objects_checked: number;
}

/** One line for the user about an upgrade. */
export const upgradeMessage = (u: FormatUpgrade) =>
  `Upgraded the archive from Zova format ${u.from} to ${u.to} (${u.objects_checked} raw files checked); the old file is kept at ${u.backup}`;

/** Where an upgrade writes the new file before it replaces the old one; Zova wants the `.zova` extension. */
export const migratingPath = (path: string) => path.replace(/(\.zova)?$/, ".migrating.zova");

/** Where a new archive is made before it gets its name. */
const creatingPath = (path: string) => path.replace(/(\.zova)?$/, ".creating.zova");

/**
 * Remove a file Vigil was making next to the archive when it was killed, with what belongs to it: SQLite's journal, and
 * the folder Zova works in during a migration. While that folder exists, Zova refuses to migrate to the same path.
 */
function removeUnfinished(path: string): void {
  rmSync(path, { force: true });
  rmSync(`${path}-journal`, { force: true });
  rmSync(`${path}.migration-recovery`, { recursive: true, force: true });
}

/**
 * The Zova format of the archive, after undoing a write that was cut off (#582). A process that is killed while it
 * writes leaves `{path}-journal` behind, and the next open for writing uses it to put the file back as it was.
 * `probeFormat` only reads, so it cannot do that and fails with `ZOVA_READ_ONLY`. The journal must never be deleted
 * instead: without it the half-written file stays as it is. Call with the lock held.
 */
function probeWhole(path: string): ReturnType<typeof probeFormat> {
  const readOnly = (e: unknown) => e instanceof ZovaError && e.code === "ZOVA_READ_ONLY";
  try {
    return probeFormat(path);
  } catch (e) {
    if (!readOnly(e)) throw e;
  }
  let refused: unknown;
  try {
    Database.open(path).close();
  } catch (e) {
    refused = e; // also for an older format, but Zova undoes the write before it checks that
  }
  try {
    return probeFormat(path);
  } catch (e) {
    if (!readOnly(e)) throw e;
    throw new StoreError(
      "io",
      `cannot undo an unfinished write in ${path}: ${((refused ?? e) as Error).message}; check that Vigil may read and write this file and ${path}-journal, and do not delete the journal`,
      path,
    );
  }
}

/** Where the old file is kept after an upgrade from `from`. */
export const backupPath = (path: string, from: number) => `${path}.format-${from}.bak`;

/**
 * Every object a `raw_files` row names must be in the migrated file, with the SHA-256 of its bytes equal to its id and
 * the size recorded. Zova's own check (`migrateDatabase` with verify) covers its pages; this covers what Vigil relies
 * on. Returns the number of objects checked.
 */
function verifyObjects(path: string): number {
  const db = Database.open(path, { readOnly: true });
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'raw_files'");
    const exists = hasTable.step() === Step.Row;
    hasTable.close();
    if (!exists) return 0;
    const stmt = db.prepare("SELECT DISTINCT object_id, size_bytes FROM raw_files");
    let n = 0;
    try {
      while (stmt.step() === Step.Row) {
        const id = String(stmt.columnText(0));
        const size = stmt.columnInteger(1);
        const oid = objectIdFromHex(id);
        if (!db.hasObject(oid)) throw new Error(`object ${id} is missing`);
        const bytes = db.getObject(oid);
        if (BigInt(bytes.length) !== size) throw new Error(`object ${id} has ${bytes.length} bytes, expected ${size}`);
        const hash = createHash("sha256").update(bytes).digest("hex");
        if (hash !== id) throw new Error(`object ${id} reads back with SHA-256 ${hash}`);
        n += 1;
      }
    } finally {
      stmt.close();
    }
    return n;
  } finally {
    db.close();
  }
}

/**
 * Bring an existing store file to the current Zova format (#181). A current file is left alone (null). A migratable
 * one is copied forward into `migratingPath`, checked, the old file copied to `backupPath`, and only then replaced
 * by the new one, so a failure or a crash at any step leaves the old file in place. Call with the lock held.
 */
export function upgradeStore(path: string): FormatUpgrade | null {
  let format: ReturnType<typeof probeFormat>;
  try {
    format = probeWhole(path);
  } catch (e) {
    throw asStoreError(e, path);
  }
  const from = format.formatVersion;
  switch (format.compatibility) {
    case "current":
      return null;
    case "unsupported_legacy":
      throw new StoreError(
        "outdated_format",
        `${path} uses Zova format ${from}, too old for this Vigil (format ${formatVersion}) to migrate; open it with an earlier Vigil release first`,
        path,
      );
    case "unsupported_future":
      throw new StoreError(
        "newer_format",
        `${path} uses Zova format ${from}, made by a newer Vigil (this one reads format ${formatVersion}); update Vigil`,
        path,
      );
  }
  const next = migratingPath(path);
  removeUnfinished(next); // left by an attempt that stopped part way
  let checked: number;
  try {
    migrateDatabase(path, next, true);
    checked = verifyObjects(next);
  } catch (e) {
    removeUnfinished(next);
    throw new StoreError(
      "migration_failed",
      `upgrading ${path} from Zova format ${from} to ${formatVersion} failed, the file is unchanged: ${(e as Error).message}`,
      path,
    );
  }
  const backup = backupPath(path, from);
  copyFileSync(path, backup);
  renameSync(next, path);
  return { from, to: Number(formatVersion), backup, objects_checked: checked };
}

/** Make a new archive under another name first: a kill part way would leave a file that is not a Zova archive yet. */
function createArchive(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new StoreError("io", `${path} is a link to a file that is not there`, path);
  }
  const next = creatingPath(path);
  removeUnfinished(next);
  Database.create(next).close();
  // Left by an archive that was moved away: SQLite would write its old pages into the new one. Kept, because that
  // archive may need it.
  for (const suffix of ["-journal", "-wal"]) {
    const left = `${path}${suffix}`;
    if (existsSync(left)) renameSync(left, `${left}.${Date.now()}.old`);
  }
  renameSync(next, path);
}

/**
 * A kill just before a write reached the archive leaves a journal with nothing to undo. SQLite ignores it until the
 * next write, but a backup refuses any journal that is not empty. Writing a value that is already there clears it. The
 * archive works without this, so a failure (a full disk) does not stop the start.
 */
function clearUnusedJournal(db: Database, path: string): void {
  if (!existsSync(`${path}-journal`)) return;
  try {
    const stmt = db.prepare("PRAGMA user_version");
    let version: bigint;
    try {
      stmt.step();
      version = stmt.columnInteger(0);
    } finally {
      stmt.close();
    }
    db.exec(`PRAGMA user_version = ${version}`);
  } catch {
    // the next write clears it
  }
}

/**
 * Open `{dataDir}/vigil.zova`, creating the folder and the file on first start. A file in an older Zova format is
 * upgraded first (`upgradeStore`); `onUpgrade` hears about it. Throws `StoreError` for a file that is not Zova, a file
 * in use, a format this Vigil cannot open, or an upgrade that failed. With `lockHeld` the caller already holds the
 * lock (`lockStoreFile`) and releases it: closing the store leaves it in place.
 */
export function openStore(
  dataDir: string,
  options: { onUpgrade?: (upgrade: FormatUpgrade) => void; lockHeld?: boolean } = {},
): Store {
  const path = join(resolve(dataDir), STORE_FILE);
  mkdirSync(dirname(path), { recursive: true });
  const release = options.lockHeld ? () => {} : lockStoreFile(path);
  try {
    if (existsSync(path)) {
      const upgrade = upgradeStore(path);
      if (upgrade !== null) options.onUpgrade?.(upgrade);
    }
    let db: Database;
    try {
      if (!existsSync(path)) createArchive(path);
      db = Database.open(path);
      clearUnusedJournal(db, path);
    } catch (e) {
      throw asStoreError(e, path);
    }
    return wrap(db, path, release);
  } catch (e) {
    release();
    throw e;
  }
}

/** An in-memory store for tests; no file, no lock. */
export function memoryStore(): Store {
  return wrap(Database.createMemory(), ":memory:", () => {});
}

function asStoreError(e: unknown, path: string): StoreError {
  if (e instanceof StoreError) return e;
  if (e instanceof ZovaError && e.code === "ZOVA_NOT_ZOVA_DATABASE") {
    return new StoreError("not_zova", `${path} is not a Zova file or is damaged`, path);
  }
  return new StoreError("io", `cannot open ${path}: ${(e as Error).message}`, path);
}
