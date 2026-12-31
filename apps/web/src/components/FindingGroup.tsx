import type { Finding, ListResponse, RuleId, Template } from "@vigil/api-types";
import Link from "next/link";
import { type FindingListQuery, findingListHref } from "../lib/finding-filters.ts";
import { coversTemplate, type MissingQuarter, SCOPE_NOTES, SIZE_NOTES } from "../lib/finding-groups.ts";
import { FINDING_DEFINITIONS } from "../lib/methodology.ts";
import { formatQuarter } from "../lib/settings-ui.ts";
import { formatValue } from "../lib/values.ts";
import { Table } from "./primitives.tsx";

/** `-%4,69` stays on one line: a break after the minus would read as a positive number. */
const keepMinus = (text: string) => text.replaceAll("-%", "-\u2060%");

/** Why a rule has no result, or an incomplete one, for some quarters: which quarter to load. */
function MissingNote({ rule, missing }: { rule: RuleId; missing: readonly MissingQuarter[] }) {
  if (missing.length === 0) return null;
  const what = rule === "restated_comparatives" ? "kaç kalemin değiştiği hesaplanamaz" : "bu kural hesaplanamadı";
  return (
    <div className="notice">
      <ul className="plain-list">
        {missing.map(({ needed, quarters }) => (
          <li key={needed}>
            {quarters.map(formatQuarter).join(", ")}: {what}. Bunun için {formatQuarter(needed)} raporları da gerekli;
            bu raporlar yüklü değil.
          </li>
        ))}
      </ul>
      <p>
        <Link href="/ayarlar">Ayarlar sayfasından dönem ekleyin</Link>
      </p>
    </div>
  );
}

/**
 * One rule's findings (#535), in the chosen order. `query` has the quarter shown, so a link to the rest of the group
 * stays on it when a newer quarter is loaded meanwhile.
 */
export function FindingGroup({
  rule,
  findings,
  missing,
  quarters,
  template,
  query,
}: {
  rule: RuleId;
  findings: ListResponse<Finding>;
  missing: readonly MissingQuarter[];
  /** The quarters shown. */
  quarters: readonly string[];
  /** The template all findings shown have, when one is known. */
  template: Template | undefined;
  query: FindingListQuery;
}) {
  const definition = FINDING_DEFINITIONS.find((d) => d.id === rule);
  const title = definition?.title ?? rule;
  const covered = template === undefined || coversTemplate(rule, template);
  const computed = rule === "restated_comparatives" || missing.flatMap((m) => m.quarters).length < quarters.length;
  return (
    <section className="page-stack" aria-label={title} id={rule}>
      <h2>
        {title} <span className="muted">· {findings.total} bulgu</span>
      </h2>
      <p className="muted">
        {covered
          ? SCOPE_NOTES[rule]
          : `Bu kural ${query.template ? "seçili şablonu" : "bu şirketin şablonunu"} kapsamaz.`}{" "}
        <Link href={`/metodoloji#${rule}`}>{definition?.code ?? rule} eşikleri ve formülü</Link>
      </p>
      <MissingNote rule={rule} missing={missing} />
      {/* Not "no change": the rule also skips companies, and reports a check stopped. */}
      {findings.total === 0 && covered && computed && (
        <p>{missing.length > 0 ? "Diğer dönemlerde listelenecek" : "Listelenecek"} bulgu yok.</p>
      )}
      {findings.total > 0 && findings.items.length === 0 && <p>Bu sayfada bulgu yok; önceki sayfalara bakın.</p>}
      {findings.items.length > 0 && (
        <>
          <p className="muted">{SIZE_NOTES[rule]}</p>
          <Table caption={title}>
            <thead>
              <tr>
                <th scope="col">Şirket</th>
                <th scope="col">Bulgu</th>
                <th scope="col">Dönem</th>
                <th scope="col" className="statement-amount">
                  Büyüklük
                </th>
              </tr>
            </thead>
            <tbody>
              {findings.items.map((item) => (
                <tr key={`${item.document_id}-${item.rule}`}>
                  <th scope="row">
                    <Link href={`/sirketler/${encodeURIComponent(item.company_code)}`}>{item.company_code}</Link>
                    <p className="muted">{item.company_title ?? "Unvan bilgisi yok"}</p>
                  </th>
                  <td>
                    <Link href={`/bulgular/${encodeURIComponent(item.id)}`}>{keepMinus(item.headline)}</Link>
                  </td>
                  <td>{formatQuarter(`${item.year}-${item.quarter}`)}</td>
                  <td className="statement-amount">{formatValue(item.size)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
      {query.rule === undefined && findings.total > findings.items.length && (
        <p>
          <Link href={findingListHref({ ...query, rule, cursor: undefined })} className="button">
            Tümünü göster ({findings.total})<span className="sr-only">: {title}</span>
          </Link>
        </p>
      )}
    </section>
  );
}
