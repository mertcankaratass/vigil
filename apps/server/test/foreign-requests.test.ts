/**
 * Requests of other web sites (#527). The API has no login, so what protects it is where a request comes from. The
 * cases are the issue's: another site's page (`Origin`, `Sec-Fetch-Site`), a foreign name pointed at 127.0.0.1
 * (`Host`), bodies that are not JSON, and a saved LLM key that must never reach an address it was not saved for. They
 * run against a listening server, because only that shows the headers as they arrive.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrorResponse, Settings } from "@vigil/api-types";
import { createApp, type RunningServer, serve } from "../src/api/app.ts";
import { settingsRoutes } from "../src/api/settings.ts";

const KEY = "sk-made-up-for-this-test";
const SAVED = { provider: "openai_compatible", model: "m", base_url: "https://llm.example/v1", api_key: KEY };

let dir: string;
let path: string;
let server: RunningServer;
/** What reached the LLM provider. */
let llmCalls: { url: string; text: string }[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vigil-foreign-"));
  path = join(dir, "vigil.settings.json");
  const llmFetch = async (url: string, init: RequestInit) => {
    llmCalls.push({ url, text: JSON.stringify([Object.fromEntries(new Headers(init.headers)), init.body]) });
    return Response.json({ choices: [{ message: { content: "OK" } }] });
  };
  const writes = (v1: Parameters<ReturnType<typeof settingsRoutes>>[0]) => {
    v1.post("/rebuild", (c) => c.json({ ok: true }));
    v1.delete("/quarters/:quarter", (c) => c.json({ ok: true }));
  };
  server = serve(createApp({ isReady: () => true, routes: [settingsRoutes(path, { llmFetch }), writes] }), 0);
});
afterAll(async () => {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

const send = (method: string, route: string, headers: Record<string, string> = {}, body?: unknown) =>
  fetch(`${server.url}/v1${route}`, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const code = async (r: Response) => ((await r.json()) as ErrorResponse).error.code;
const storedKey = () => (JSON.parse(readFileSync(path, "utf8")) as { llm: { api_key: string | null } }).llm.api_key;

beforeEach(async () => {
  expect((await send("PUT", "/settings", {}, { llm: SAVED })).status).toBe(200);
  llmCalls = [];
});

const ROUTES = [
  ["GET", "/health"],
  ["GET", "/ready"],
  ["GET", "/openapi.json"],
  ["GET", "/settings"],
  ["PUT", "/settings"],
  ["POST", "/settings/llm/test"],
  ["POST", "/rebuild"],
  ["DELETE", "/quarters/2026-2"],
  ["GET", "/no-such-route"],
  // Hono before 4.13.16 skipped middleware for a path with an encoded line break.
  ["GET", "/%0A"],
  ["GET", "/settings%E2%80%A8"],
] as const;
const port = () => server.port;

describe("every route refuses what comes from elsewhere", () => {
  const foreign: [string, () => Record<string, string>][] = [
    ["another host name", () => ({ host: `evil.example:${port()}` })],
    [
      "another host name with its own Origin",
      () => ({ host: `evil.example:${port()}`, origin: `http://evil.example:${port()}` }),
    ],
    ["a name that only starts like a local one", () => ({ host: "localhost.evil.example" })],
    ["another site's Origin", () => ({ origin: "https://evil.example" })],
    ["another local port's Origin", () => ({ origin: "http://127.0.0.1:5000" })],
    ["a sandboxed page", () => ({ origin: "null" })],
    ["another site without Origin (an image, a form)", () => ({ "sec-fetch-site": "cross-site" })],
  ];
  test.each(foreign)("%s", async (_name, headers) => {
    for (const [method, route] of ROUTES) {
      const r = await send(method, route, headers(), method === "PUT" ? { llm: null } : undefined);
      expect([method, route, r.status, await code(r)]).toEqual([method, route, 403, "forbidden"]);
    }
    expect(storedKey()).toBe(KEY);
    expect(llmCalls).toEqual([]);
  });
});

describe("what still works", () => {
  const local: [string, () => Record<string, string>][] = [
    ["a script", () => ({})],
    ["localhost", () => ({ host: `localhost:${port()}` })],
    ["the web container", () => ({ host: "server:8787" })],
    ["a page of the same origin", () => ({ origin: server.url, "sec-fetch-site": "same-origin" })],
    ["an address typed by the user", () => ({ "sec-fetch-site": "none" })],
  ];
  test.each(local)("%s", async (_name, headers) => {
    expect((await send("GET", "/settings", headers())).status).toBe(200);
    expect((await send("PUT", "/settings", headers(), { quarters: ["2026-2"] })).status).toBe(200);
    expect((await send("POST", "/rebuild", headers())).status).toBe(200);
    expect((await send("DELETE", "/quarters/2026-2", headers())).status).toBe(200);
  });
});

test.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"])(
  "a body sent as %s is refused",
  async (type) => {
    const r = await send("PUT", "/settings", { "content-type": type }, JSON.stringify({ llm: null }));
    expect([r.status, await code(r)]).toEqual([400, "invalid_request"]);
    expect(storedKey()).toBe(KEY);
  },
);

test("a body without a type is refused; JSON with a charset is accepted", async () => {
  const bytes = new TextEncoder().encode('{"llm":null}');
  const untyped = await fetch(`${server.url}/v1/settings`, { method: "PUT", body: bytes });
  expect(untyped.status).toBe(400);
  expect(storedKey()).toBe(KEY);
  const typed = await send("PUT", "/settings", { "content-type": "application/json; charset=utf-8" }, { quarters: [] });
  expect(typed.status).toBe(200);
});

describe("the saved key stays with its provider and address", () => {
  const { api_key: _key, ...same } = SAVED;
  const ELSEWHERE = [
    { ...same, base_url: "https://evil.example/v1" },
    { ...same, provider: "ollama", base_url: "https://evil.example" },
    { provider: "anthropic", model: "m", base_url: "https://evil.example" },
  ];

  test("the same address keeps it, also with another model", async () => {
    const r = await send("PUT", "/settings", {}, { llm: { ...same, model: "other" } });
    expect(((await r.json()) as Settings).llm?.api_key_set).toBe(true);
    expect(storedKey()).toBe(KEY);
  });

  test.each(ELSEWHERE)("a changed one clears it: %j", async (llm) => {
    const r = await send("PUT", "/settings", {}, { llm });
    expect(((await r.json()) as Settings).llm?.api_key_set).toBe(false);
    expect(storedKey()).toBeNull();
  });

  test.each(ELSEWHERE)("the connection test never sends it there: %j", async (llm) => {
    await send("POST", "/settings/llm/test", {}, llm);
    for (const call of llmCalls) expect(call.text).not.toContain(KEY);
    expect(storedKey()).toBe(KEY);
  });

  test("the connection test of the saved address does use it", async () => {
    await send("POST", "/settings/llm/test", {}, same);
    expect(llmCalls.map((c) => c.url.startsWith(SAVED.base_url) && c.text.includes(KEY))).toEqual([true]);
  });

  test("a new key sent with the new address is saved", async () => {
    await send("PUT", "/settings", {}, { llm: { ...ELSEWHERE[0], api_key: "sk-new" } });
    expect(storedKey()).toBe("sk-new");
  });
});
