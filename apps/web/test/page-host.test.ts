/** Pages answer only to this computer's names (#527). */
import { expect, test } from "bun:test";
import { proxy } from "../src/proxy.ts";

const open = (host: string, headers: Record<string, string> = {}) =>
  proxy(new Request("http://127.0.0.1:3000/ayarlar", { headers: { host, ...headers } }))?.status;

test("127.0.0.1 and localhost open on any port, also from a link on another site", () => {
  expect(["127.0.0.1:3000", "localhost:3000", "LOCALHOST:8080", "127.0.0.1"].map((h) => open(h))).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(open("127.0.0.1:3000", { "sec-fetch-site": "cross-site", referer: "https://github.com/" })).toBeUndefined();
});

test("a foreign name pointed at this computer gets 403", () => {
  expect(["evil.example:3000", "127.0.0.1.evil.example", "localhost.evil.example"].map((h) => open(h))).toEqual([
    403, 403, 403,
  ]);
});
