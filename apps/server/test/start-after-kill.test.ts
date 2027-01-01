/**
 * Vigil starts again after it was killed while it wrote to the archive (#582, #583). Every kill is a real SIGKILL at a
 * fixed point of a write; what must be there afterwards is the archive's own bytes from before the write. No KAP data.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatVersion, migrateDatabase, probeFormat } from "zova-js";
import { backupData } from "../src/backup.ts";
import { migrateStore } from "../src/store-schema.ts";
import { backupPath, type FormatUpgrade, migratingPath, openStore, STORE_FILE, StoreError } from "../src/zova.ts";

/** Written by zova-js 1.0.0: five raw files. */
const FORMAT_11 = join(import.meta.dir, "fixtures", "zova", "format-11.zova");
const ZOVA = join(import.meta.dir, "..", "src", "zova.ts");

let root: string;
let dir: string;
let archive: string;
let journal: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vigil-kill-"));
  dir = join(root, "data");
  mkdirSync(dir);
  archive = join(dir, STORE_FILE);
  journal = `${archive}-journal`;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Files in the folder besides the lock, which a killed process leaves behind too (#525). */
const files = () =>
  readdirSync(dir)
    .filter((f) => !f.includes(".lock"))
    .sort();

/** Run a script in its own process; it must end by killing itself, not by an error before that. */
function killed(script: string): void {
  const run = Bun.spawnSync([process.execPath, "-e", `${script}\nconsole.log("not killed");`], {
    env: { ...process.env, DIR: dir, ARCHIVE: archive, ZOVA },
  });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString()).toBe("about to be killed\n");
}
const KILL = `require("node:fs").writeSync(1, "about to be killed\\n"); process.kill(process.pid, "SIGKILL");`;

/** A write of 2 MB. With a cache of one page SQLite writes into the archive before the commit; otherwise it does not. */
const writeAndKill = (reachesTheArchive: boolean) =>
  killed(`
    const { openStore } = await import(process.env.ZOVA);
    const store = openStore(process.env.DIR);
    ${reachesTheArchive ? 'store.exec("PRAGMA cache_size = 1");' : ""}
    store.transaction((t) => {
      t.putObject(new Uint8Array(${reachesTheArchive ? 2_000_000 : 20_000}).map((_, i) => (i * 7919) >> 5));
      ${KILL}
    });`);

/** An archive with one object and one row; its id and its bytes on disk. */
function seed(): { id: string; before: Buffer } {
  const store = openStore(dir);
  migrateStore(store);
  const id = store.transaction((t) => t.putObject(new TextEncoder().encode("stored before the kill")));
  store.exec("CREATE TABLE notes (body TEXT NOT NULL)");
  store.run("INSERT INTO notes (body) VALUES (?1)", ["kept"]);
  store.close();
  return { id: String(id), before: readFileSync(archive) };
}

function failure(f: () => unknown): StoreError {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(StoreError);
    return e as StoreError;
  }
  throw new Error("expected a StoreError");
}

describe("killed in the middle of a write", () => {
  test("the write is undone, and everything stored before is there", () => {
    const { id, before } = seed();
    writeAndKill(true);
    // The kill left a half-written archive, which cannot be read as it is.
    expect(readFileSync(archive).equals(before)).toBe(false);
    expect(statSync(journal).size).toBeGreaterThan(0);
    expect(() => probeFormat(archive)).toThrow("ReadOnly");

    const store = openStore(dir);
    expect(new TextDecoder().decode(store.getObject(id))).toBe("stored before the kill");
    expect(store.query("SELECT body FROM notes")).toEqual([{ body: "kept" }]);
    expect(store.query("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    store.close();
    expect(readFileSync(archive).equals(before)).toBe(true);
    expect(files()).toEqual([STORE_FILE]);
  });

  test("an archive in an older format is put back first, then upgraded", () => {
    copyFileSync(FORMAT_11, archive);
    // This Vigil cannot write format 11, so the interrupted write is SQLite's own.
    killed(`
      const { Database } = require("bun:sqlite");
      const db = new Database(process.env.ARCHIVE);
      db.run("PRAGMA journal_mode = DELETE");
      db.run("PRAGMA cache_size = 1");
      db.run("BEGIN IMMEDIATE");
      db.run("CREATE TABLE half (b BLOB)");
      for (let i = 0; i < 50; i++) db.run("INSERT INTO half VALUES (randomblob(40000))");
      db.run("DELETE FROM raw_files");
      ${KILL}`);
    expect(readFileSync(archive).equals(readFileSync(FORMAT_11))).toBe(false);
    expect(statSync(journal).size).toBeGreaterThan(0);

    const seen: FormatUpgrade[] = [];
    const store = openStore(dir, { onUpgrade: (u) => seen.push(u) });
    expect(seen).toEqual([
      { from: 11, to: Number(formatVersion), backup: backupPath(archive, 11), objects_checked: 5 },
    ]);
    expect(store.query("SELECT count(*) AS n FROM raw_files")).toEqual([{ n: 5n }]);
    expect(store.query("SELECT name FROM sqlite_master WHERE name = 'half'")).toEqual([]);
    store.close();
    expect(readFileSync(backupPath(archive, 11)).equals(readFileSync(FORMAT_11))).toBe(true);
    expect(files()).toEqual([STORE_FILE, `${STORE_FILE}.format-11.bak`]);
  });

  test("a kill before the write reached the archive: the journal is gone after a start, and a backup works", async () => {
    const { id, before } = seed();
    writeAndKill(false);
    expect(readFileSync(archive).equals(before)).toBe(true); // nothing to undo
    expect(statSync(journal).size).toBeGreaterThan(0);
    const out = join(root, "backups", "vigil");
    await expect(backupData(dir, out)).rejects.toThrow("start and stop Vigil once");

    openStore(dir).close();
    expect(existsSync(journal)).toBe(false);
    await backupData(dir, out);
    const copy = openStore(out);
    expect(new TextDecoder().decode(copy.getObject(id))).toBe("stored before the kill");
    copy.close();
  });
});

describe("killed while the archive was made or upgraded", () => {
  test("the first start: the archive has its name only once it is complete", () => {
    killed(`
      const { Database } = await import(require.resolve("zova-js", { paths: [process.env.ZOVA] }));
      const create = Database.create.bind(Database);
      Database.create = (path) => { create(path); ${KILL} };
      const { openStore } = await import(process.env.ZOVA);
      openStore(process.env.DIR);`);
    expect(files()).not.toEqual([]); // the kill came after something was made
    expect(existsSync(archive)).toBe(false);

    const store = openStore(dir);
    expect(migrateStore(store).length).toBeGreaterThan(0);
    store.close();
    expect(files()).toEqual([STORE_FILE]);
  });

  test("the first start: half a file and its journal are replaced", () => {
    writeFileSync(join(dir, "vigil.creating.zova"), "half written");
    writeFileSync(join(dir, "vigil.creating.zova-journal"), "left over");
    openStore(dir).close();
    expect(probeFormat(archive).compatibility).toBe("current");
    expect(files()).toEqual([STORE_FILE]);
  });

  test("an upgrade: the folder Zova worked in does not block the next one", () => {
    copyFileSync(FORMAT_11, archive);
    const next = migratingPath(archive);
    mkdirSync(`${next}.migration-recovery`);
    writeFileSync(join(`${next}.migration-recovery`, "part"), "half written");
    // Zova itself refuses while the folder is there.
    expect(() => migrateDatabase(archive, next, true)).toThrow("DestinationExists");
    writeFileSync(next, "half written");
    writeFileSync(`${next}-journal`, "left over");

    const store = openStore(dir);
    expect(store.query("SELECT count(*) AS n FROM raw_files")).toEqual([{ n: 5n }]);
    store.close();
    expect(readFileSync(backupPath(archive, 11)).equals(readFileSync(FORMAT_11))).toBe(true);
    expect(files()).toEqual([STORE_FILE, `${STORE_FILE}.format-11.bak`]);
  });
});

describe("what Vigil must not replace or delete", () => {
  test("a journal without its archive is moved aside, unchanged", () => {
    seed();
    writeAndKill(true);
    const left = readFileSync(journal);
    rmSync(archive); // moved away by hand, without its journal

    const store = openStore(dir);
    expect(store.query("SELECT name FROM sqlite_master WHERE name = 'notes'")).toEqual([]); // a new archive
    expect(store.query("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    store.close();
    const aside = files().filter((f) => f !== STORE_FILE);
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^vigil\.zova-journal\.\d+\.old$/);
    expect(readFileSync(join(dir, aside[0] as string)).equals(left)).toBe(true);
  });

  test("a damaged archive is refused and left as it is", () => {
    const damaged = new Uint8Array(50_000).map((_, i) => (i * 31) & 0xff);
    writeFileSync(archive, damaged);
    expect(failure(() => openStore(dir)).message).toContain("not a Zova file or is damaged");
    expect(readFileSync(archive).equals(damaged)).toBe(true);
    expect(readdirSync(dir)).toEqual([STORE_FILE]); // the lock is released
  });

  test("a link to a file that is not there is refused, and no archive is made", () => {
    const target = join(root, "disk", "vigil.zova");
    symlinkSync(target, archive, "junction"); // needs no extra rights on Windows; other platforms ignore the type
    expect(failure(() => openStore(dir)).message).toContain("a link to a file that is not there");
    expect(existsSync(target)).toBe(false);
    expect(files()).toEqual([STORE_FILE]);
  });
});
