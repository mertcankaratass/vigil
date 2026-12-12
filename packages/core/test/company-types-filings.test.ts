/**
 * The company-types entries for CMSAN, MILKS and TARFN (#402) checked against the filings they cite, apart from their
 * author (CONTRIBUTING rule 5).
 *
 * The entries say each company is `real_sector` because its 2026/2 general-template filing reports commercial revenue,
 * cost of sales and gross profit, and leaves the finance-sector rows empty. The values below are the visible cells
 * (decision 0005) of the raw KAP files, read by hand from the HTML, not from the parser. All three file in TL, and only
 * the cumulative columns (col-4 = 6M 2026, col-5 = 6M 2025) are filled:
 *
 * | File | Role | Row 3 Hasılat | Row 4 Satışların Maliyeti | Row 5 Brüt kâr | Rows 6, 17 (finance sector) |
 * |---|---|---:|---:|---:|---|
 * | CMSAN_1664840 | 310000 | 5,772,606,204 | −5,126,544,236 | 646,061,968 | empty |
 * | MILKS_1683354 | 310003 | 2,890,609,078 | −2,204,652,764 | 685,956,314 | empty |
 * | TARFN_1652722 | 310000 | 1,863,446,058 | −1,433,095,722 | 430,350,336 | empty |
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  canonicalFact,
  defaultRowMaps,
  isRealSectorFiling,
  loadCompanyTypes,
  type ParsedFiling,
  parseKapXls,
  resolveRows,
} from "../src/index.ts";
import { CONFIG, rawFile } from "./helpers.ts";

const FILINGS = [
  {
    ticker: "CMSAN",
    disclosure: 1664840,
    role: "310000",
    revenue: 5_772_606_204n,
    cost_of_sales: -5_126_544_236n,
    gross_profit: 646_061_968n,
  },
  {
    ticker: "MILKS",
    disclosure: 1683354,
    role: "310003",
    revenue: 2_890_609_078n,
    cost_of_sales: -2_204_652_764n,
    gross_profit: 685_956_314n,
  },
  {
    ticker: "TARFN",
    disclosure: 1652722,
    role: "310000",
    revenue: 1_863_446_058n,
    cost_of_sales: -1_433_095_722n,
    gross_profit: 430_350_336n,
  },
] as const;

const types = loadCompanyTypes();
const entryOf = (ticker: string) => [...types.values()].find((e) => e.ticker === ticker);

describe("company-types entries for CMSAN, MILKS and TARFN (#402)", () => {
  for (const f of FILINGS) {
    test(`${f.ticker} is real_sector and cites disclosure ${f.disclosure}`, () => {
      const e = entryOf(f.ticker);
      expect(e?.type).toBe("real_sector");
      expect(e?.activity).toBeNull();
      expect(e?.reason).toContain(String(f.disclosure));
      expect(e?.source).toContain(`https://www.kap.org.tr/tr/Bildirim/${f.disclosure}`);
    });
  }
});

for (const f of FILINGS) {
  const name = `${f.ticker}_${f.disclosure}_2026_2.xls`;
  const path = rawFile("2026_2", name);

  describe.skipIf(path === null)(`${name} supports the real_sector entry`, () => {
    // Read inside the tests: the describe body runs even when the block is skipped, and the file may be missing.
    let parsed: { filing: ParsedFiling; rows: ReturnType<typeof resolveRows> } | undefined;
    const load = () => {
      if (parsed === undefined) {
        const filing = parseKapXls(readFileSync(path as string), name);
        parsed = { filing, rows: resolveRows(filing, defaultRowMaps()) };
      }
      return parsed;
    };
    const cell = (item: string) => {
      const { filing, rows } = load();
      return canonicalFact(filing, rows, item, "col-order-class-4", [f.role]);
    };

    test("is a general-template filing", () => {
      const { filing } = load();
      expect(filing.template_family).toBe("general");
      expect(filing.role_codes).toContain(f.role);
    });

    test("reports commercial revenue, cost of sales and gross profit as read by hand", () => {
      expect(cell("revenue")?.normalized_value_tl).toBe(f.revenue);
      expect(cell("cost_of_sales")?.normalized_value_tl).toBe(f.cost_of_sales);
      expect(cell("gross_profit_commercial")?.normalized_value_tl).toBe(f.gross_profit);
      expect(f.revenue + f.cost_of_sales).toBe(f.gross_profit);
    });

    test("leaves the finance-sector revenue and cost rows empty", () => {
      for (const item of ["finance_sector_revenue", "finance_sector_cost"]) {
        const v = cell(item)?.normalized_value_tl;
        expect(v === undefined || v === 0n).toBe(true);
      }
    });

    test("passes the real-sector check with its company-types entry", () => {
      const e = entryOf(f.ticker);
      expect(e).toBeDefined();
      expect(
        isRealSectorFiling(load().filing, CONFIG, { source: "company_types", type: e?.type ?? "financial" }),
      ).toEqual([true, "real_sector"]);
    });
  });
}
