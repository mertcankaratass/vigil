/**
 * The company page's findings (#536): their order, and why a company has none. A report has no findings when it failed
 * a blocking check (decisions 0003, 0006), when the rules do not cover its template (decision 0017), or when nothing
 * passed the thresholds. The first two must not read as "nothing changed".
 */
import type { CompanyDetail, CompanyReport, Finding, Quality, Template } from "@vigil/api-types";
import { correctedBy } from "./company-page.ts";

/** Newest quarter first. The API sorts by publication date, and an old quarter can be corrected after a newer one. */
export const newestQuarterFirst = (findings: readonly Finding[]): Finding[] =>
  [...findings].sort((a, b) => b.year - a.year || b.quarter - a.quarter);

/**
 * The templates the rules cover, as `packages/core/src/signals.ts` applies them: S1 and S2 read the general template,
 * S3 also the holding and insurance ones.
 */
const RULE_COVERAGE: Readonly<Record<Template, "all" | "restated_only" | "none">> = {
  general: "all",
  holding: "restated_only",
  insurance: "restated_only",
  banks: "none",
  "par-banks": "none",
  finance: "none",
};

export const ruleCoverage = (template: Template) => RULE_COVERAGE[template];

/** Statuses with which the server computes no findings: a blocking check failed, or there are no values to compare. */
const WITHOUT_FINDINGS: ReadonlySet<Quality> = new Set(["fail", "known_error", "parse_error", "no_values"]);

/** The reports that count today (a corrected filing is replaced) and got no findings because of their quality. */
export function reportsWithoutFindings(company: Pick<CompanyDetail, "reports">): {
  blocked: CompanyReport[];
  /** Whether the rules could run on at least one other report. */
  othersChecked: boolean;
} {
  const replaced = correctedBy(company.reports);
  const current = company.reports.filter((r) => !replaced.has(r.document_id));
  const blocked = current.filter((r) => WITHOUT_FINDINGS.has(r.quality));
  return { blocked, othersChecked: blocked.length < current.length };
}
