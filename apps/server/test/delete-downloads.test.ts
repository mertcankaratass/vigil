/**
 * Deleting the downloaded files once they are in the archive (#534, #565), tested apart from its author (CONTRIBUTING
 * rule 5). Two things must hold: nothing is deleted that the archive does not have or that is not the server's own, and
 * nothing stays once a quarter is stored. KAP is fake and the zips synthetic; each test compares the whole folder.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import { dirname, join, relative } from "node:path";
import { close, connect } from "../src/db.ts";
import { deleteDownloads } from "../src/downloader.ts";
import { KapClient } from "../src/kap.ts";
import {
  chooseQuarters,
  deleteFinishedDownloads,
  quarterDownloads,
  runQuarterDownloads,
} from "../src/quarter-downloads.ts";
import { quarterDiskUsage, removeQuarter } from "../src/quarter-storage.ts";
import { filesByQuarter, readRawFile, storeRawFile } from "../src/raw-files.ts";
import { reconcileQuarter } from "../src/reconcile.ts";
import { startServer, type VigilServer } from "../src/server.ts";
import { migrateStore } from "../src/store-schema.ts";
import { memoryStore, openStore, type Store } from "../src/zova.ts";
import { makeZip } from "./fixtures/zip.ts";

const A = "KATMR_1651411_2026_2.xls";
const B = "RUBNS_1651540_2026_2.xls";
const C = "THYAO_1651692_2026_2.xls";
const FILES = { [A]: "<html>A</html>", [B]: "<html>B</html>", [C]: "<html>C</html>" };
const Q2 = { year: 2026, quarter: 2 };
const NOW = new Date("2026-11-01T08:00:00Z");

let root: string;
let dir: string; // the download folder
let store: Store;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vigil-delete-"));
  dir = join(root, "downloads");
  store = memoryStore();
  migrateStore(store);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, content = "x") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
/** Every file below `base` with its content, by its path with forward slashes. */
function tree(base: string): Record<string, string> {
  if (!existsSync(base)) return {};
  const out: Record<string, string> = {};
  for (const name of readdirSync(base, { recursive: true }) as string[]) {
    const path = join(base, name);
    if (statSync(path).isFile()) out[relative(base, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return out;
}
const paths = (base: string) => Object.keys(tree(base)).sort();

/** A KAP that serves `zip` for every bulk download and is unreachable otherwise. */
const kapWith = (zip: () => Uint8Array) =>
  new KapClient({
    transport: async (url) => {
      if (!url.includes("/financialTable/download/")) throw new Error("network down");
      return new Response(new Uint8Array(zip()));
    },
    sleep: async () => {},
  });
const complete = (files: Record<string, string> = FILES) => kapWith(() => makeZip(files));
/** The zip of A, B and C, cut off in the middle of C. */
const cutOff = () =>
  kapWith(() => {
    const whole = makeZip(FILES);
    return whole.subarray(0, whole.indexOf(C) + C.length + 3);
  });

/** The store, but the copy of `content` reads back as something else, or not at all. */
function damaged(content: string, read: () => Uint8Array): Store {
  const id = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  return { ...store, getObject: (object) => (object === id ? read() : store.getObject(object)) };
}
const archived = (q = Q2) =>
  Object.fromEntries(
    filesByQuarter(store, q.year, q.quarter).map((f) => [f.file_name, new TextDecoder().decode(readRawFile(store, f))]),
  );

describe("deleteDownloads", () => {
  test("deletes the folder, the zip and the unfinished zip of the selected quarter, nothing else", () => {
    put(join(dir, "2026_2", A));
    put(join(dir, "2026_2.zip"));
    put(join(dir, "2026_2.zip.part"));
    const others = [
      "2026_1/KATMR_1_2026_1.xls",
      "2026_1.zip",
      "2026_2 kopya/x.xls",
      "2026_2.zip.bak",
      "2026_20/x.xls",
      "2026_5.zip",
      "12026_2.zip",
      "notlar/2026_2/x.xls",
      "readme.txt",
    ];
    for (const name of others) put(join(dir, name), name);

    const r = deleteDownloads(dir, (year, quarter) => year === 2026 && quarter === 2);
    expect(r.deleted.sort()).toEqual(["2026_2", "2026_2.zip", "2026_2.zip.part"].map((n) => join(dir, n)));
    expect(r.left).toEqual([]);
    expect(tree(dir)).toEqual(Object.fromEntries(others.map((n) => [n, n])));
  });

  test("a folder that does not exist is nothing to do", () => {
    expect(deleteDownloads(dir, () => true)).toEqual({ deleted: [], left: [] });
    expect(existsSync(dir)).toBe(false);
  });

  test("a download folder that is itself a link is left alone", () => {
    const mine = join(root, "mine");
    put(join(mine, "2026_2", A), "mine");
    symlinkSync(mine, dir, "junction");
    expect(deleteDownloads(dir, () => true)).toEqual({ deleted: [], left: [] });
    expect(tree(mine)).toEqual({ [`2026_2/${A}`]: "mine" });
  });

  test("a link inside it is removed, never what it points to", () => {
    const mine = join(root, "mine");
    put(join(mine, A), "mine");
    mkdirSync(join(dir, "2026_1"), { recursive: true });
    symlinkSync(mine, join(dir, "2026_2"), "junction");
    symlinkSync(mine, join(dir, "2026_1", "deeper"), "junction");
    deleteDownloads(dir, () => true);
    expect(readdirSync(dir)).toEqual([]);
    expect(tree(mine)).toEqual({ [A]: "mine" });
  });

  // Windows has no read-only folders, and root may delete anything.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "what cannot be deleted is reported, and the rest still goes",
    () => {
      put(join(dir, "2026_1", A));
      put(join(dir, "2026_2", A));
      chmodSync(join(dir, "2026_1"), 0o555);
      try {
        const r = deleteDownloads(dir, () => true);
        expect(r).toEqual({ deleted: [join(dir, "2026_2")], left: [join(dir, "2026_1")] });
        expect(paths(dir)).toEqual([`2026_1/${A}`]);
      } finally {
        chmodSync(join(dir, "2026_1"), 0o755);
      }
    },
  );
});

describe("the first download", () => {
  const run = (kap: KapClient, s: Store = store, temporary = true) => {
    chooseQuarters(s, [Q2], NOW);
    return runQuarterDownloads(s, { kap, rawDir: dir, temporary, retries: 2, sleep: async () => {}, now: () => NOW });
  };
  const ALL = ["2026_2.zip", `2026_2/${A}`, `2026_2/${B}`, `2026_2/${C}`];

  test("a complete zip: every file is in the archive and the folder is empty", async () => {
    const [q] = await run(complete());
    expect(q).toMatchObject({ status: "done", files_stored: 3, files_failed: 0 });
    expect(archived()).toEqual(FILES);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("files stored before are compared too, then deleted", async () => {
    await run(complete(), store, false);
    expect(paths(dir)).toEqual(ALL); // not the server's own folder: they stay
    store.run("UPDATE quarter_downloads SET status = 'pending'");
    const [q] = await run(complete());
    expect(q).toMatchObject({ status: "done", files_skipped: 3, files_failed: 0 });
    expect(readdirSync(dir)).toEqual([]);
  });

  test.each([
    ["differs", () => new TextEncoder().encode("<html>b</html>")],
    [
      "cannot be read",
      () => {
        throw new Error("checksum mismatch");
      },
    ],
  ])("a copy in the archive that %s: no file is deleted", async (_what, read) => {
    const [q] = await run(complete(), damaged(FILES[B] as string, read));
    expect(q).toMatchObject({ status: "incomplete", files_failed: 1 });
    expect(q?.error).toContain(B);
    expect(paths(dir)).toEqual(ALL);
  });

  test("the copy of a file stored before differs: no file is deleted", async () => {
    await run(complete(), store, false);
    store.run("UPDATE quarter_downloads SET status = 'pending'");
    const [q] = await run(
      complete(),
      damaged(FILES[B] as string, () => new Uint8Array()),
    );
    expect(q).toMatchObject({ status: "incomplete", files_failed: 1 });
    expect(paths(dir)).toEqual(ALL);
  });

  test("a file that cannot be stored keeps all of them, until a later zip is stored whole", async () => {
    await run(complete({ ...FILES, "bilinmeyen.xls": "?" }));
    expect(quarterDownloads(store)[0]).toMatchObject({ status: "incomplete", files_stored: 3, files_failed: 1 });
    expect(paths(dir)).toEqual([...ALL, "2026_2/bilinmeyen.xls"]);
    // The folder still has the file, so a cut-off zip does not delete it.
    await run(cutOff());
    expect(paths(dir)).toContain("2026_2/bilinmeyen.xls");
  });

  test("an error of the archive keeps the files", async () => {
    const broken: Store = {
      ...store,
      transaction: (fn) =>
        store.transaction((s) =>
          fn({
            ...s,
            putObject: (bytes) => {
              if (new TextDecoder().decode(bytes) === FILES[B]) throw new Error("disk full");
              return s.putObject(bytes);
            },
          }),
        ),
    };
    await run(complete(), broken).catch(() => {});
    expect(Object.keys(archived())).toEqual([A]);
    expect(paths(dir)).toEqual(ALL);
  });

  test("a stop before the status is written keeps the files", async () => {
    const stopped: Store = {
      ...store,
      run: (sql, params) => {
        if (/UPDATE quarter_downloads/.test(sql) && params?.includes("done")) throw new Error("stopped");
        return store.run(sql, params);
      },
    };
    await expect(run(complete(), stopped)).rejects.toThrow("stopped");
    expect(paths(dir)).toEqual(ALL);
  });

  test("a cut-off zip: what was read from it is stored and deleted", async () => {
    const [q] = await run(cutOff());
    expect(q).toMatchObject({ status: "incomplete", files_stored: 2, files_lost: 1 });
    expect(archived()).toEqual({ [A]: FILES[A], [B]: FILES[B] });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("files an earlier attempt left stay after a cut-off zip and go after a complete one", async () => {
    put(join(dir, "2026_2", C), "left by an earlier attempt");
    await run(cutOff());
    expect(tree(dir)[`2026_2/${C}`]).toBe("left by an earlier attempt");
    const [q] = await run(complete());
    expect(q?.status).toBe("done");
    expect(archived()).toEqual(FILES);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a file KAP's complete zip no longer has goes too", async () => {
    put(join(dir, "2026_2", "ESKI_1651000_2026_2.xls"), "left by an earlier attempt");
    await run(complete());
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a download without any file deletes nothing", async () => {
    put(join(dir, "2026_2", C), "left by an earlier attempt");
    const [q] = await run(kapWith(() => new Uint8Array()));
    expect(q?.status).toBe("failed");
    expect(tree(dir)[`2026_2/${C}`]).toBe("left by an earlier attempt");
  });

  test("another quarter's files and other files in the folder stay", async () => {
    put(join(dir, "2026_1", "KATMR_1_2026_1.xls"));
    put(join(dir, "notlar.txt"));
    await run(complete());
    expect(paths(dir)).toEqual(["2026_1/KATMR_1_2026_1.xls", "notlar.txt"]);
  });
});

test("after a stop: files of done and no longer chosen quarters go, those of every other status stay", () => {
  const statuses = ["done", "pending", "running", "incomplete", "failed"];
  chooseQuarters(
    store,
    statuses.map((_, i) => ({ year: 2020 + i, quarter: 4 })),
    NOW,
  );
  statuses.forEach((status, i) => {
    store.run("UPDATE quarter_downloads SET status = ?1 WHERE year = ?2", [status, 2020 + i]);
  });
  for (let year = 2020; year <= 2025; year++) put(join(dir, `${year}_4`, "x.xls")); // 2025/4 was never chosen
  put(join(dir, "2020_3.zip")); // the same year as the done quarter, never chosen
  put(join(dir, "2021_3.zip")); // the same year as a pending one, never chosen
  deleteFinishedDownloads(store, dir);
  expect(paths(dir)).toEqual(["2021_4/x.xls", "2022_4/x.xls", "2023_4/x.xls", "2024_4/x.xls"]);
});

describe("the daily reconciliation", () => {
  const run = (kap: KapClient, s: Store = store, temporary: boolean | undefined = true) =>
    reconcileQuarter(s, 2026, 2, { kap, rawDir: dir, temporary, retries: 2, sleep: async () => {}, now: () => NOW });
  const collected = (name: string, content: string) =>
    storeRawFile(store, new TextEncoder().encode(content), {
      fileName: name,
      sourceUrl: "https://www.kap.org.tr/company-download",
      downloadedAt: new Date("2026-08-18T08:00:00Z"),
    });

  test("the missing files are stored and the folder is empty, though the bulk bytes of a stored one differ", async () => {
    collected(A, "<html>A  </html>"); // the company download has other whitespace
    const r = await run(complete());
    expect(r).toMatchObject({ already_stored: 1, failed: [], error: null });
    expect(r.stored.map((s) => s.file_name).sort()).toEqual([B, C]);
    expect(archived()).toEqual({ ...FILES, [A]: "<html>A  </html>" });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a copy that differs is reported as failed, not as stored, and the files stay", async () => {
    const r = await run(
      complete(),
      damaged(FILES[B] as string, () => new Uint8Array()),
    );
    expect(r.failed.map((f) => f.file)).toEqual([B]);
    expect(r.stored.map((s) => s.file_name).sort()).toEqual([A, C]);
    expect(paths(dir)).toEqual(["2026_2.zip", `2026_2/${A}`, `2026_2/${B}`, `2026_2/${C}`]);
  });

  test("a file name that cannot be read keeps the files", async () => {
    await run(complete({ ...FILES, "bilinmeyen.xls": "?" }));
    expect(paths(dir)).toContain("2026_2/bilinmeyen.xls");
  });

  test("a cut-off zip deletes what it gave, but not what an earlier run left", async () => {
    await run(cutOff());
    expect(readdirSync(dir)).toEqual([]);
    put(join(dir, "2026_2", C), "left");
    await run(cutOff());
    expect(tree(dir)[`2026_2/${C}`]).toBe("left");
  });

  test("without `temporary` the files stay", async () => {
    await reconcileQuarter(store, 2026, 2, { kap: complete(), rawDir: dir, now: () => NOW });
    expect(paths(dir)).toHaveLength(4);
  });
});

test("removing a quarter deletes what its download left, and the sizes count it", async () => {
  storeRawFile(store, new TextEncoder().encode("12345"), { fileName: A, sourceUrl: "x", downloadedAt: NOW });
  put(join(dir, "2026_2", B), "1234567");
  put(join(dir, "2026_2.zip"), "123");
  put(join(dir, "2026_1", "KATMR_1_2026_1.xls"), "other");
  const db = await connect(":memory:");
  try {
    const usage = await quarterDiskUsage(store, db, { downloadsDir: dir, freeBytes: () => null });
    expect(usage.quarters).toMatchObject([{ quarter: "2026-2", size_bytes: 5 + 7 + 3 }]);
    const r = await removeQuarter(store, db, Q2, { downloadsDir: dir });
    expect(r).toMatchObject({ removed_files: 1, freed_bytes: 5 + 7 + 3 });
    expect(paths(dir)).toEqual(["2026_1/KATMR_1_2026_1.xls"]);
  } finally {
    close(db);
  }
});

describe("the server", () => {
  let server: VigilServer | null = null;
  afterEach(async () => {
    await server?.stop({ timeoutMs: 5_000 });
    server = null;
  });
  const data = () => join(root, "data");
  const logs: string[] = [];
  const start = async (collect: boolean, kap?: KapClient) => {
    logs.length = 0;
    server = await startServer({
      dataDir: data(),
      port: 0,
      collect,
      kap,
      log: (_level, message) => logs.push(message),
      schedule: () => () => {},
    });
    return server;
  };
  /** Prepare the archive in the data folder as an earlier run of the server left it. */
  function earlier(prepare: (s: Store) => void) {
    const s = openStore(data());
    migrateStore(s);
    prepare(s);
    s.close();
  }
  async function until(what: () => boolean) {
    for (let i = 0; i < 500 && !what(); i++) await Bun.sleep(10);
    expect(what()).toBe(true);
  }

  test("downloads and reconciles without touching the files of `bun run download` in data/raw", async () => {
    const own = { [`2026_2/${A}`]: "developer's", "2026_2.zip": "developer's zip", "2026_2.zip.part": "part" };
    for (const [name, content] of Object.entries(own)) put(join(data(), "raw", name), content);
    earlier((s) => {
      chooseQuarters(s, [Q2], NOW);
      // A recent report, so that its quarter is reconciled.
      s.run(
        `INSERT INTO seen_disclosures (disclosure_id, disclosure_oid, mkk_member_oid, stock_codes, year, quarter,
           published_at, seen_at, handled_at, outcome)
         VALUES (1, 'oid', 'oid-company', '["TST"]', 2026, 2, ?1, ?1, ?1, 'stored')`,
        [new Date().toISOString().slice(0, 19)],
      );
    });
    const s = await start(true, complete());
    await until(() => logs.includes("quarter reconciled") && quarterDownloads(s.store)[0]?.status === "done");
    await until(() => paths(join(data(), "incoming")).length === 0);
    expect(filesByQuarter(s.store, 2026, 2).map((f) => f.file_name)).toEqual([A, B, C]);
    expect(tree(join(data(), "raw"))).toEqual(own);
  });

  test("at start, deletes what a stop left of finished downloads and of reconciliations, not of an unfinished one", async () => {
    earlier((s) => {
      chooseQuarters(s, [Q2, { year: 2026, quarter: 1 }], NOW);
      s.run("UPDATE quarter_downloads SET status = 'done' WHERE quarter = 2");
    });
    const incoming = join(data(), "incoming");
    put(join(incoming, "downloads", "2026_2", A));
    put(join(incoming, "downloads", "2026_2.zip"));
    put(join(incoming, "downloads", "2026_1", "KATMR_1_2026_1.xls"));
    put(join(incoming, "reconcile", "2026_1", "KATMR_1_2026_1.xls"));
    put(join(data(), "raw", "2026_2", A));
    await start(false);
    expect(paths(incoming)).toEqual(["downloads/2026_1/KATMR_1_2026_1.xls"]);
    expect(paths(join(data(), "raw"))).toEqual([`2026_2/${A}`]);
  });
});

describe("the commands keep their files", () => {
  test.each(["download", "reconcile"])("bun run %s", async (command) => {
    const zip = join(root, "kap.zip");
    writeFileSync(zip, makeZip(FILES));
    const preload = join(root, "kap.ts");
    writeFileSync(
      preload,
      `globalThis.fetch = (async () => new Response(Bun.file(${JSON.stringify(zip)}))) as unknown as typeof fetch;`,
    );
    const cli = join(import.meta.dir, "..", "src", "cli", `${command}.ts`);
    const p = Bun.spawn([process.execPath, "--preload", preload, cli, "2026", "2", dir, join(root, "data")], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
    expect({ code: await p.exited, output }).toMatchObject({ code: 0 });
    expect(paths(dir)).toEqual(["2026_2.zip", `2026_2/${A}`, `2026_2/${B}`, `2026_2/${C}`]);
    const s = openStore(join(root, "data"));
    try {
      expect(filesByQuarter(s, 2026, 2)).toHaveLength(3);
    } finally {
      s.close();
    }
  });
});
