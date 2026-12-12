/**
 * Formatting basis points that are not whole numbers (#259, #467), tested apart from the author of the fix
 * (CONTRIBUTING rule 5). The server can send a fractional `bps` value (#473); the web app rounds it for display and
 * never throws.
 *
 * KATMR 2026/2: the metrics API sends the gross margin change unrounded,
 * (189,492,068 / 879,599,263 − 330,145,727 / 694,991,758) × 10,000 = −2,596.05457859836, while the S1 finding stores
 * the rounded −2,596 bps (docs/VIGIL.md §7: "−2.596 baz puan"). Both must read the same on screen.
 */
import { describe, expect, test } from "bun:test";
import type { Value } from "@vigil/api-types";
import { formatValue } from "../src/lib/values.ts";

const bps = (value: string): Value => ({ status: "ok", value, unit: "bps" }) as Value;

describe("fractional basis points", () => {
  test("the KATMR metric and the KATMR S1 finding show the same change", () => {
    const metric = (189_492_068 / 879_599_263 - 330_145_727 / 694_991_758) * 10_000;
    expect(metric).toBeCloseTo(-2596.0546, 4);
    expect(formatValue(bps(String(metric)))).toBe("-25,96 yüzde puan");
    expect(formatValue(bps(String(metric)))).toBe(formatValue(bps("-2596")));
  });

  test("a fraction is rounded to the nearest whole basis point", () => {
    expect(formatValue(bps("1234.4"))).toBe("12,34 yüzde puan");
    expect(formatValue(bps("1234.6"))).toBe("12,35 yüzde puan");
    expect(formatValue(bps("-1234.6"))).toBe("-12,35 yüzde puan");
    expect(formatValue(bps("-0.4"))).toBe("0 yüzde puan");
  });

  test("whole numbers keep their exact value, however large", () => {
    expect(formatValue(bps("12345678901234567890"))).toBe("123.456.789.012.345.678,9 yüzde puan");
    expect(formatValue(bps("0"))).toBe("0 yüzde puan");
  });

  test("other numeric spellings are read as numbers", () => {
    expect(formatValue(bps(" -2596 "))).toBe("-25,96 yüzde puan");
    expect(formatValue(bps("1e3"))).toBe("10 yüzde puan");
  });

  test("text that is not a finite number is shown as sent, never as a number and never thrown", () => {
    for (const raw of ["", "abc", "NaN", "Infinity", "-Infinity"]) {
      expect(() => formatValue(bps(raw))).not.toThrow();
      expect(formatValue(bps(raw))).toBe(raw);
    }
  });
});
