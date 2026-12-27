/**
 * S2, profit–cash divergence (#67, decision 0018): the accrual ratio over the last twelve months,
 * (TTM net profit − TTM operating cash flow) / average total assets, at least 7.5%, with a revenue floor.
 *
 * Expected values are worked out by hand, not with the code under test. The factor is TÜİK's CPI,
 * June 2026 / December 2025 = 129.99 / 110.386963. Cells in TL, read by hand from the raw files:
 *
 * | | 6M 2026 | 6M 2025 | FY 2025 | FY 2025 × CPI | TTM |
 * |---|---:|---:|---:|---:|---:|
 * | KATMR profit | 318,664,612 | 572,511,402 | 661,829,541 | 779,360,349 | 525,513,559 |
 * | KATMR cash flow | −40,878,967 | −957,022,643 | −1,313,583,537 | −1,546,855,891 | −630,712,215 |
 * | PATEK profit | −1,641,703,708 | 323,918,372 | 1,112,781,052 | 1,310,393,954 | −655,228,126 |
 * | PATEK cash flow | −1,344,241,456 | 1,609,770,322 | 89,791,391 | 105,736,969 | −2,848,274,809 |
 *
 * KATMR: 1,156,225,774 / ((14,795,418,421 + 16,069,085,451) / 2) = 7.4923%, just under the threshold, as decision 0018
 * says (7.49%, profit 525.5, cash flow −630.7 mn TL). PATEK, which 0018 names as a loss-making company that must be
 * included: 2,193,046,683 / ((9,577,371,733 + 11,411,164,556) / 2) = 20.8976%.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { VigilConfig } from "../src/config.ts";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import type { Step } from "../src/provenance.ts";
import { detectCashProfitQualityDivergence, type FindingContext, ttmAccrualRatio } from "../src/signals.ts";
import {
  accrualCase,
  CONFIG,
  cpiSeries,
  fact,
  filing,
  katmrFromGolden,
  MANUFACTURING,
  NO_YEAR_END,
  periodFromLabel,
  rawFile,
} from "./helpers.ts";

const TUIK = cpiSeries({ "2025-12": "110.386963", "2026-06": "129.99" });
const withS2 = (s2: Partial<VigilConfig["s2_profit_cash"]>): VigilConfig => ({
  ...CONFIG,
  s2_profit_cash: { ...CONFIG.s2_profit_cash, ...s2 },
});
const detect = (c: { filing: ParsedFiling; context: FindingContext }, config = CONFIG) =>
  detectCashProfitQualityDivergence(c.filing, config, MANUFACTURING, c.context);
const mn = (v: number) => BigInt(v) * 1_000_000n;

/** Redo every formula step from the steps before it; returns the values by id. */
function redo(steps: readonly Step[]): Record<string, number> {
  const values: Record<string, number> = {};
  for (const s of steps) {
    if ("value" in s) {
      values[s.id] = Number(s.value.value);
      continue;
    }
    const expr = s.formula.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (id) => {
      if (!(id in values)) throw new Error(`${s.id} uses ${id}, which no earlier step gives`);
      return `(${values[id]})`;
    });
    const result = Function(`"use strict"; return (${expr});`)() as number;
    expect(`${s.id} ${result.toFixed(s.result.split(".")[1]?.length ?? 0).replace(/^-0$/, "0")}`).toBe(
      `${s.id} ${s.result}`,
    );
    values[s.id] = Number(s.result);
  }
  return values;
}

/** KATMR's 2025 year-end report, with the two cells S2 reads from it. */
function katmrYearEnd(): ParsedFiling {
  const label = "Cari Dönem 01.01.2025 - 31.12.2025";
  const cell = (role_code: string, row: number, label_tr: string, value: bigint) =>
    fact({
      company_code: "KATMR",
      disclosure_id: 1557851,
      role_code,
      row_id: `general_role_${role_code}-row-${row}`,
      label_tr,
      raw_value: value,
      normalized_value_tl: value,
      period_label: label,
      ...periodFromLabel(label),
    });
  return filing({
    company_code: "KATMR",
    disclosure_id: 1557851,
    year: 2025,
    quarter: 4,
    facts: [
      cell("310003", 59, "DÖNEM KARI (ZARARI)", 661_829_541n),
      cell("520003", 2, "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", -1_313_583_537n),
    ],
  });
}

describe("KATMR 2026/2", () => {
  const katmr = { filing: katmrFromGolden(), context: { priorYearEnd: katmrYearEnd(), cpi: TUIK } };

  test("the ratio is 7.49%, so there is no finding at the decided 7.5%", () => {
    expect(CONFIG.s2_profit_cash).toEqual({ min_accrual_ratio: 0.075, min_revenue_ytd_tl: 100_000_000n });
    const r = ttmAccrualRatio(katmr.filing, katmr.context);
    if (r.status !== "ok") throw new Error("expected a ratio");
    expect(r.value.netProfit.ttm).toEqual({ status: "ok", value: 525_513_559n });
    expect(r.value.operatingCashFlow.ttm).toEqual({ status: "ok", value: -630_712_215n });
    expect(r.value.accruals).toBe(1_156_225_774n);
    expect(r.value.ratio).toBeCloseTo(0.0749227, 7);
    expect(detect(katmr)).toBeNull();
  });

  test("a threshold just under the ratio finds it", () => {
    expect(detect(katmr, withS2({ min_accrual_ratio: 0.0749 }))?.summary_metrics).toMatchObject({
      net_profit_ttm_tl: 525_513_559n,
      operating_cash_flow_ttm_tl: -630_712_215n,
      profit_minus_ocf_ttm_tl: 1_156_225_774n,
      accrual_ratio: 0.074923,
    });
  });
});

const PATEK = ["PATEK_1652784_2026_2.xls", "PATEK_1562239_2025_4.xls"] as const;
const paths = [rawFile("2026_2", PATEK[0]), rawFile("2025_4", PATEK[1])];
describe.skipIf(paths.includes(null))("PATEK 2026/2 (raw files): a loss with a larger cash outflow", () => {
  const load = () => ({
    filing: parseKapXls(readFileSync(paths[0] as string), PATEK[0]),
    context: { priorYearEnd: parseKapXls(readFileSync(paths[1] as string), PATEK[1]), cpi: TUIK },
  });

  test("is a finding, sized by the gap and ranked by the ratio", () => {
    const s = detect(load());
    expect(s?.summary_metrics).toMatchObject({
      net_profit_ttm_tl: -655_228_126n,
      operating_cash_flow_ttm_tl: -2_848_274_809n,
      profit_minus_ocf_ttm_tl: 2_193_046_683n,
      accrual_ratio: 0.208976,
    });
    expect(s?.severity_rank_score).toBe(20.8976);
  });

  test("every step can be redone from the steps before it, and the filed bridge closes", () => {
    const values = redo(detect(load())?.calculation.steps ?? []);
    expect(values.accrual_ratio).toBe(0.208976);
    expect(values.bridge_unexplained_ytd).toBe(0);
    // Over twelve months each line is rounded to whole TL after the CPI factor.
    expect(Math.abs(values.bridge_unexplained_ttm as number)).toBeLessThanOrEqual(5);
  });
});

describe("the rule, on amounts worked out by hand (CPI factor 125 / 100)", () => {
  // Profit 250 + 400 × 1.25 − 100 = 650; cash flow −150 + 80 × 1.25 − 50 = −100; 750 / 950 = 78.95%.
  const base = {
    profit: [mn(250), mn(100), mn(400)],
    cash: [mn(-150), mn(50), mn(80)],
    assets: [mn(1000), mn(900)],
  } satisfies Parameters<typeof accrualCase>[0];

  test("the twelve months, the gap and the ratio", () => {
    const s = detect(accrualCase(base));
    expect(s?.summary_metrics).toMatchObject({
      net_profit_ttm_tl: mn(650),
      operating_cash_flow_ttm_tl: mn(-100),
      profit_minus_ocf_ttm_tl: mn(750),
      accrual_ratio: 0.789474,
    });
    expect(redo(s?.calculation.steps ?? []).accruals).toBe(750_000_000);
  });

  test("the inputs come from both reports, each with its own disclosure", () => {
    const steps = detect(accrualCase(base))?.calculation.steps ?? [];
    const from = Object.fromEntries(steps.flatMap((s) => ("value" in s ? [[s.id, s.value.source.document_id]] : [])));
    expect(from).toEqual({
      net_profit: "2",
      net_profit_prior_year: "1",
      net_profit_prior_ytd: "2",
      operating_cash_flow: "2",
      operating_cash_flow_prior_year: "1",
      operating_cash_flow_prior_ytd: "2",
      total_assets: "2",
      total_assets_prior_year_end: "2",
      revenue: "2",
    });
  });

  test("the threshold is met at exactly the ratio", () => {
    // Profit 75, cash flow 0, average assets 1,000: exactly 7.5%.
    const at = accrualCase({ profit: [mn(75), 0n, 0n], cash: [0n, 0n, 0n], assets: [mn(1100), mn(900)] });
    expect(detect(at)?.summary_metrics.accrual_ratio).toBe(0.075);
    const under = accrualCase({ profit: [mn(75) - 1n, 0n, 0n], cash: [0n, 0n, 0n], assets: [mn(1100), mn(900)] });
    expect(detect(under)).toBeNull();
  });

  test("cash flow above profit is not a finding, however large", () => {
    const c = accrualCase({ profit: [mn(10), 0n, 0n], cash: [mn(900), 0n, 0n], assets: base.assets });
    expect(detect(c)).toBeNull();
  });

  test("the revenue floor is on the year to date", () => {
    expect(detect(accrualCase({ ...base, revenue: mn(100) }))).not.toBeNull();
    expect(detect(accrualCase({ ...base, revenue: mn(100) - 1n }))).toBeNull();
  });

  test("a year-end report is its own twelve months: no previous report and no CPI", () => {
    const { context } = accrualCase(base);
    const at = (column: number, value: bigint, label: string) =>
      fact({
        row_id: "general_role_210015-row-129",
        label_tr: "TOPLAM VARLIKLAR",
        column_class: `col-order-class-${column}`,
        normalized_value_tl: value,
        raw_value: value,
        period_label: label,
        ...periodFromLabel(label),
      });
    const yearEnd = context.priorYearEnd as ParsedFiling;
    const revenue = yearEnd.facts[0] as (typeof yearEnd.facts)[number];
    const full = {
      ...yearEnd,
      facts: [
        ...yearEnd.facts,
        { ...revenue, row_id: "general_role_310003-row-3", label_tr: "Hasılat", normalized_value_tl: mn(500) },
        at(4, mn(1000), "Cari Dönem 31.12.2025"),
        at(5, mn(600), "Önceki Dönem 31.12.2024"),
      ],
    };
    const s = detect({ filing: full, context: { priorYearEnd: null, cpi: cpiSeries({}) } });
    // (400 − 80) / 800 = 40%.
    expect(s?.summary_metrics).toMatchObject({ net_profit_ttm_tl: mn(400), accrual_ratio: 0.4 });
    expect(s?.calculation.steps.some((x) => x.id === "cpi_factor" || x.id.endsWith("_ttm"))).toBe(false);
    redo(s?.calculation.steps ?? []);
  });
});

describe("not computable: no finding, and the reason names what is missing", () => {
  const base = {
    profit: [mn(250), mn(100), mn(400)],
    cash: [mn(-150), mn(50), mn(80)],
    assets: [mn(1000), mn(900)],
  } satisfies Parameters<typeof accrualCase>[0];
  const needs = (c: { filing: ParsedFiling; context: FindingContext }) => {
    expect(detect(c)).toBeNull();
    const r = ttmAccrualRatio(c.filing, c.context);
    return r.status === "not_computable" ? [r.reason.code, r.reason.needs] : r.status;
  };

  test("without the previous year-end report; never from the year to date instead", () => {
    const { filing } = accrualCase(base);
    expect(needs({ filing, context: NO_YEAR_END })).toEqual(["missing_input", ["net_profit:prior_full_year"]]);
  });

  test("without a CPI month", () => {
    const { filing, context } = accrualCase(base);
    expect(needs({ filing, context: { ...context, cpi: cpiSeries({ "2025-12": "100" }) } })).toEqual([
      "missing_input",
      ["cpi:2026-06"],
    ]);
  });

  test("with a cell the company left empty", () => {
    expect(needs(accrualCase({ ...base, cash: [mn(-150), null, mn(80)] }))).toEqual([
      "missing_input",
      ["operating_cash_flow:prior_year_to_date"],
    ]);
  });

  test("with a previous report that does not cover a full year", () => {
    const { filing, context } = accrualCase(base);
    const prior = context.priorYearEnd as ParsedFiling;
    const short = { ...prior, facts: prior.facts.map((f) => ({ ...f, period_start: "2025-07-01" })) };
    expect(needs({ filing, context: { ...context, priorYearEnd: short } })).toEqual([
      "period_mismatch",
      ["net_profit:prior_full_year"],
    ]);
  });
});

describe("the bridge from profit to cash", () => {
  const c = accrualCase({
    profit: [mn(250), mn(100), mn(400)],
    cash: [mn(-150), mn(50), mn(80)],
    assets: [mn(1000), mn(900)],
    monetary: [mn(300), mn(20), null],
    cashFlow: {
      3: ["Dönem Karı (Zararı)", mn(255), mn(100), mn(400)],
      6: ["Dönem Net Karı (Zararı) Mutabakatı İle İlgili Düzeltmeler", mn(45), mn(10), mn(80)],
      7: ["Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", mn(30), mn(8), mn(40)],
      65: ["İşletme Sermayesinde Gerçekleşen Değişimler", mn(-400), mn(-60), mn(-400)],
      81: ["Stoklardaki Azalışlar (Artışlar) İle İlgili Düzeltmeler", mn(-390), null, null],
      102: ["Faaliyetlerden Elde Edilen Nakit Akışları", mn(-100), mn(50), mn(80)],
      116: ["Vergi İadeleri (Ödemeleri)", mn(-50), null, null],
      120: ["YATIRIM FAALİYETLERİNDEN KAYNAKLANAN NAKİT AKIŞLARI", mn(999), mn(999), mn(999)],
    },
  });
  const steps = detect(c)?.calculation.steps ?? [];
  const values = redo(steps);

  test("shows both windows, and both close: 255 + 45 − 400 − 50 = −150", () => {
    expect([values.bridge_unexplained_ytd, values.bridge_unexplained_ttm]).toEqual([0, 0]);
    // 255 + 500 − 100 = 655 against 650; working capital −400 − 500 + 60 = −840.
    expect([values.cf_3_ttm, values.cf_6_ttm, values.cf_65_ttm, values.cf_116_ttm].map((v) => (v ?? 0) / 1e6)).toEqual([
      655, 135, -840, -50,
    ]);
  });

  test("profit in the cash flow statement differs from net profit by its own line", () => {
    expect([values.profit_difference_ytd, values.profit_difference_ttm]).toEqual([5_000_000, 5_000_000]);
  });

  test("D&A and the working capital components are shown but not added twice", () => {
    const bridge = steps.find((s) => s.id === "bridge_unexplained_ytd");
    expect(bridge && "formula" in bridge && bridge.formula).toBe(
      "operating_cash_flow - (cf_3 + cf_6 + cf_65 + cf_116)",
    );
    expect([values.cf_7, values.cf_81]).toEqual([30_000_000, -390_000_000]);
  });

  test("an empty cell gets no step and no term, never a zero", () => {
    expect(steps.map((s) => s.id)).not.toContain("cf_116_prior_ytd");
    const ttm = steps.find((s) => s.id === "cf_116_ttm");
    expect(ttm && "formula" in ttm && ttm.formula).toBe("cf_116");
  });

  test("the net monetary gain (TMS 29) is shown next to the profit", () => {
    expect(values.net_monetary_position).toBe(300_000_000);
    expect(values.net_monetary_position_ttm).toBe(280_000_000);
  });

  test("a cash flow statement numbered another way gets no bridge, rather than one from the wrong rows", () => {
    const moved = {
      ...c,
      filing: {
        ...c.filing,
        facts: c.filing.facts.map((f) =>
          f.role_code === "520003" ? { ...f, row_id: f.row_id.replace(/\d+$/, (n) => String(Number(n) + 1)) } : f,
        ),
      },
    };
    const s = detect(moved);
    expect(s?.summary_metrics.accrual_ratio).toBe(0.789474);
    expect(s?.calculation.steps.some((x) => x.id.startsWith("cf_"))).toBe(false);
  });

  test("a gap in the filing is shown, not hidden", () => {
    const broken = {
      ...c,
      filing: { ...c.filing, facts: c.filing.facts.filter((f) => !f.row_id.endsWith("-row-116")) },
    };
    expect(redo(detect(broken)?.calculation.steps ?? []).bridge_unexplained_ytd).toBe(-50_000_000);
  });
});
