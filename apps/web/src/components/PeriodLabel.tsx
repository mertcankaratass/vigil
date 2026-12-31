/**
 * Period type label (#235): mixing cumulative and 3-month figures is the most common mistake, so every period is
 * labelled explicitly. Supports `short` (for column headers and badges) and `full` (using `formatPeriod` from #174
 * when dates are available, or a descriptive Turkish label for the type alone).
 */
import type { Period, PeriodType } from "@vigil/api-types";
import { formatPeriod } from "../lib/format.ts";
import { PERIOD_TYPE_LABELS } from "../lib/names.ts";

export { PERIOD_TYPE_LABELS };

export type PeriodLabelForm = "short" | "full";

export type PeriodLabelProps =
  | {
      /** Period object with dates; when present, `full` uses `formatPeriod` (#174). */
      period: Pick<Period, "start" | "end" | "type">;
      type?: PeriodType;
      form?: PeriodLabelForm;
    }
  | {
      period?: undefined;
      /** Period type when no `period` object is passed. */
      type: PeriodType;
      form?: PeriodLabelForm;
    };

export function PeriodLabel({ period, type, form = "short" }: PeriodLabelProps) {
  const resolvedType = period?.type ?? type;
  if (!resolvedType) return null;

  const text = form === "full" && period ? formatPeriod(period) : PERIOD_TYPE_LABELS[resolvedType][form];
  const tooltip = period ? formatPeriod(period) : PERIOD_TYPE_LABELS[resolvedType].full;

  return (
    <span className="badge period-label" data-period-type={resolvedType} data-form={form} title={tooltip}>
      {text}
    </span>
  );
}
