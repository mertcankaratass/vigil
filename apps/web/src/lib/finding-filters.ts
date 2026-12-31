/**
 * The finding list's filters and sort, kept in the URL (#241) so a filtered list can be reloaded and shared:
 * `/bulgular?rule=gross_margin_change&quarter=2026-2&sort=-date`. Values the API would refuse are dropped here, so a
 * hand-edited link still opens the list rather than an error.
 *
 * Without a quarter the page opens on the latest one (#535), or on all of them for one company; `quarter=all` asks for
 * all of them.
 */
import type { FindingFilters, RuleId, Template } from "@vigil/api-types";
import { TEMPLATE_LABELS } from "./companies.ts";
import { FINDING_DEFINITIONS } from "./methodology.ts";

export const RULE_OPTIONS: readonly { value: RuleId; label: string }[] = FINDING_DEFINITIONS.map((d) => ({
  value: d.id,
  label: d.title,
}));

export const TEMPLATE_OPTIONS: readonly { value: Template; label: string }[] = (
  Object.entries(TEMPLATE_LABELS) as [Template, string][]
).map(([value, label]) => ({ value, label }));

/** The API's sort fields (`docs/API.md`, findings): `size` and `date`, `-` for descending. */
export const SORT_OPTIONS = [
  { value: "-size", label: "Büyüklük (büyükten küçüğe)" },
  { value: "size", label: "Büyüklük (küçükten büyüğe)" },
  { value: "-date", label: "Tarih (yeniden eskiye)" },
  { value: "date", label: "Tarih (eskiden yeniye)" },
] as const;
export type FindingSort = (typeof SORT_OPTIONS)[number]["value"];
export const DEFAULT_SORT: FindingSort = "-size";

/** The URL's value for every quarter. The API has no such value: it is left out of the request. */
export const ALL_QUARTERS = "all";

export interface FindingListQuery {
  rule?: RuleId;
  template?: Template;
  /** `YYYY-Q`, e.g. `2026-2`, or `ALL_QUARTERS`; without it the page chooses. */
  quarter?: string;
  /** Any code of the company, e.g. `KATMR` (#536). */
  company?: string;
  sort: FindingSort;
  cursor?: string;
}

type SearchParams = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
const oneOf = <T extends string>(v: string | undefined, allowed: readonly { value: T }[]) =>
  allowed.find((o) => o.value === v)?.value;

/** The list's query from the page's URL; unknown or malformed values are left out. */
export function parseFindingListQuery(params: SearchParams): FindingListQuery {
  const quarter = first(params.quarter);
  const company = first(params.company);
  const cursor = first(params.cursor);
  return {
    rule: oneOf(first(params.rule), RULE_OPTIONS),
    template: oneOf(first(params.template), TEMPLATE_OPTIONS),
    quarter: quarter && (quarter === ALL_QUARTERS || /^\d{4}-[1-4]$/.test(quarter)) ? quarter : undefined,
    company: company && /^[A-Za-z0-9-]+$/.test(company) ? company.toUpperCase() : undefined,
    sort: oneOf(first(params.sort), SORT_OPTIONS) ?? DEFAULT_SORT,
    cursor,
  };
}

/** What the API is asked for. */
export function toFindingFilters(q: FindingListQuery): FindingFilters {
  return {
    ...(q.rule ? { rule: q.rule } : {}),
    ...(q.template ? { template: q.template } : {}),
    ...(q.quarter && q.quarter !== ALL_QUARTERS ? { quarter: q.quarter } : {}),
    ...(q.company ? { company: q.company } : {}),
    sort: q.sort,
    ...(q.cursor ? { cursor: q.cursor } : {}),
  };
}

export const hasFilters = (q: FindingListQuery) => Boolean(q.rule || q.template || q.quarter || q.company);

/** A link to the list with this query; the default sort and empty values are left out, in a fixed order. */
export function findingListHref(q: Partial<FindingListQuery>): string {
  const params = new URLSearchParams();
  if (q.rule) params.set("rule", q.rule);
  if (q.template) params.set("template", q.template);
  if (q.quarter) params.set("quarter", q.quarter);
  if (q.company) params.set("company", q.company);
  if (q.sort && q.sort !== DEFAULT_SORT) params.set("sort", q.sort);
  if (q.cursor) params.set("cursor", q.cursor);
  const s = params.toString();
  return s ? `/bulgular?${s}` : "/bulgular";
}
