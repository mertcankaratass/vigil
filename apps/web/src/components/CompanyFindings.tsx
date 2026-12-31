import type { CompanyDetail, Finding } from "@vigil/api-types";
import Link from "next/link";
import { TEMPLATE_LABELS } from "../lib/companies.ts";
import { newestQuarterFirst, reportsWithoutFindings, ruleCoverage } from "../lib/company-findings.ts";
import { companyReportHref, reportLabel } from "../lib/company-page.ts";
import { findingListHref } from "../lib/finding-filters.ts";
import { formatValue } from "../lib/values.ts";
import { QUALITY_REASONS } from "./DataQualityBadge.tsx";
import { Table } from "./primitives.tsx";

/**
 * The company's findings (#536), newest quarter first, each linked to its card. Without any, it says which case it is:
 * the rules do not cover the template, a report failed a check, or nothing passed the thresholds. A report that failed
 * a check is named next to findings of other quarters too, so its silence is not read as "nothing changed".
 */
export function CompanyFindings({ company, findings }: { company: CompanyDetail; findings: readonly Finding[] }) {
  const coverage = ruleCoverage(company.template);
  const { blocked, othersChecked } = reportsWithoutFindings(company);
  return (
    <>
      {findings.length > 0 && (
        <>
          <Table caption="Şirketin bulguları">
            <thead>
              <tr>
                <th scope="col">Bulgu</th>
                <th scope="col">Dönem</th>
                <th scope="col" className="statement-amount">
                  Büyüklük
                </th>
              </tr>
            </thead>
            <tbody>
              {newestQuarterFirst(findings).map((f) => (
                <tr key={`${f.document_id}-${f.rule}`}>
                  <td>
                    <Link href={`/bulgular/${encodeURIComponent(f.id)}`}>{f.title}</Link>
                    <p className="muted">{f.headline}</p>
                  </td>
                  <td>
                    {f.year} · {f.quarter}. çeyrek
                  </td>
                  <td className="statement-amount">{formatValue(f.size)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <p>
            <Link href={findingListHref({ company: company.code })}>Bulgu listesinde göster</Link>
          </p>
        </>
      )}
      {findings.length === 0 && coverage === "none" && (
        <p className="notice">
          Bulgu kuralları {TEMPLATE_LABELS[company.template].toLocaleLowerCase("tr-TR")} şablonunu kapsamıyor; bu şirket
          için bulgu üretilmez. <Link href="/metodoloji#bulgular">Kurallar ve kapsamları</Link>
        </p>
      )}
      {coverage !== "none" && blocked.length > 0 && (
        <div className="notice notice-warning">
          <p>Şu raporlar için bulgu üretilmedi:</p>
          <ul>
            {blocked.map((r) => (
              <li key={r.document_id}>
                <Link href={companyReportHref(company.code, r.document_id)}>{reportLabel(r)}</Link>:{" "}
                {QUALITY_REASONS[r.quality]}
              </li>
            ))}
          </ul>
        </div>
      )}
      {findings.length === 0 && coverage !== "none" && othersChecked && (
        <div className="notice">
          <p>
            {blocked.length > 0 ? "Diğer raporlarda" : "Yüklü raporlarda"} uygulanan kuralların eşiklerini aşan bir
            değişim yok.
          </p>
          <p className="muted">
            {coverage === "restated_only"
              ? `${TEMPLATE_LABELS[company.template]} şablonunda yalnızca yeniden düzenlenmiş karşılaştırmalı kalemler kuralı (S3) uygulanır. `
              : "Brüt marj (S1) ve kâr–nakit (S2) kuralları mali kuruluşlara, holdinglere ve türü belirlenmemiş şirketlere uygulanmaz. "}
            <Link href="/metodoloji#bulgular">Eşikler ve metodoloji</Link>
          </p>
        </div>
      )}
    </>
  );
}
