"use client";

/**
 * Version history for one financial statement line item and period (#170, decision 0002).
 * Fetches `GET /v1/companies/{code}/facts/{row}/versions` on demand, showing first reported and latest values,
 * every version with its report and publication time, and a neutral IAS 29 restatement explanation.
 */
import type { FactVersionsResponse, Period, Source } from "@vigil/api-types";
import Link from "next/link";
import { useState } from "react";
import { type ApiClient, ApiClientError, api } from "../lib/api.ts";
import { companyReportHref } from "../lib/company-page.ts";
import { formatPublishedAt } from "../lib/format.ts";
import { formatValue } from "../lib/values.ts";
import { Button } from "./primitives.tsx";

export interface FactVersionHistoryProps {
  source: Source;
  period?: Period;
  /** Replaceable in tests. */
  client?: Pick<ApiClient, "factVersions">;
}

export function FactVersionHistory({ source, period, client = api }: FactVersionHistoryProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<FactVersionsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadVersions = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await client.factVersions(source.company_code, source.row, {
        period_end: period?.end,
        period_start: period?.start ?? undefined,
        currency_part: period?.currency_part,
        consolidation: source.report.consolidation,
      });
      setData(response);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Sürüm geçmişi yüklenemedi.");
    } finally {
      setLoading(false);
    }
  };

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next && data === null && !loading) {
      void loadVersions();
    }
  };

  const first = data?.versions[0];
  const latest = data?.versions.at(-1);
  const hasMultiple = (data?.versions.length ?? 0) > 1;

  return (
    <div className="version-history">
      <Button onClick={handleToggle} aria-expanded={open}>
        {open ? "Sürüm geçmişini gizle" : "Sürüm geçmişi"}
      </Button>

      {open && (
        <div className="version-history-body">
          {loading && (
            <output className="muted" aria-live="polite">
              Sürüm geçmişi yükleniyor…
            </output>
          )}

          {error && (
            <div className="notice notice-error" role="alert">
              <p>{error}</p>
              <Button onClick={() => void loadVersions()}>Tekrar dene</Button>
            </div>
          )}

          {data && (
            <>
              {hasMultiple && first && latest && (
                <dl className="source-details version-summary">
                  <dt>İlk bildirilen</dt>
                  <dd>
                    {formatValue(first.value)} ({first.report.year}/{first.report.quarter})
                  </dd>
                  <dt>En güncel</dt>
                  <dd>
                    {formatValue(latest.value)} ({latest.report.year}/{latest.report.quarter})
                  </dd>
                </dl>
              )}

              <ol className="version-list">
                {data.versions.map((v) => (
                  <li key={`${v.version_no}-${v.report.document_id}`} className="version-item">
                    <span className="version-value">
                      <strong>{v.version_no}. sürüm:</strong> {formatValue(v.value)}
                    </span>
                    <span className="version-meta muted">
                      <Link href={companyReportHref(data.company_code, v.report.document_id)}>
                        {v.report.year}/{v.report.quarter}
                      </Link>
                      {" · "}
                      {v.report.document_id}
                      {v.report.published_at && ` · ${formatPublishedAt(v.report.published_at)}`}
                    </span>
                  </li>
                ))}
              </ol>

              <p className="muted version-note">
                {hasMultiple
                  ? "Sürüm farkları çoğunlukla TMS 29 enflasyon düzeltmesinden, sınıflandırmadan veya düzeltme bildirimlerinden kaynaklanır; bu değişiklikler tek başına hata değildir."
                  : "Bu kalem ve dönem için tek sürüm bildirildi."}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
