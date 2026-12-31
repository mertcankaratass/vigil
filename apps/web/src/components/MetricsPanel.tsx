import type { Calculation, Metric, MetricsResponse, Template } from "@vigil/api-types";
import { METRIC_DEFINITIONS } from "../lib/methodology.ts";
import { TEMPLATE_LABELS } from "../lib/names.ts";
import { formatValue, metricFormat } from "../lib/values.ts";
import { CalculationSteps } from "./CalculationSteps.tsx";
import { NotComputable } from "./NotComputable.tsx";
import { PeriodLabel } from "./PeriodLabel.tsx";

/** Where a metric is defined: its row of the methodology page, or the metric table when it has no row there. */
export const metricMethodologyHref = (definitionId: string) =>
  METRIC_DEFINITIONS.some((d) => d.id === definitionId) ? `/metodoloji#${definitionId}` : "/metodoloji#olcutler";

function Steps({ calculation, metric }: { calculation: Calculation; metric: Metric }) {
  return (
    <>
      <p>
        Formül: <code>{calculation.formula}</code> ·{" "}
        <a href={metricMethodologyHref(calculation.definition.id)}>Tanım ({calculation.definition.version})</a>
      </p>
      <CalculationSteps calculation={calculation} result={metric.value} format={metricFormat(metric.id)} />
    </>
  );
}

function MetricItem({ metric, periodEnd }: { metric: Metric; periodEnd: string | null }) {
  const { value } = metric;
  // The panel has a quarter's margin and last year's, both "3 aylık": only the dates tell them apart.
  const lastYear = value.period?.type === "three_month" && periodEnd !== null && value.period.end !== periodEnd;
  const period = value.period && (
    <>
      <PeriodLabel period={value.period} />
      {lastYear && <span className="muted"> bir yıl önceki aynı çeyrek</span>}
    </>
  );
  if (value.status === "not_computable") {
    // Not hidden behind a click: the reason and the missing data are what the reader needs to see.
    return (
      <li className="metric metric-not-computable" data-metric={metric.id}>
        <div className="metric-head">
          <span className="metric-label">{metric.label}</span> {period}
        </div>
        <NotComputable reason={value.reason} />
        {value.calculation && (
          <details>
            <summary>Elde olan girdiler</summary>
            <Steps calculation={value.calculation} metric={metric} />
          </details>
        )}
      </li>
    );
  }
  const calculation = value.status === "ok" ? value.calculation : undefined;
  return (
    <li className="metric" data-metric={metric.id}>
      <details>
        <summary className="metric-head">
          <span className="metric-label">{metric.label}</span> {period}{" "}
          <span className="metric-value">{formatValue(value, metricFormat(metric.id))}</span>
        </summary>
        {calculation ? (
          <Steps calculation={calculation} metric={metric} />
        ) : (
          <p className="muted">Bu değer için hesaplama adımı yok.</p>
        )}
      </details>
    </li>
  );
}

/**
 * The company page's metrics (#246): each metric with its value; a click opens its calculation, one step per input
 * (each input opens its KAP cell, #234) then the formula. A metric that cannot be computed says so with its reason
 * and the missing data (#84), never as zero or blank. When no metric is defined for the report's template (banks,
 * insurance), one sentence says so (#537).
 */
export function MetricsPanel({ metrics, template }: { metrics: MetricsResponse; template?: Template }) {
  if (metrics.metrics.length === 0) {
    return <p className="muted">Bu rapor için hesaplanmış ölçüt yok.</p>;
  }
  // A general-template report is only missing a statement; its list says so.
  const defined = template === "general";
  if (
    !defined &&
    metrics.metrics.every((m) => m.value.status === "not_computable" && m.value.reason.code === "not_applicable")
  ) {
    const name = template ? `${TEMPLATE_LABELS[template].toLocaleLowerCase("tr-TR")} şablonu` : "bu raporun şablonu";
    return <p className="notice">Vigil'in ölçütleri {name} için tanımlı değil; bu rapor için hesaplanmaz.</p>;
  }
  return (
    <ul className="metrics-panel">
      {metrics.metrics.map((metric, i) => (
        // One entry per metric and period, so the id alone is not unique.
        <MetricItem
          key={`${metric.id}-${metric.value.period?.type ?? ""}-${metric.value.period?.end ?? i}`}
          metric={metric}
          periodEnd={metrics.period_end}
        />
      ))}
    </ul>
  );
}
