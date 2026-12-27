/**
 * Metrics of reports in older templates (#522). The cash flow statement of 2023/4, and of part of the 2024/1 reports,
 * numbers its lines differently from today's: total capital expenditure is row 131, and row 133 is only its intangible
 * part. The expected values are worked out by hand from the raw cells, in thousand TL:
 *
 *   ASELS 2023/4 (1262825): operating cash flow 8,374,864; capital expenditure −12,447,567 (property, plant and
 *   equipment −5,292,094, intangibles −7,155,473); depreciation and amortization 3,402,164
 *     free cash flow = 8,374,864 − 12,447,567 = −4,072,703
 *
 *   FROTO 2024/1 (1289787): operating cash flow 10,739,243; capital expenditure −4,745,624 (−3,953,987 and −791,637);
 *   depreciation and amortization 2,107,606
 *     free cash flow = 10,739,243 − 4,745,624 = 5,993,619
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseKapXls } from "@vigil/core";
import { rawFile } from "../../../packages/core/test/helpers.ts";
import { close, connect, type Database, loadFiling } from "../src/db.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";

const ASELS = rawFile("2023_4", "ASELS_1262825_2023_4.xls");
const FROTO = rawFile("2024_1", "FROTO_1289787_2024_1.xls");

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
});
afterEach(() => close(db));

async function cumulative(path: string | null, id: number, code: string) {
  await loadFiling(db, parseKapXls(readFileSync(path as string), basename(path as string)));
  await refreshMetrics(db, id);
  return (await readMetrics(db, id)).find((m) => m.metric_code === code && m.period_type === "cumulative");
}

describe.skipIf(ASELS === null || FROTO === null)("capital expenditure in older templates (raw files)", () => {
  test("ASELS 2023/4: free cash flow uses total capital expenditure, read from row 131", async () => {
    const fcf = await cumulative(ASELS, 1_262_825, "fcf");
    expect(fcf?.value).toBe("-4072703000");
    expect((fcf?.inputs as Record<string, unknown>[]).map((i) => [i.input_code, i.value, i.source_row_id])).toEqual([
      ["cfo", "8374864000", "general_role_520003-row-2"],
      ["capex", "-12447567000", "general_role_520003-row-131"],
    ]);
  });

  test("ASELS 2023/4: capital expenditure over depreciation", async () => {
    const ratio = await cumulative(ASELS, 1_262_825, "capex_to_d_and_a");
    expect(Number(ratio?.value)).toBeCloseTo(12_447_567 / 3_402_164, 10);
  });

  test("FROTO 2024/1", async () => {
    expect((await cumulative(FROTO, 1_289_787, "fcf"))?.value).toBe("5993619000");
  });
});
