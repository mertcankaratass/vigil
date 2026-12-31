/**
 * Turkish names of the codes the API uses (#537): templates, period types and calculation inputs, in one file, so no
 * internal name reaches a page. Metric names come with the API's answer (`Metric.label`).
 */
import type { PeriodType, Template } from "@vigil/api-types";

export const TEMPLATE_LABELS: Readonly<Record<Template, string>> = {
  general: "Genel",
  banks: "Banka",
  "par-banks": "Katılım bankası",
  finance: "Finans",
  holding: "Holding",
  insurance: "Sigorta",
};

export const PERIOD_TYPE_LABELS: Readonly<Record<PeriodType, { short: string; full: string }>> = {
  point_in_time: { short: "Dönem sonu", full: "Belirli bir tarih itibarıyla" },
  cumulative: { short: "Kümülatif", full: "Kümülatif (yıl başından itibaren)" },
  three_month: { short: "3 aylık", full: "3 aylık (tek çeyrek)" },
  ttm: { short: "Son 12 ay", full: "Son 12 ay (son dört çeyreğin toplamı)" },
};

/** Statement lines and metrics a calculation uses, as glossary codes (`docs/glossary.md`). */
const INPUT_NAMES: Readonly<Record<string, string>> = {
  current_assets: "Dönen varlıklar",
  current_liabilities: "Kısa vadeli yükümlülükler",
  inventories: "Stoklar",
  cash: "Nakit ve nakit benzerleri",
  financial_debt: "Finansal borçlar",
  "financial_debt:short_term": "Kısa vadeli borçlanmalar",
  "financial_debt:current_portion": "Uzun vadeli borçlanmaların kısa vadeli kısımları",
  "financial_debt:long_term": "Uzun vadeli borçlanmalar",
  equity: "Özkaynaklar",
  total_assets: "Toplam varlıklar",
  total_liabilities: "Toplam yükümlülükler",
  net_debt: "Net borç",
  revenue: "Hasılat",
  cost_of_sales: "Satışların maliyeti",
  gross_profit: "Brüt kâr",
  gross_margin: "Brüt marj",
  g_and_a: "Genel yönetim giderleri",
  selling_expenses: "Pazarlama giderleri",
  r_and_d: "Araştırma ve geliştirme giderleri",
  operating_profit: "Esas faaliyet kârı",
  d_and_a: "Amortisman ve itfa payları",
  ebitda_a: "FAVÖK (tanım A)",
  ebitda_b: "FAVÖK (tanım B)",
  ebitda_a_ttm: "Son 12 ay FAVÖK (tanım A)",
  net_profit: "Dönem kârı",
  cfo: "İşletme faaliyetlerinden nakit akışları",
  capex: "Maddi ve maddi olmayan duran varlık alımları",
  profit_in_cash_flow: "Nakit akış tablosundaki dönem kârı",
  working_capital_change: "İşletme sermayesindeki değişim",
  cpi_factor: "TÜFE katsayısı",
};

/** What follows the line in a code: `d_and_a:previous_year_to_date`. */
const INPUT_PERIODS: Readonly<Record<string, string>> = {
  three_month: "3 aylık",
  previous_year_to_date: "önceki çeyrek sonuna kadar",
  prior_year: "geçen yılın aynı dönemi",
  prior_year_to_date: "geçen yılın aynı dönemi",
  prior_year_end: "önceki yıl sonu",
  prior_full_year: "önceki tam yıl",
  numerator: "pay",
  denominator: "payda",
};

/**
 * The name of an input: `d_and_a:three_month` is "Amortisman ve itfa payları (3 aylık)". A code without a name is
 * returned as it is, so a new one is seen rather than hidden.
 */
export function inputName(code: string): string {
  const month = /^cpi:(\d{4})-(\d{2})$/.exec(code);
  if (month) return `TÜFE endeksi (${month[2]}.${month[1]})`;
  const whole = INPUT_NAMES[code];
  if (whole !== undefined) return whole;
  const [line = "", ...rest] = code.split(":");
  const name = INPUT_NAMES[line];
  const periods = rest.map((p) => INPUT_PERIODS[p]);
  if (name === undefined || periods.includes(undefined)) return code;
  const period = periods.join(", ");
  return name.endsWith(")") ? `${name.slice(0, -1)}, ${period})` : `${name} (${period})`;
}

/**
 * A reason's message with its dates and template as the reader knows them. The messages are stored with the metrics,
 * so they are changed here and not where they are written: old reports read the same as new ones.
 */
export function readableReason(message: string): string {
  const template = /(\S+) şablonunda tanımlı değil\.$/.exec(message)?.[1];
  // A general-template report without the statement in its usual form (GSDHO's cash flow), not a template without it.
  if (template === "general") return "Raporun ilgili tablosu Vigil'in okuduğu biçimde değil.";
  if (template !== undefined && template in TEMPLATE_LABELS) {
    return `${TEMPLATE_LABELS[template as Template]} şablonunda tanımlı değil.`;
  }
  return message
    .replace(/^\S+(?= hesaplanamadı\.$)/, inputName) // an input the API has no name for
    .replace(/\b(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g, "$3.$2.$1")
    .replace(/\b(\d{4})-(0[1-9]|1[0-2])\b(?!-)/g, "$2.$1");
}
