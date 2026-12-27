/**
 * Rule-based findings (prototype, docs/VIGIL.md §9). Code names S1-S3; user-facing text calls them findings
 * ("bulgu"), never signals (docs/legal.md). Thresholds come from the configuration (decisions 0015 and 0018).
 */
import {
  CASH_FLOW_ROLE,
  cashFlowByTemplateRow,
  OPERATING_PAYMENT_ROWS,
  WORKING_CAPITAL_COMPONENTS,
} from "./cashflow.ts";
import type { CompanyType, CompanyTypeEntry } from "./company-types.ts";
import type { VigilConfig } from "./config.ts";
import { type CpiSeries, cpiFactor, monthEnding } from "./cpi.ts";
import { previousDay } from "./dates.ts";
import { accrualRatio } from "./metrics.ts";
import type { ParsedFiling, ParsedFinancialFact } from "./parser.ts";
import { balancesOf, RESTATED_YEAR_END, restatesForInflation, samePresentation } from "./price-basis.ts";
import { type Calculation, readValue } from "./provenance.ts";
import { restatedLines, restatementCpi } from "./restatement.ts";
import { collect, notComputable, notReported, ok, type Result } from "./result.ts";
import { canonicalFact, defaultRowMaps, type RowResolution, resolveRows } from "./row-map.ts";
import { pyRound } from "./text.ts";
import { monthEndBefore } from "./three-month.ts";
import { applyFactor, isFullYear, ttmFlow } from "./ttm.ts";

/**
 * KAP's main sector for banks, insurers, brokerages, investment trusts and every holding and investment company
 * (decision 0017). Its companies get no real-sector findings; holdings wait for their own methodology (#95).
 */
export const FINANCIAL_MAIN_SECTOR = "MALİ KURULUŞLAR";

/**
 * What a company is, for the real-sector rule (decision 0017): its KAP main sector, matched by `mkkMemberOid`; for a
 * company KAP does not classify, its entry in `data/company-types.json` (#296); null when it has neither.
 */
export type CompanyClassification =
  | { source: "kap_sector"; main_sector: string }
  | { source: "company_types"; type: CompanyType }
  | null;

/** The classification of a company from its KAP main sector, or else its reviewed company-types entry. */
export function classifyCompany(
  mainSector: string | null,
  mkkMemberOid: string | null,
  types: ReadonlyMap<string, Pick<CompanyTypeEntry, "type">>,
): CompanyClassification {
  if (mainSector !== null && mainSector.trim() !== "") return { source: "kap_sector", main_sector: mainSector.trim() };
  const entry = mkkMemberOid === null ? undefined : types.get(mkkMemberOid);
  return entry === undefined ? null : { source: "company_types", type: entry.type };
}

export interface EvidenceItem {
  metric: string;
  label_tr: string;
  row_id: string;
  disclosure_id: number;
  column_class: string;
  period_label: string;
  raw_value: bigint;
  scale_unit: string;
  normalized_value_tl: bigint;
}

export interface SignalObject {
  signal_id: string;
  company_code: string;
  raw_ticker_group: string;
  period: string;
  disclosure_id: number;
  signal_type: "GROSS_MARGIN_DEVIATION" | "CASH_PROFIT_QUALITY_DIVERGENCE" | "RETROSPECTIVE_RESTATEMENT_TRIPWIRE";
  neutral_title: string;
  severity_rank_score: number;
  summary_metrics: Record<string, number | bigint | boolean | string>;
  evidence_chain: EvidenceItem[];
  formula: string;
  /** Every value the finding uses with its source, and the steps from them to the result (#72, `docs/API.md`). */
  calculation: Calculation;
  llm_constraints: { allow_price_commentary: boolean; allow_external_causal_claims: boolean };
}

/**
 * Raise it when a change to the rules' code can change a finding while the configuration stays the same. The server
 * then computes the stored findings again at its next start (#403). 2: no CPI for companies that do not restate (#514).
 * 3: S1 for year-end reports (#507). 4: rows of older templates matched by label (#522). 5: S1 for first-quarter
 * reports (#524). 6: no S2 when last year's figures were changed between the two reports (#529).
 */
export const FINDING_RULES_VERSION = 6;

/** A rule's definition: its methodology page and the configuration version it ran under (#69). */
function definition(id: string, config: VigilConfig): Calculation["definition"] {
  return { id, version: config.version, url: `/methodology/${id}` };
}

const LLM_CONSTRAINTS = { allow_price_commentary: false, allow_external_causal_claims: false } as const;
const INCOME_ROLES = ["310003", "310000", "310002"] as const;
const CASH_FLOW_ROLES = ["520003", "510011"] as const;

const abs = (n: bigint) => (n < 0n ? -n : n);

/**
 * Whether a filing is eligible for real-sector findings (decision 0017): the general template, a company that is not
 * financial by its KAP main sector or its reviewed type, and financial-sector revenue (row 6) and cost (row 17) each at
 * most the configured share of commercial revenue. The reason says why not, for the finding page.
 */
export function isRealSectorFiling(
  filing: ParsedFiling,
  config: VigilConfig,
  company: CompanyClassification,
): [boolean, string] {
  if (filing.template_family !== "general") return [false, `template_family=${filing.template_family}`];
  if (company === null) return [false, "company type not classified"];
  if (company.source === "kap_sector" && company.main_sector === FINANCIAL_MAIN_SECTOR) {
    return [false, `KAP main sector: ${FINANCIAL_MAIN_SECTOR}`];
  }
  if (company.source === "company_types" && company.type !== "real_sector") {
    return [false, `company type: ${company.type}`];
  }

  // Financial-sector revenue or cost above the configured share of commercial revenue.
  const maxShare = config.real_sector.max_financial_row_share_of_revenue;
  // By canonical item, not row number (#408); the reasons keep the 2026/2 row numbers they have always named.
  const rows = resolveRows(filing, defaultRowMaps());
  for (const role of INCOME_ROLES) {
    const get = (item: string) => canonicalFact(filing, rows, item, "col-order-class-4", [role]);
    const rev = get("revenue");
    const finRev = get("finance_sector_revenue");
    const finCost = get("finance_sector_cost");
    // As in the original implementation: the threshold share * revenue is a double; values stay below 2^53.
    const revVal = rev ? Number(abs(rev.normalized_value_tl)) : 0;
    const material = (f: ParsedFinancialFact) => revVal === 0 || Number(abs(f.normalized_value_tl)) > maxShare * revVal;
    if (finRev && abs(finRev.normalized_value_tl) > 0n && material(finRev)) {
      return [false, "material_financial_sector_revenue_row_6"];
    }
    if (finCost && abs(finCost.normalized_value_tl) > 0n && material(finCost)) {
      return [false, "material_financial_sector_cost_row_17"];
    }
  }
  return [true, "real_sector"];
}

function evidence(metric: string, f: ParsedFinancialFact): EvidenceItem {
  return {
    metric,
    label_tr: f.label_tr,
    row_id: f.row_id,
    disclosure_id: f.disclosure_id,
    column_class: f.column_class,
    period_label: f.period_label,
    raw_value: f.raw_value,
    scale_unit: f.scale_unit,
    normalized_value_tl: f.normalized_value_tl,
  };
}

/** S1's amounts for the quarter and the same quarter a year earlier, whole TL, and where they come from. */
interface QuarterPair {
  revenue: [now: bigint, prior: bigint];
  cost: [now: bigint, prior: bigint];
  grossProfit: [now: bigint, prior: bigint];
  /** The steps that give `gross_profit_q`, `revenue_q`, `gross_profit_q_prior` and `revenue_q_prior`. */
  steps: Calculation["steps"];
  evidence: EvidenceItem[];
  formula: string;
}

const MARGIN_ITEMS = ["gross_profit_commercial", "revenue", "cost_of_sales"] as const;

/**
 * The report's own 3-month columns: this quarter, and the same quarter a year earlier as restated. They are columns 6
 * and 7; a first-quarter report has only 4 and 5, whose year to date is itself three months long (#524).
 */
function reportedQuarters(filing: ParsedFiling, rows: RowResolution, role: string): QuarterPair | null {
  return (
    quartersIn(filing, rows, role, [OPENING, "col-order-class-7"]) ??
    quartersIn(filing, rows, role, [CURRENT, COMPARATIVE])
  );
}

/** The quarter pair of two columns; null when a cell is missing or a column does not cover three months. */
function quartersIn(
  filing: ParsedFiling,
  rows: RowResolution,
  role: string,
  columns: readonly [now: string, prior: string],
): QuarterPair | null {
  const cells = MARGIN_ITEMS.map((item) => columns.map((column) => canonicalFact(filing, rows, item, column, [role])));
  const [gp, rev, cost] = cells as [ParsedFinancialFact, ParsedFinancialFact][];
  if (cells.flat().some((c) => c?.period_type !== "Q_STANDALONE") || !gp || !rev || !cost) return null;
  const pair = ([a, b]: [ParsedFinancialFact, ParsedFinancialFact]): [bigint, bigint] => [
    a.normalized_value_tl,
    b.normalized_value_tl,
  ];
  const { year } = filing;
  const [now, prior] = columns.map((c) => c.replace("col-order-class-", "col-"));
  const value = (id: string, label: string, f: ParsedFinancialFact) => ({ id, label, value: readValue(filing, f) });
  return {
    revenue: pair(rev),
    cost: pair(cost),
    grossProfit: pair(gp),
    steps: [
      value("gross_profit_q", `Brüt kâr, 3 aylık, ${year}`, gp[0]),
      value("revenue_q", `Hasılat, 3 aylık, ${year}`, rev[0]),
      value("gross_profit_q_prior", `Brüt kâr, 3 aylık, ${year - 1} (yeniden düzenlenmiş)`, gp[1]),
      value("revenue_q_prior", `Hasılat, 3 aylık, ${year - 1} (yeniden düzenlenmiş)`, rev[1]),
    ],
    evidence: [
      evidence("commercial_gross_profit_current_q", gp[0]),
      evidence("revenue_current_q", rev[0]),
      evidence("commercial_gross_profit_prior_year_q_restated", gp[1]),
      evidence("revenue_prior_year_q_restated", rev[1]),
    ],
    formula: `commercial_gross_profit (row-5) / revenue (row-3) [${now} vs ${prior}]`,
  };
}

/**
 * The fourth quarter of a year-end report, which has no 3-month columns (#507): 12 months − 9 months × CPI (decision
 * 0014), from this report and the year's nine-month report. The same quarter a year earlier comes from the comparative
 * columns of the same two reports, so both years are presented the same way: a company that reclassified last year's
 * figures is not compared with its old presentation. Null when a cell, the nine-month report or a CPI month is missing,
 * or when last year was restated between the two reports, so their comparative columns do not belong together (BIOEN
 * 2025/4: 9 months' gross profit of 129.7 mn TL against −24.5 mn for the whole year).
 */
function derivedQuarters(
  filing: ParsedFiling,
  rows: RowResolution,
  role: string,
  context: FindingContext | undefined,
): QuarterPair | null {
  const nine = context?.nineMonths;
  if (!context || !nine) return null;
  const [end, nineEnd] = [filing.period_end, nine.period_end];
  if (end === null || nineEnd === null || nineEnd !== monthEndBefore(end, 3)) return null;
  // The comparative columns are in the prices of their own report, so one factor serves both years.
  const cpi = cpiBetween(filing, nine, context.cpi);
  const f = cpi === null ? null : cpiFactor(cpi, end, nineEnd);
  if (f !== null && f.status !== "ok") return null;
  if (!samePresentation(balancesOf(filing), balancesOf(nine), f === null ? null : f.factor)) return null;
  const index = (at: string) => cpi?.values.get(monthEnding(at) ?? "")?.index;
  const factor = f === null ? null : `${index(end)} / ${index(nineEnd)}`;

  const nineRows = resolveRows(nine, defaultRowMaps());
  const text = { gross_profit_commercial: "Brüt kâr", revenue: "Hasılat", cost_of_sales: "Satışların maliyeti" };
  const steps: Calculation["steps"] = [];
  const chain: EvidenceItem[] = [];
  const amounts = new Map<string, [bigint, bigint]>();
  if (factor !== null) {
    steps.push({
      id: "cpi_factor",
      label: `TÜFE katsayısı (TÜİK), ${end.slice(0, 7)} / ${nineEnd.slice(0, 7)}`,
      formula: factor,
      result: (Number(index(end)) / Number(index(nineEnd))).toFixed(6),
    });
  }
  for (const item of MARGIN_ITEMS) {
    const id = item === "gross_profit_commercial" ? "gross_profit" : item;
    const both: bigint[] = [];
    for (const [column, suffix, year] of [
      [CURRENT, "", filing.year],
      [COMPARATIVE, "_prior", filing.year - 1],
    ] as const) {
      const full = canonicalFact(filing, rows, item, column, [role]);
      const nineMonths = canonicalFact(nine, nineRows, item, column, INCOME_ROLES);
      if (!full?.period_start || !full.period_end || !nineMonths?.period_end) return null;
      if (!isFullYear(full.period_start, full.period_end) || nineMonths.period_start !== full.period_start) return null;
      if (nineMonths.period_end !== monthEndBefore(full.period_end, 3)) return null;
      const earlier =
        f === null ? nineMonths.normalized_value_tl : applyFactor(nineMonths.normalized_value_tl, f.factor);
      const quarter = full.normalized_value_tl - earlier;
      both.push(quarter);
      if (item === "cost_of_sales") continue; // only checked, as in the other quarters
      const note = suffix === "" ? "" : " (yeniden düzenlenmiş)";
      steps.push(
        { id: `${id}_12m${suffix}`, label: `${text[item]}, 12 aylık, ${year}${note}`, value: readValue(filing, full) },
        {
          id: `${id}_9m${suffix}`,
          label: `${text[item]}, 9 aylık, ${year}${note}`,
          value: readValue(nine, nineMonths),
        },
        {
          id: `${id}_q${suffix}`,
          label: `${text[item]}, 4. çeyrek, ${year}${note}`,
          formula: `${id}_12m${suffix} - ${id}_9m${suffix}${factor === null ? "" : ` * ${factor}`}`,
          result: quarter.toString(),
        },
      );
      chain.push(evidence(`${item}_12m${suffix}`, full), evidence(`${item}_9m${suffix}`, nineMonths));
    }
    amounts.set(item, both as [bigint, bigint]);
  }
  return {
    revenue: amounts.get("revenue") as [bigint, bigint],
    cost: amounts.get("cost_of_sales") as [bigint, bigint],
    grossProfit: amounts.get("gross_profit_commercial") as [bigint, bigint],
    steps,
    evidence: chain,
    formula: "commercial_gross_profit / revenue, 12 months - 9 months x CPI [col-4 vs col-5 of both reports]",
  };
}

/**
 * S1: 3-month commercial gross margin (gross_profit_commercial / revenue; rows 5 and 3 in 2026/2) against the same
 * quarter of the prior year, restated: the report's own 3-month columns (in the first quarter, its year to date), or for a year-end report the derived fourth
 * quarter (`derivedQuarters`, which needs `context`). Two conditions, both needed (decision 0015): the margin moved by
 * at least X basis points, and the move times this quarter's revenue is at least Z of total assets at the period end.
 * X, Z, the denominator and the revenue floor come from the configuration (#69). The rank score only orders findings;
 * it never adds or drops one.
 */
export function detectGrossMarginDeviation(
  filing: ParsedFiling,
  config: VigilConfig,
  company: CompanyClassification,
  context?: FindingContext,
): SignalObject | null {
  if (!isRealSectorFiling(filing, config, company)[0]) return null;
  const {
    min_three_month_revenue_tl: minRevenueTl,
    x_min_abs_delta_bps: minAbsDeltaBps,
    z_min_share_of_denominator: minEffectShare,
    denominator,
  } = config.s1_gross_margin;
  // Rows by canonical item, not by number (#408): numbers shift between periods and variants.
  const rows = resolveRows(filing, defaultRowMaps());
  const assets = canonicalFact(filing, rows, denominator, CURRENT);
  if (!assets || assets.normalized_value_tl <= 0n) return null; // no denominator: the second condition is unknown
  for (const role of INCOME_ROLES) {
    const quarters = reportedQuarters(filing, rows, role) ?? derivedQuarters(filing, rows, role, context);
    if (quarters === null || quarters.cost.includes(0n)) continue;
    const { revenue, grossProfit } = quarters;
    if (revenue.some((v) => v < minRevenueTl)) continue;

    const marginC = Number(grossProfit[0]) / Number(revenue[0]);
    const marginP = Number(grossProfit[1]) / Number(revenue[1]);
    if (!(marginC >= -1 && marginC <= 1 && marginP >= -1 && marginP <= 1)) continue;

    const deltaBps = pyRound((marginC - marginP) * 10_000);
    if (Math.abs(deltaBps) < minAbsDeltaBps) return null;
    // Signed, like the change: what the margin change is worth on this quarter's revenue.
    const effectTl = (marginC - marginP) * Number(revenue[0]);
    const effectShare = effectTl / Number(assets.normalized_value_tl);
    if (Math.abs(effectShare) < minEffectShare) return null;

    return {
      signal_id: `sig_${filing.year}_${filing.quarter}_${filing.company_code}_gross_margin_deviation`,
      company_code: filing.company_code,
      raw_ticker_group: filing.raw_ticker_group,
      period: `${filing.year}-Q${filing.quarter}`,
      disclosure_id: filing.disclosure_id,
      signal_type: "GROSS_MARGIN_DEVIATION",
      neutral_title: "Ticari Brüt Marj YoY Solo Çeyrek Sapması",
      severity_rank_score: pyRound(Math.abs(deltaBps) / 1000, 2),
      summary_metrics: {
        current_q_standalone_margin: pyRound(marginC, 6),
        prior_year_q_standalone_restated_margin: pyRound(marginP, 6),
        delta_bps: deltaBps,
        current_q_revenue_tl: revenue[0],
        prior_year_q_revenue_restated_tl: revenue[1],
        margin_effect_tl: BigInt(pyRound(effectTl)),
        total_assets_tl: assets.normalized_value_tl,
        effect_share_of_total_assets: pyRound(effectShare, 6),
      },
      evidence_chain: [...quarters.evidence, evidence("total_assets", assets)],
      formula: quarters.formula,
      calculation: {
        formula: "(gross_profit_q / revenue_q - gross_profit_q_prior / revenue_q_prior) * 10000",
        definition: definition("gross_margin_change", config),
        steps: [
          ...quarters.steps,
          {
            id: "margin_q",
            label: `Brüt marj, ${filing.year} Ç${filing.quarter}`,
            formula: "gross_profit_q / revenue_q",
            result: pyRound(marginC, 6).toFixed(6),
          },
          {
            id: "margin_q_prior",
            label: `Brüt marj, ${filing.year - 1} Ç${filing.quarter}`,
            formula: "gross_profit_q_prior / revenue_q_prior",
            result: pyRound(marginP, 6).toFixed(6),
          },
          {
            id: "change_bps",
            label: "Değişim (baz puan)",
            formula: "(margin_q - margin_q_prior) * 10000",
            result: String(deltaBps),
          },
          // The second condition: (margin_q - margin_q_prior) * revenue_q, written over the filed amounts because the
          // margins above are rounded.
          {
            id: "margin_effect",
            label: "Marj değişiminin TL etkisi",
            formula: "gross_profit_q - gross_profit_q_prior / revenue_q_prior * revenue_q",
            result: String(pyRound(effectTl)),
          },
          { id: "total_assets", label: "Toplam varlıklar, dönem sonu", value: readValue(filing, assets) },
          {
            id: "effect_share",
            label: "Etkinin toplam varlıklara oranı",
            formula: "margin_effect / total_assets",
            result: pyRound(effectShare, 6).toFixed(6),
          },
        ],
      },
      llm_constraints: { ...LLM_CONSTRAINTS },
    };
  }
  return null;
}

/**
 * The CPI series for bringing amounts of an earlier report to this report's prices; null when the company
 * does not restate for inflation, so its amounts are used as filed (#514).
 */
export function cpiBetween(filing: ParsedFiling, earlier: ParsedFiling | null, cpi: CpiSeries): CpiSeries | null {
  return earlier === null || restatesForInflation(balancesOf(filing), balancesOf(earlier)) ? cpi : null;
}

/** What the rules need from outside the report itself. */
export interface FindingContext {
  /**
   * The previous year-end report of the same company and consolidation, or null when it is not available. S2 does not
   * use it for a report that covers a full year.
   */
  priorYearEnd: ParsedFiling | null;
  /**
   * For a year-end report, the nine-month report of the same year (same company and consolidation): S1 derives the
   * fourth quarter from the two (#507). Not used for other reports.
   */
  nineMonths?: ParsedFiling | null;
  cpi: CpiSeries;
}

const CURRENT = "col-order-class-4";
const COMPARATIVE = "col-order-class-5";
const OPENING = "col-order-class-6";

/** One flow over the last twelve months: its cells, and the total built from them (decision 0014). */
interface TtmLine {
  current: ParsedFinancialFact | undefined;
  priorYtd: ParsedFinancialFact | undefined;
  priorFullYear: ParsedFinancialFact | undefined;
  ttm: Result<bigint>;
}

interface Accrual {
  netProfit: TtmLine;
  operatingCashFlow: TtmLine;
  totalAssets: ParsedFinancialFact;
  totalAssetsPriorYearEnd: ParsedFinancialFact;
  /** TTM net profit − TTM operating cash flow. */
  accruals: bigint;
  ratio: number;
}

const amount = (f: ParsedFinancialFact | undefined): Result<bigint> => (f ? ok(f.normalized_value_tl) : notReported());

/** The TTM of one line from its three cells. A year-end report's own value is the twelve months. */
function ttmLine(
  name: string,
  cells: Omit<TtmLine, "ttm">,
  period: { start: string; end: string },
  cpi: CpiSeries | null,
): TtmLine {
  const ttm = ttmFlow({
    name,
    current: amount(cells.current),
    period,
    priorYearToDate: amount(cells.priorYtd),
    priorFullYear: amount(cells.priorFullYear),
    priorFullYearEnd: cells.priorFullYear?.period_end ?? null,
    cpi,
  });
  return { ...cells, ttm: ttm.status === "ok" ? ok(ttm.value.value) : ttm };
}

/**
 * The TTM accrual ratio of decision 0018: (TTM net profit − TTM operating cash flow) / average total assets, where the
 * average is of the period end and the previous year end, both in this report. "Not computable", naming what is
 * missing, without the previous year-end report, a CPI month or a cell; never from year-to-date values instead.
 */
export function ttmAccrualRatio(filing: ParsedFiling, context: FindingContext): Result<Accrual> {
  const maps = defaultRowMaps();
  const rows = resolveRows(filing, maps);
  const prior = context.priorYearEnd;
  const priorRows = prior === null ? null : resolveRows(prior, maps);
  const flow = (item: string, roles: readonly string[]) => ({
    current: canonicalFact(filing, rows, item, CURRENT, roles),
    priorYtd: canonicalFact(filing, rows, item, COMPARATIVE, roles),
    priorFullYear:
      prior === null || priorRows === null ? undefined : canonicalFact(prior, priorRows, item, CURRENT, roles),
  });
  const profit = flow("net_profit", INCOME_ROLES);
  const start = profit.current?.period_start;
  const end = profit.current?.period_end;
  if (!start || !end) {
    return notComputable("missing_input", "Raporda dönem kârı veya dönemi yok.", ["net_profit"]);
  }
  const full = profit.priorFullYear;
  if (!isFullYear(start, end) && full && !(full.period_start && isFullYear(full.period_start, full.period_end ?? ""))) {
    return notComputable("period_mismatch", "Önceki yıl sonu raporu tam yılı kapsamıyor.", [
      "net_profit:prior_full_year",
    ]);
  }
  const period = { start, end };
  const cpi = cpiBetween(filing, context.priorYearEnd, context.cpi);
  if (!isFullYear(start, end) && prior !== null && prior.period_end !== null) {
    const f = cpi === null ? null : cpiFactor(cpi, end, prior.period_end);
    // Without a CPI month the twelve months are not computable either, and `ttmFlow` names the month.
    const factor = f === null ? null : f.status === "ok" ? f.factor : undefined;
    if (factor !== undefined && !samePresentation(balancesOf(filing), balancesOf(prior), factor)) {
      return notComputable("period_mismatch", RESTATED_YEAR_END, ["net_profit:prior_full_year"]);
    }
  }
  const netProfit = ttmLine("net_profit", profit, period, cpi);
  const operatingCashFlow = ttmLine("operating_cash_flow", flow("operating_cash_flow", CASH_FLOW_ROLES), period, cpi);
  const totalAssets = canonicalFact(filing, rows, "total_assets", CURRENT);
  const totalAssetsPriorYearEnd = canonicalFact(filing, rows, "total_assets", COMPARATIVE);
  const parts = collect({
    net_profit_ttm: netProfit.ttm,
    operating_cash_flow_ttm: operatingCashFlow.ttm,
    total_assets: amount(totalAssets),
    "total_assets:prior_year_end": amount(totalAssetsPriorYearEnd),
  });
  if (!("values" in parts)) {
    // Say which report or month is missing, not only that a TTM value is.
    const cause = [netProfit.ttm, operatingCashFlow.ttm].find((r) => r.status === "not_computable");
    return cause?.status === "not_computable" ? cause : parts;
  }
  const accruals = parts.values.net_profit_ttm - parts.values.operating_cash_flow_ttm;
  const ratio = accrualRatio(
    parts.values.net_profit_ttm,
    parts.values.operating_cash_flow_ttm,
    parts.values.total_assets,
    parts.values["total_assets:prior_year_end"],
  );
  if (ratio.status !== "ok") return ratio;
  return ok({
    netProfit,
    operatingCashFlow,
    totalAssets: totalAssets as ParsedFinancialFact,
    totalAssetsPriorYearEnd: totalAssetsPriorYearEnd as ParsedFinancialFact,
    accruals,
    ratio: ratio.value,
  });
}

/** Writes S2's steps: each cell as an input, then the twelve months as a formula over the cells that are there. */
class TtmSteps {
  readonly steps: Calculation["steps"] = [];
  private readonly cpiFormula: string | null;

  constructor(
    private readonly filing: ParsedFiling,
    private readonly context: FindingContext,
    private readonly fullYear: boolean,
    private readonly period: { start: string; end: string },
    /** Null when the company does not restate for inflation: the previous year counts as filed (#514). */
    private readonly cpi: CpiSeries | null,
  ) {
    const prior = previousDay(period.start);
    const index = (at: string) => cpi?.values.get(monthEnding(at) ?? "")?.index;
    this.cpiFormula = fullYear || cpi === null ? null : `${index(period.end)} / ${index(prior)}`;
    if (this.cpiFormula !== null) {
      this.steps.push({
        id: "cpi_factor",
        label: `TÜFE katsayısı (TÜİK), ${period.end.slice(0, 7)} / ${prior.slice(0, 7)}`,
        formula: this.cpiFormula,
        result: (Number(index(period.end)) / Number(index(prior))).toFixed(6),
      });
    }
  }

  value(id: string, label: string, filing: ParsedFiling, f: ParsedFinancialFact) {
    this.steps.push({ id, label, value: readValue(filing, f) });
  }

  computed(id: string, label: string, formula: string, result: string) {
    this.steps.push({ id, label, formula, result });
  }

  /**
   * The cells of one line and its twelve months. A cell the company left empty gets no step and no term, so the
   * formula shows exactly what was added. Returns the twelve months.
   */
  line(id: string, label: string, cells: Omit<TtmLine, "ttm">): bigint {
    if (cells.current) this.value(id, `${label}, yılbaşından itibaren`, this.filing, cells.current);
    if (this.fullYear) return cells.current?.normalized_value_tl ?? 0n;
    if (cells.priorFullYear && this.context.priorYearEnd) {
      const text =
        this.cpi === null ? `${label}, önceki tam yıl (enflasyon düzeltmesi yok)` : `${label}, önceki tam yıl`;
      this.value(`${id}_prior_year`, text, this.context.priorYearEnd, cells.priorFullYear);
    }
    if (cells.priorYtd)
      this.value(`${id}_prior_ytd`, `${label}, önceki yılın aynı dönemi`, this.filing, cells.priorYtd);
    const terms = [
      cells.current && id,
      cells.priorFullYear && (this.cpiFormula === null ? `${id}_prior_year` : `${id}_prior_year * ${this.cpiFormula}`),
      cells.priorYtd && `- ${id}_prior_ytd`,
    ].filter((t): t is string => !!t);
    const factor = this.cpi === null ? null : cpiFactor(this.cpi, this.period.end, previousDay(this.period.start));
    const filed = cells.priorFullYear?.normalized_value_tl ?? 0n;
    const adjusted = factor?.status === "ok" ? applyFactor(filed, factor.factor) : filed;
    const total = (cells.current?.normalized_value_tl ?? 0n) + adjusted - (cells.priorYtd?.normalized_value_tl ?? 0n);
    this.computed(`${id}_ttm`, `${label}, son 12 ay`, terms.join(" + ").replaceAll("+ - ", "- "), total.toString());
    return total;
  }

  /** The id of a line's twelve months: in a year-end report that is the reported value itself. */
  ttm(id: string): string {
    return this.fullYear ? id : `${id}_ttm`;
  }
}

/** Shown inside a subtotal of the bridge, not added to it again: D&A (row 7) and decision 0013's components. */
const BRIDGE_PARTS: Readonly<Record<number, readonly number[]>> = {
  6: [7],
  65: WORKING_CAPITAL_COMPONENTS.map((c) => c.row),
};

/**
 * The bridge from profit to operating cash flow (decision 0018) as steps, year to date and twelve months side by side:
 * profit in the cash flow statement and its difference from net profit, non-cash adjustments (D&A apart), working
 * capital (by component), cash from operations, then every reported line down to operating cash flow. The last step is
 * what the lines leave unexplained: 0 when the bridge closes, or a few TL over twelve months, where each line's prior year
 * is rounded to whole TL after the CPI factor. Only the indirect method has these rows. They are matched by label: the
 * previous year-end report can be in an older template with other row numbers (#522).
 */
function bridgeSteps(out: TtmSteps, filing: ParsedFiling, context: FindingContext): void {
  const cells = (f: ParsedFiling | null, column: string) =>
    f === null
      ? new Map<number, ParsedFinancialFact>()
      : cashFlowByTemplateRow(f, resolveRows(f, defaultRowMaps()), column);
  const current = cells(filing, CURRENT);
  const priorYtd = cells(filing, COMPARATIVE);
  const priorFullYear = cells(context.priorYearEnd, CURRENT);
  const at = (row: number) => ({
    current: current.get(row),
    priorYtd: priorYtd.get(row),
    priorFullYear: priorFullYear.get(row),
  });
  const label = (row: number) => (current.get(row) ?? priorYtd.get(row) ?? priorFullYear.get(row))?.label_tr;
  const add = (row: number): string | null => {
    const text = label(row);
    if (text === undefined) return null;
    out.line(`cf_${row}`, text, at(row));
    return `cf_${row}`;
  };
  const profit = add(3);
  if (profit === null) return;
  const addends = [profit];
  for (const row of [6, 65]) {
    const id = add(row);
    if (id !== null) addends.push(id);
    for (const part of BRIDGE_PARTS[row] ?? []) add(part);
  }
  add(102);
  for (const row of [...OPERATING_PAYMENT_ROWS, 119]) {
    const id = add(row);
    if (id !== null) addends.push(id);
  }
  const values = new Map(out.steps.map((s) => [s.id, "value" in s ? BigInt(s.value.value) : null]));
  for (const s of out.steps) if ("result" in s && /^-?\d+$/.test(s.result)) values.set(s.id, BigInt(s.result));
  const difference = (id: string, text: string, total: string, ids: readonly string[]) => {
    const present = ids.filter((i) => values.has(i));
    const left = (values.get(total) ?? 0n) - present.reduce((t, i) => t + (values.get(i) ?? 0n), 0n);
    const sum = present.length === 1 ? present[0] : `(${present.join(" + ")})`;
    out.computed(id, text, `${total} - ${sum}`, left.toString());
  };
  const ytd = (id: string) => id;
  for (const [suffix, name, text] of [
    ["ytd", ytd, "yılbaşından itibaren"],
    ["ttm", (id: string) => out.ttm(id), "son 12 ay (her satır tam TL'ye yuvarlanır)"],
  ] as const) {
    if (suffix === "ttm" && out.ttm("x") === "x") continue; // a year-end report: the same twelve months
    if (!values.has(name(profit))) continue;
    difference(
      `profit_difference_${suffix}`,
      `Nakit akış tablosundaki kâr ile dönem kârı farkı, ${text}`,
      name(profit),
      [name("net_profit")],
    );
    difference(
      `bridge_unexplained_${suffix}`,
      `Köprünün açıklamadığı tutar, ${text}`,
      name("operating_cash_flow"),
      addends.map(name),
    );
  }
}

/**
 * S2, profit–cash divergence (decision 0018): the TTM accrual ratio is at least `min_accrual_ratio`, for a real-sector
 * filing with year-to-date revenue of at least `min_revenue_ytd_tl`. Companies with a loss are included. The size is
 * the TL amount by which the last twelve months' profit exceeds operating cash flow; the rank is the ratio, so a large
 * company does not come first only for its size. The IAS 29 net monetary position is shown next to the profit: it is
 * not cash. No finding when the ratio is not computable (`ttmAccrualRatio` says why).
 */
export function detectCashProfitQualityDivergence(
  filing: ParsedFiling,
  config: VigilConfig,
  company: CompanyClassification,
  context: FindingContext,
): SignalObject | null {
  if (!isRealSectorFiling(filing, config, company)[0]) return null;
  const { min_accrual_ratio: minRatio, min_revenue_ytd_tl: minRevenueTl } = config.s2_profit_cash;
  // Rows by canonical item, not by number (#409): numbers shift between periods and variants.
  const rows = resolveRows(filing, defaultRowMaps());
  const revenue = canonicalFact(filing, rows, "revenue", CURRENT, INCOME_ROLES);
  if (!revenue || revenue.normalized_value_tl < minRevenueTl) return null;
  const computed = ttmAccrualRatio(filing, context);
  if (computed.status !== "ok" || computed.value.ratio < minRatio) return null;

  const { netProfit, operatingCashFlow, totalAssets, totalAssetsPriorYearEnd, accruals, ratio } = computed.value;
  const profitCell = netProfit.current as ParsedFinancialFact;
  const cashCell = operatingCashFlow.current as ParsedFinancialFact;
  const period = { start: profitCell.period_start as string, end: profitCell.period_end as string };
  const fullYear = isFullYear(period.start, period.end);

  const out = new TtmSteps(filing, context, fullYear, period, cpiBetween(filing, context.priorYearEnd, context.cpi));
  const profitTtm = out.line("net_profit", "Dönem kârı (zararı)", netProfit);
  const cashTtm = out.line("operating_cash_flow", "İşletme faaliyetlerinden nakit akışı", operatingCashFlow);
  out.computed(
    "accruals",
    "Kâr ile işletme nakit akışı farkı, son 12 ay",
    `${out.ttm("net_profit")} - ${out.ttm("operating_cash_flow")}`,
    accruals.toString(),
  );
  out.value("total_assets", "Toplam varlıklar, dönem sonu", filing, totalAssets);
  out.value("total_assets_prior_year_end", "Toplam varlıklar, önceki yıl sonu", filing, totalAssetsPriorYearEnd);
  out.computed(
    "accrual_ratio",
    "Tahakkuk oranı (ortalama toplam varlıklara göre)",
    "accruals / ((total_assets + total_assets_prior_year_end) / 2)",
    ratio.toFixed(6),
  );
  out.value("revenue", "Hasılat, yılbaşından itibaren", filing, revenue);

  // The IAS 29 net monetary gain is not cash; a filing without the row shows no step for it.
  const monetary = { current: undefined, priorYtd: undefined, priorFullYear: undefined } as Omit<TtmLine, "ttm">;
  monetary.current = canonicalFact(filing, rows, "net_monetary_position_gain", CURRENT, [profitCell.role_code]);
  if (monetary.current) {
    monetary.priorYtd = canonicalFact(filing, rows, "net_monetary_position_gain", COMPARATIVE, [profitCell.role_code]);
    const prior = context.priorYearEnd;
    if (!fullYear && prior !== null) {
      const item = "net_monetary_position_gain";
      monetary.priorFullYear = canonicalFact(prior, resolveRows(prior, defaultRowMaps()), item, CURRENT, INCOME_ROLES);
    }
    out.line("net_monetary_position", "Net parasal pozisyon kazancı (TMS 29)", monetary);
  }
  // The bridge reads rows by number; in a statement numbered another way it would add the wrong lines.
  if (cashCell.role_code === CASH_FLOW_ROLE && cashCell.row_id.endsWith("-row-2")) bridgeSteps(out, filing, context);

  const chain = [
    evidence("net_profit_ytd", profitCell),
    evidence("operating_cash_flow_ytd", cashCell),
    evidence("total_assets", totalAssets),
    evidence("total_assets_prior_year_end", totalAssetsPriorYearEnd),
  ];
  if (netProfit.priorFullYear && !fullYear) chain.push(evidence("net_profit_prior_year", netProfit.priorFullYear));
  if (operatingCashFlow.priorFullYear && !fullYear) {
    chain.push(evidence("operating_cash_flow_prior_year", operatingCashFlow.priorFullYear));
  }
  if (monetary.current) chain.push(evidence("tms29_net_monetary_position_ytd", monetary.current));

  return {
    signal_id: `sig_${filing.year}_${filing.quarter}_${filing.company_code}_cash_profit_divergence`,
    company_code: filing.company_code,
    raw_ticker_group: filing.raw_ticker_group,
    period: `${filing.year}-Q${filing.quarter}`,
    disclosure_id: filing.disclosure_id,
    signal_type: "CASH_PROFIT_QUALITY_DIVERGENCE",
    neutral_title: "Son 12 Ayda Net Kâr ve İşletme Nakit Akışı Ayrışması",
    severity_rank_score: pyRound(ratio * 100, 4),
    summary_metrics: {
      net_profit_ttm_tl: profitTtm,
      operating_cash_flow_ttm_tl: cashTtm,
      profit_minus_ocf_ttm_tl: accruals,
      accrual_ratio: pyRound(ratio, 6),
      net_profit_ytd_tl: profitCell.normalized_value_tl,
      operating_cash_flow_ytd_tl: cashCell.normalized_value_tl,
    },
    evidence_chain: chain,
    formula: "(TTM net_profit - TTM operating_cash_flow) / average total_assets [decision 0018]",
    calculation: {
      formula: "accruals / ((total_assets + total_assets_prior_year_end) / 2)",
      definition: definition("profit_cash_divergence", config),
      steps: out.steps,
    },
    llm_constraints: { ...LLM_CONSTRAINTS },
  };
}

/**
 * S3: a balance sheet with a filled third column (col-order-class-6, "Bir Önceki Dönem"): the company presents its
 * opening balance again (TMS 1.40A). Every such line is listed, and with the previous year-end report also the size of
 * its change after inflation (`restatedLines`): a filled column alone does not mean the figures changed. The trigger
 * is the filled column, so a missing previous report never hides a finding.
 */
export function detectRestatementTripwire(
  filing: ParsedFiling,
  config: VigilConfig,
  context: FindingContext,
): SignalObject | null {
  // Banks, participation banks and finance companies have six-column TP / YP / Toplam balance sheets.
  if (["banks", "par-banks", "finance"].includes(filing.template_family)) return null;
  const col6 = filing.facts.filter(
    (f) => f.statement_type === "BALANCE_SHEET" && f.column_class === OPENING && f.raw_value !== 0n,
  );
  const first = col6[0];
  if (first === undefined) return null;

  // Total assets by canonical item, not by row number (#409); fall back to the first col-6 line if absent.
  const rows = resolveRows(filing, defaultRowMaps());
  const resolvedAssets = canonicalFact(filing, rows, "total_assets", OPENING);
  const assetsC6 =
    resolvedAssets !== undefined && resolvedAssets.statement_type === "BALANCE_SHEET" && resolvedAssets.raw_value !== 0n
      ? resolvedAssets
      : first;
  const assetsC5 = filing.facts.find((f) => f.row_id === assetsC6.row_id && f.column_class === COMPARATIVE);
  const chain = [evidence("restated_opening_balance_sheet_col6", assetsC6)];
  if (assetsC5) chain.push(evidence("restated_prior_period_balance_sheet_col5", assetsC5));

  const compared = restatedLines(filing, context);
  const lines = compared.status === "ok" ? compared.value : col6.map((f) => ({ restated: f, previous: undefined }));
  const changed = compared.status === "ok" ? compared.value.filter((l) => l.changed) : null;
  const steps: Calculation["steps"] = [];
  const prior = context.priorYearEnd;
  const cpi =
    compared.status === "ok" && prior !== null
      ? restatementCpi(filing, prior, cpiBetween(filing, context.priorYearEnd, context.cpi))
      : null;
  if (cpi !== null && cpi.step !== null) steps.push(cpi.step);
  for (const l of lines) {
    const f = (l.restated ?? l.previous) as ParsedFinancialFact;
    const row = f.row_id.split("-").pop();
    if (l.restated) {
      steps.push({
        id: `restated_${row}`,
        label: `${f.label_tr} (yeniden düzenlenmiş açılış)`,
        value: readValue(filing, l.restated),
      });
    }
    if (cpi === null || prior === null || !("change" in l)) continue;
    if (l.previous) {
      steps.push({
        id: `previous_${row}`,
        label: `${f.label_tr} (önceki yıl sonu raporunda)`,
        value: readValue(prior, l.previous),
      });
    }
    // An empty cell has no step and no term: a line that is new, or no longer there, changes by its whole amount.
    const factor = cpi.formula === null ? "" : ` * ${cpi.formula}`;
    const terms = [l.restated && `restated_${row}`, l.previous && `previous_${row}${factor}`];
    steps.push({
      id: `change_${row}`,
      label: `${f.label_tr}: TÜFE düzeltmesi dışındaki değişim`,
      formula: l.restated ? terms.filter(Boolean).join(" - ") : `0 - ${terms[1]}`,
      result: l.change.toString(),
    });
  }
  if (assetsC5) {
    steps.push({
      id: "total_assets_prior_period",
      label: `${assetsC5.label_tr} (önceki dönem)`,
      value: readValue(filing, assetsC5),
    });
  }
  steps.push({
    id: "restated_line_count",
    label: "Yeniden düzenlenmiş bilanço kalemi sayısı",
    formula: "count(restated_*)",
    result: String(col6.length),
  });
  if (changed !== null) {
    steps.push({
      id: "changed_line_count",
      label: "TÜFE düzeltmesi dışında değişen kalem sayısı (yuvarlama payı %0,01 ve 2 birim)",
      formula: "count(change_*)",
      result: String(changed.length),
    });
  }

  return {
    signal_id: `sig_${filing.year}_${filing.quarter}_${filing.company_code}_restatement_tripwire`,
    company_code: filing.company_code,
    raw_ticker_group: filing.raw_ticker_group,
    period: `${filing.year}-Q${filing.quarter}`,
    disclosure_id: filing.disclosure_id,
    signal_type: "RETROSPECTIVE_RESTATEMENT_TRIPWIRE",
    neutral_title: "Geçmiş Dönem Finansal Tablolarda Yeniden Düzenleme / Sınıflandırma (3. Bilanço Kolonu)",
    severity_rank_score: col6.length,
    summary_metrics: {
      restated_balance_sheet_line_count: col6.length,
      third_column_period_label: assetsC6.period_label,
      ...(changed === null ? {} : { changed_balance_sheet_line_count: changed.length }),
    },
    evidence_chain: chain,
    formula: "count(BALANCE_SHEET.col-order-class-6 != 0) > 0 [TMS 1.40A]",
    calculation: {
      formula: "count(restated balance sheet lines)",
      definition: definition("restated_comparatives", config),
      steps,
    },
    llm_constraints: { ...LLM_CONSTRAINTS },
  };
}
