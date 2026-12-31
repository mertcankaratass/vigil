/**
 * The finding list's groups (#535), one per rule. Each rule measures size in its own unit, so findings are ordered
 * within a rule and never across rules (`docs/API.md`). A rule that needs an earlier report than the loaded ones could
 * not be computed for the quarter; that is said, because an empty group would read as "nothing changed".
 */
import type { RuleId, Template } from "@vigil/api-types";
import { ruleCoverage } from "./company-findings.ts";

/** Findings shown per rule while all rules are shown; the rest is behind the group's link. */
export const GROUP_SIZE = 10;

/** What a rule's size is, and what orders it when that is something else. */
export const SIZE_NOTES: Readonly<Record<RuleId, string>> = {
  gross_margin_change:
    "Büyüklük: marj değişimi, yüzde puan. Büyüklüğe göre sıralama, artış ve azalışı birlikte mutlak değere göre yapar.",
  profit_cash_divergence:
    "Büyüklük: kâr ile nakit akışı arasındaki fark, TL. Büyüklüğe göre sıralama, farkın ortalama toplam varlıklara oranına göredir.",
  restated_comparatives: "Büyüklük: yeniden sunulan bilanço kalemi sayısı.",
};

const REAL_SECTOR =
  "Kapsam: genel şablon. KAP'ta mali kuruluş sayılan şirketler (çoğu holding dahil) ve türü belirlenemeyen şirketler için hesaplanmaz.";

/** Which reports a rule reads (decision 0017). Without it an empty group would read as "no company changed". */
export const SCOPE_NOTES: Readonly<Record<RuleId, string>> = {
  gross_margin_change: REAL_SECTOR,
  profit_cash_divergence: REAL_SECTOR,
  restated_comparatives: "Kapsam: genel, holding ve sigorta şablonları.",
};

/** Whether a rule reads reports of this template. */
export function coversTemplate(rule: RuleId, template: Template): boolean {
  const coverage = ruleCoverage(template);
  return coverage === "all" || (coverage === "restated_only" && rule === "restated_comparatives");
}

/** The quarter whose report a rule needs besides the report itself, or null when it needs none (decisions 0014, 0018). */
export function neededQuarter(rule: RuleId, quarter: string): string | null {
  const [year = 0, q = 0] = quarter.split("-").map(Number);
  switch (rule) {
    case "gross_margin_change": // the fourth quarter is the year less nine months
      return q === 4 ? `${year}-3` : null;
    case "profit_cash_divergence": // twelve months, which a year-end report has itself
      return q === 4 ? null : `${year - 1}-4`;
    case "restated_comparatives": // only for how much each line changed; the finding is there without it
      return `${year - 1}-4`;
  }
}

export interface MissingQuarter {
  /** The quarters shown that need it, in the order given. */
  quarters: string[];
  needed: string;
}

/** Of the quarters shown, those for which `rule` lacks a report because no report of the needed quarter is loaded. */
export function missingQuarters(rule: RuleId, shown: readonly string[], loaded: readonly string[]): MissingQuarter[] {
  const out = new Map<string, string[]>();
  for (const quarter of shown) {
    const needed = neededQuarter(rule, quarter);
    if (needed === null || loaded.includes(needed)) continue;
    out.set(needed, [...(out.get(needed) ?? []), quarter]);
  }
  return [...out].map(([needed, quarters]) => ({ needed, quarters }));
}
