/**
 * Data preparation for the gross margin chart (#238): extracts 3-month and cumulative gross margin
 * series from `MetricsResponse` items, preserving missing/not-computable gaps (never filling with 0)
 * and resolving each point's KAP source link.
 */
import type { CompanyDetail, Metric, MetricsResponse, Value } from "@vigil/api-types";
import { companyReportHref } from "./company-page.ts";
import { formatValue, metricFormat } from "./values.ts";

export interface MarginPointValue {
  /** Ratio as returned by the API (e.g. 0.21543). */
  ratio: number;
  /** Percentage for plotting (e.g. 21.543). */
  percent: number;
  /** Turkish formatted percentage (e.g. "%21,54"). */
  label: string;
  /** KAP filing URL when present in the calculation inputs, otherwise the company report URL. */
  sourceUrl: string;
  /** True when `sourceUrl` points outside the app (KAP). */
  external: boolean;
}

export interface MarginQuarterPoint {
  quarterKey: string;
  label: string;
  documentId: string;
  reportHref: string;
  threeMonth: MarginPointValue | null;
  cumulative: MarginPointValue | null;
}

function resolveSourceUrl(value: Value, fallbackHref: string): { url: string; external: boolean } {
  if ("source" in value && value.source?.url) return { url: value.source.url, external: true };
  if ("calculation" in value && value.calculation) {
    for (const step of value.calculation.steps) {
      if ("value" in step && "source" in step.value && step.value.source?.url) {
        return { url: step.value.source.url, external: true };
      }
    }
  }
  return { url: fallbackHref, external: false };
}

function toPointValue(metric: Metric | undefined, fallbackHref: string): MarginPointValue | null {
  if (!metric || metric.value.status !== "ok") return null;
  const ratio = Number(metric.value.value);
  if (!Number.isFinite(ratio)) return null;
  const { url, external } = resolveSourceUrl(metric.value, fallbackHref);
  return {
    ratio,
    percent: ratio * 100,
    label: formatValue(metric.value, metricFormat("gross_margin")),
    sourceUrl: url,
    external,
  };
}

type CompanyReport = CompanyDetail["reports"][number];

/** Pick at most one (latest) report per quarter from a newest-first report list. */
export function pickQuarterReports(reports: readonly CompanyReport[], maxQuarters = 8): CompanyReport[] {
  const seen = new Set<string>();
  const picked: CompanyReport[] = [];
  for (const report of reports) {
    const key = `${report.year}-${report.quarter}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(report);
    if (picked.length >= maxQuarters) break;
  }
  return picked;
}

/** Build a chronologically ordered gross margin series from per-report metrics API responses. */
export function buildMarginSeries(responses: readonly MetricsResponse[]): MarginQuarterPoint[] {
  const points: (MarginQuarterPoint & { year: number; quarter: number })[] = [];

  for (const res of responses) {
    const reportHref = companyReportHref(res.company_code, res.document_id);
    const grossMargins = res.metrics.filter((m) => m.id === "gross_margin" && m.value.status === "ok");
    const matchesEnd = (m: Metric) => res.period_end === null || m.value.period?.end === res.period_end;

    const threeMonthMetric = grossMargins.find((m) => m.value.period?.type === "three_month" && matchesEnd(m));
    const cumulativeMetric = grossMargins.find((m) => m.value.period?.type === "cumulative" && matchesEnd(m));

    const threeMonth = toPointValue(threeMonthMetric, reportHref);
    const cumulative = toPointValue(cumulativeMetric, reportHref);

    if (threeMonth === null && cumulative === null) continue;

    points.push({
      year: res.year,
      quarter: res.quarter,
      quarterKey: `${res.year}-${res.quarter}`,
      label: `${res.year}/${res.quarter}`,
      documentId: res.document_id,
      reportHref,
      threeMonth,
      cumulative,
    });
  }

  return points
    .sort((a, b) => a.year - b.year || a.quarter - b.quarter)
    .map(({ year: _y, quarter: _q, ...point }) => point);
}
