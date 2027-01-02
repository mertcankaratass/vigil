import type { Finding, ListResponse, Meta, RuleId, Template } from "@vigil/api-types";
import type { Metadata } from "next";
import Link from "next/link";
import { EmptyFindings } from "../../components/EmptyFindings.tsx";
import { EmptyState } from "../../components/EmptyState.tsx";
import { ErrorState } from "../../components/ErrorState.tsx";
import { FindingGroup } from "../../components/FindingGroup.tsx";
import { Popover } from "../../components/Popover.tsx";
import { ApiClientError, api } from "../../lib/api.ts";
import {
  ALL_QUARTERS,
  findingListHref,
  hasFilters,
  parseFindingListQuery,
  RULE_OPTIONS,
  SORT_OPTIONS,
  TEMPLATE_OPTIONS,
  toFindingFilters,
} from "../../lib/finding-filters.ts";
import { coversTemplate, GROUP_SIZE, missingQuarters } from "../../lib/finding-groups.ts";
import { mockApiEnabled } from "../../lib/mock-mode.ts";
import { formatQuarter } from "../../lib/settings-ui.ts";

export const metadata: Metadata = { title: "Bulgular" };
export const dynamic = "force-dynamic";

/** The template of a company typed into the filter; null for a code Vigil has no report of. */
async function companyTemplate(code: string): Promise<Template | null> {
  try {
    return (await api.company(code)).template;
  } catch (cause) {
    if (cause instanceof ApiClientError && cause.code === "not_found") return null;
    throw cause;
  }
}

/**
 * The finding list (#81, #241): filters (rule, template, quarter, company) and sort (size, date) are a plain GET form, so they
 * live in the URL, survive a reload and can be shared, and the page works without JavaScript.
 *
 * It opens on the latest loaded quarter, with one group per rule and the first findings of each (#535). A chosen rule is
 * shown alone, in pages. For one company it opens on every quarter, as the company page's link expects (#536).
 */
export default async function FindingsPage({
  searchParams,
}: {
  /** Next.js always passes it; optional so the page can be rendered on its own (tests). */
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = parseFindingListQuery((await searchParams) ?? {});
  let meta: Meta | null = null;
  let groups: { rule: RuleId; findings: ListResponse<Finding> }[] | null = null;
  let error: string | null = null;
  // What the rules' coverage is judged by: the chosen template, or the chosen company's.
  let template: Template | undefined = query.template;
  let unknownCompany = false;
  // The quarter shown, which the page's links keep.
  let shown = query;
  try {
    meta = await api.meta();
    const latest = meta.quarters
      .map((q) => q.quarter)
      .sort()
      .at(-1);
    shown = { ...query, quarter: query.quarter ?? (query.company ? ALL_QUARTERS : latest) };
    const filters = toFindingFilters(shown);
    const rules = query.rule ? [query.rule] : RULE_OPTIONS.map((o) => o.value);
    groups = await Promise.all(
      rules.map(async (rule) => ({
        rule,
        findings: await api.findings(query.rule ? filters : { ...filters, rule, limit: GROUP_SIZE, cursor: undefined }),
      })),
    );
    if (query.company) {
      const known = await companyTemplate(query.company);
      unknownCompany = known === null;
      template ??= known ?? undefined;
    }
  } catch (cause) {
    if (!(cause instanceof ApiClientError)) throw cause;
    error = cause.message;
  }
  const loaded = [...(meta?.quarters.map((q) => q.quarter) ?? [])].sort().reverse();
  const quarters = [...loaded];
  if (query.quarter && query.quarter !== ALL_QUARTERS && !loaded.includes(query.quarter))
    quarters.unshift(query.quarter);
  const one = shown.quarter && shown.quarter !== ALL_QUARTERS ? shown.quarter : null;
  const reports = one === null ? null : (meta?.quarters.find((q) => q.quarter === one)?.files ?? 0);
  const total = groups?.reduce((n, g) => n + g.findings.total, 0) ?? 0;
  const quartersShown = one === null ? loaded : [one];
  // S3 finds without the earlier report; only its findings lack something.
  const missingFor = ({ rule, findings }: { rule: RuleId; findings: ListResponse<Finding> }) => {
    const covered = template === undefined || coversTemplate(rule, template);
    const applies = covered && (rule !== "restated_comparatives" || findings.total > 0);
    return applies ? missingQuarters(rule, quartersShown, loaded) : [];
  };
  const page = query.rule ? groups?.[0]?.findings : undefined;

  return (
    <div className="page-stack">
      <div className="page-heading">
        <h1>Bulgular</h1>
        {mockApiEnabled && (
          <Popover label="Veri kaynağı">
            <p>Bu görünüm, geliştirme için seçilmiş KAP bildirimlerinden örnek veriler gösterir.</p>
          </Popover>
        )}
      </div>

      {/* The key makes the selects follow a link on this page: React keeps their old choice otherwise. */}
      <form
        key={findingListHref(shown)}
        autoComplete="off" // the browser would restore an applied choice when the reader goes back
        method="get"
        action="/bulgular"
        className="filter-form"
        aria-label="Bulguları süz ve sırala"
      >
        {/* Each label wraps its select, so no element id is needed (a server component has no useId). */}
        <label className="form-field">
          <span className="form-field-label">Kural</span>
          <select name="rule" className="text-input" defaultValue={query.rule ?? ""}>
            <option value="">Tümü</option>
            {RULE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span className="form-field-label">Şablon</span>
          <select name="template" className="text-input" defaultValue={query.template ?? ""}>
            <option value="">Tümü</option>
            {TEMPLATE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span className="form-field-label">Dönem</span>
          <select name="quarter" className="text-input" defaultValue={shown.quarter ?? ""}>
            {/* Without an answer from the API the latest quarter is not known. */}
            {shown.quarter === undefined && <option value="">Son dönem</option>}
            <option value={ALL_QUARTERS}>Tüm dönemler</option>
            {quarters.map((q) => (
              <option key={q} value={q}>
                {formatQuarter(q)}
              </option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span className="form-field-label">Şirket kodu</span>
          <input name="company" className="text-input" defaultValue={query.company ?? ""} placeholder="Tümü" />
        </label>
        <label className="form-field">
          <span className="form-field-label">Sıralama</span>
          <select name="sort" className="text-input" defaultValue={query.sort}>
            {SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <div className="button-row">
          <button type="submit" className="button button-primary">
            Uygula
          </button>
          {hasFilters(query) && (
            <Link href={findingListHref({ sort: query.sort })} className="button">
              Filtreleri temizle
            </Link>
          )}
        </div>
      </form>

      {error && <ErrorState message={error} />}
      {groups && loaded.length === 0 && (
        <EmptyState title="Yüklü rapor yok." action={<Link href="/kurulum">Dönem indirin</Link>} />
      )}
      {groups && loaded.length > 0 && (
        <p className="muted">
          {one === null ? "Tüm dönemler" : formatQuarter(one)}
          {reports !== null && reports > 0 && ` · ${reports} rapor yüklü`} · {total} bulgu
        </p>
      )}
      {one !== null && loaded.length > 0 && reports === 0 && (
        <EmptyState
          title={`${formatQuarter(one)} raporları yüklü değil.`}
          action={<Link href="/ayarlar">Ayarlar sayfasından dönem ekleyin</Link>}
        />
      )}
      {unknownCompany && loaded.length > 0 && <EmptyState title={`${query.company} koduyla yüklü rapor yok.`} />}
      {groups &&
        loaded.length > 0 &&
        reports !== 0 &&
        !unknownCompany &&
        (total === 0 &&
        !hasFilters({ ...query, quarter: undefined }) &&
        groups.every((g) => missingFor(g).length === 0) ? (
          <EmptyFindings query={{ ...shown, quarter: one ?? undefined }} />
        ) : (
          groups.map((g) => (
            <FindingGroup
              key={g.rule}
              rule={g.rule}
              findings={g.findings}
              missing={missingFor(g)}
              quarters={quartersShown}
              template={template}
              query={{ ...shown, rule: query.rule }}
            />
          ))
        ))}
      {page && (query.cursor || page.next_cursor) && (
        <nav className="button-row" aria-label="Sayfalar">
          {query.cursor && (
            <Link href={findingListHref({ ...shown, cursor: undefined })} className="button">
              İlk sayfa
            </Link>
          )}
          {page.next_cursor && (
            <Link href={findingListHref({ ...shown, cursor: page.next_cursor })} className="button">
              Sonraki sayfa
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
