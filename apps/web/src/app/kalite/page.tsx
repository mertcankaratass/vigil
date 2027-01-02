import type { Quality, QualityQuarter, QualityResponse } from "@vigil/api-types";
import type { Metadata } from "next";
import Link from "next/link";
import { DataQualityBadge, QUALITY_REASONS } from "../../components/DataQualityBadge.tsx";
import { EmptyState } from "../../components/EmptyState.tsx";
import { ErrorState } from "../../components/ErrorState.tsx";
import { Table } from "../../components/primitives.tsx";
import { QualityChart } from "../../components/QualityChart.tsx";
import { ApiClientError, api } from "../../lib/api.ts";
import { companyReportHref } from "../../lib/company-page.ts";
import { failedCheck, QUALITY_LABELS, reportOfFile, withoutFindings } from "../../lib/quality.ts";
import { formatQuarter } from "../../lib/settings-ui.ts";

export const metadata: Metadata = { title: "Veri kalitesi" };
export const dynamic = "force-dynamic";

const STATUSES = Object.keys(QUALITY_LABELS) as Quality[];

type QualityFile = QualityQuarter["files"][number];

/** Why the report has its status. The API's reason for a failed check names the check by its id. */
const reasonOf = ({ status, reason }: QualityFile) =>
  (status === "fail" ? failedCheck(reason) : status === "known_error" ? reason : null) ?? QUALITY_REASONS[status];

/** The company, and the document id: a company can have two reports in a quarter. */
function ReportLink({ file }: { file: string }) {
  const report = reportOfFile(file);
  if (report === null) return file;
  return (
    <Link href={companyReportHref(report.code, report.documentId)}>
      {report.code} <span className="muted">{report.documentId}</span>
    </Link>
  );
}

/**
 * Quality overview (#171): the state of the data on this computer. Every loaded quarter, newest first, with the counts
 * of `bun run quality`, then the reports that get no findings with the check they failed, then the ones for which no
 * checks are defined. Each report links to its company page.
 */
export default async function QualityPage() {
  let data: QualityResponse | null = null;
  let error: string | null = null;
  try {
    data = await api.quality();
  } catch (cause) {
    if (!(cause instanceof ApiClientError)) throw cause;
    error = cause.message;
  }
  const quarters = [...(data?.quarters ?? [])].sort((a, b) => b.quarter.localeCompare(a.quarter));
  const shown = STATUSES.filter((s) => quarters.some((q) => (q.counts[s] ?? 0) > 0));
  const blocked = quarters.flatMap((q) =>
    q.files.filter((f) => withoutFindings(f.status)).map((f) => ({ ...f, quarter: q.quarter })),
  );
  const unchecked = quarters
    .map((q) => ({ quarter: q.quarter, files: q.files.filter((f) => f.status === "not_checked") }))
    .filter((q) => q.files.length > 0);
  const latest = quarters[0];

  return (
    <div className="page-stack">
      <h1>Veri kalitesi</h1>
      <p className="muted">
        Vigil, yüklü raporlardaki rakamların birbirini tutup tutmadığını kontrol eder. Okunamayan dosyalar burada
        sayılmaz. <Link href="/metodoloji#kontroller">Kontroller neyi karşılaştırır?</Link>
      </p>
      {error && <ErrorState message={error} />}
      {data && !latest && <EmptyState title="Yüklü rapor yok." action={<Link href="/kurulum">Dönem indirin</Link>} />}
      {latest && (
        <>
          <section className="page-stack" aria-label="Dönemler">
            <h2>Dönemler</h2>
            <p className="muted">Son dönem: {formatQuarter(latest.quarter)}</p>
            <QualityChart data={shown.map((s) => ({ label: QUALITY_LABELS[s], count: latest.counts[s] ?? 0 }))} />
            <Table caption="Dönemlere göre rapor sayıları">
              <thead>
                <tr>
                  <th scope="col">Dönem</th>
                  <th scope="col">Rapor</th>
                  {shown.map((s) => (
                    <th key={s} scope="col">
                      {QUALITY_LABELS[s]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {quarters.map((q) => (
                  <tr key={q.quarter}>
                    <th scope="row">{formatQuarter(q.quarter)}</th>
                    <td>{STATUSES.reduce((n, s) => n + (q.counts[s] ?? 0), 0)}</td>
                    {shown.map((s) => (
                      <td key={s}>{q.counts[s] ?? 0}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </Table>
          </section>

          <section className="page-stack" aria-label="Kontroller nedeniyle bulgu üretilmeyen raporlar">
            <h2>Kontroller nedeniyle bulgu üretilmeyen raporlar</h2>
            {blocked.length === 0 ? (
              <EmptyState title="Böyle bir rapor yok." />
            ) : (
              <>
                <p className="muted">
                  Bu raporlar şirket sayfasında gösterilir, ama bulgu üretmez. Birden çok kontrol geçmediyse ilki
                  yazılır.
                </p>
                <Table caption="Kontroller nedeniyle bulgu üretilmeyen raporlar ve nedenleri">
                  <thead>
                    <tr>
                      <th scope="col">Şirket</th>
                      <th scope="col">Dönem</th>
                      <th scope="col">Durum</th>
                      <th scope="col">Neden</th>
                    </tr>
                  </thead>
                  <tbody>
                    {blocked.map((f) => (
                      <tr key={f.file}>
                        <th scope="row">
                          <ReportLink file={f.file} />
                        </th>
                        <td>{formatQuarter(f.quarter)}</td>
                        <td>
                          <DataQualityBadge quality={f.status} />
                        </td>
                        <td>{reasonOf(f)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </>
            )}
          </section>

          {unchecked.length > 0 && (
            <section className="page-stack" aria-label="Kontrol edilmeyen raporlar">
              <h2>Kontrol edilmeyen raporlar</h2>
              <p className="muted">
                Banka, katılım bankası, finans ve sigorta şirketleri için tutarlılık kontrolleri henüz tanımlı değil.
                Rakamları şirket sayfasında görünür, ama kontrol edilmemiştir. Kontrolün gerektirdiği satırlar
                bulunmayan başka raporlar da burada yer alabilir.
              </p>
              {unchecked.map((q) => (
                <details key={q.quarter}>
                  <summary>
                    {formatQuarter(q.quarter)}: {q.files.length} rapor
                  </summary>
                  <ul className="quality-reports">
                    {q.files.map((f) => (
                      <li key={f.file}>
                        <ReportLink file={f.file} />
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
