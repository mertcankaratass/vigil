/**
 * docker-compose.yml: localhost ports, one data volume (#262, decision 0008).
 * Checks that the local release publishes the web app on 127.0.0.1 only, never on 0.0.0.0 or IPv6, and the server's
 * port not at all (#527).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const composePath = join(import.meta.dir, "../../../docker-compose.yml");
const content = readFileSync(composePath, "utf-8");

describe("docker-compose.yml", () => {
  test("services are defined with graceful shutdown and internal api url", () => {
    expect(content).toContain("server:");
    expect(content).toContain("web:");
    expect(content).toContain("stop_grace_period: 40s");
    expect(content).toContain("VIGIL_API_URL=http://server:8787");
  });

  test("ports are strictly bound to 127.0.0.1 and not accessible from outside", () => {
    // Review requirement (#262): ports only on 127.0.0.1, not reachable on IPv6 or external addresses.
    expect(content).toContain('"127.0.0.1:3000:3000"');
    // Every published port of the file: the web app's, and not the server's.
    expect(content.match(/-\s*["']?[\d.:[\]]*:\d+["']?\s*$/gm)?.map((m) => m.trim())).toEqual([
      '- "127.0.0.1:3000:3000"',
    ]);
    expect(content).not.toMatch(/-\s*["']?3000:3000["']?/);
  });

  test("one named data volume is used", () => {
    expect(content).toContain("vigil-data:/data");
    expect(content).toContain("vigil-data:");
  });

  test("web depends on server being healthy", () => {
    expect(content).toContain("condition: service_healthy");
  });
});
