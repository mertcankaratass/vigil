/**
 * Metrics in DuckDB (#184): a metric of a report is stored as its value or as the reason it cannot be computed (#65),
 * so the UI can say "not computable" and what would be needed. The inputs it used are stored with it, each with the
 * fact it was read from (disclosure, row, column), which `facts` turns into a full source reference (#72).
 *
 * A report's metrics are replaced as a whole, in one transaction; loading the report again removes them, because they
 * were computed from the old facts (#209 computes them again).
 */
import type { Result } from "@vigil/core";
import { type Database, rows } from "./db.ts";

export type MetricUnit = "TRY" | "ratio" | "bps" | "days" | "count";
export type PeriodType = "point_in_time" | "cumulative" | "three_month" | "ttm";

/**
 * The version of the metric definitions in this release, as in the API's `definition.version`. Raise it with every
 * change to what a metric computes: the server computes values stored under another version again at its next start.
 */
export const METRIC_DEFINITIONS_VERSION = "2026-12-31";

/** Where an input was read: one cell of a report. */
export interface FactRef {
  disclosure_id: number;
  row_id: string;
  column_class: string;
}

export interface MetricInputValue {
  /** Glossary code, e.g. `revenue`. */
  code: string;
  result: Result<bigint | number>;
  unit: MetricUnit;
  /** Null for an input that is not a cell (another metric) or a row the report does not have. */
  source: FactRef | null;
}

export interface MetricValue {
  metric_code: string;
  period_type: PeriodType;
  /** True when a three-month metric uses a flow derived from cumulative amounts. Defaults to false. */
  derived?: boolean;
  /** `YYYY-MM-DD`; null for a point in time. */
  period_start: string | null;
  period_end: string;
  result: Result<bigint | number>;
  unit: MetricUnit;
  formula: string | null;
  inputs: MetricInputValue[];
}

/** A value as exact text: a whole TL amount as its digits, a ratio as the shortest text that reads back the same. */
export function valueText(v: bigint | number): string {
  if (typeof v === "bigint") return v.toString();
  if (!Number.isFinite(v)) throw new RangeError(`not a finite value: ${v}`);
  return Object.is(v, -0) ? "0" : String(v);
}

const resultText = (r: Result<bigint | number>) => (r.status === "ok" ? valueText(r.value) : null);

/**
 * Insert all rows with one statement; one statement per row took most of the time of storing a report (#526).
 * `casts` gives the SQL type of the columns (from 0) that DuckDB must not infer from the parameters.
 */
async function insertRows(
  db: Database,
  into: string,
  values: readonly (readonly unknown[])[],
  casts: Readonly<Record<number, string>>,
): Promise<void> {
  if (values.length === 0) return;
  let n = 0;
  const tuples = values.map(
    (row) => `(${row.map((_, i) => `$${++n}${casts[i] === undefined ? "" : `::${casts[i]}`}`).join(", ")})`,
  );
  await db.con.run(`INSERT INTO ${into} VALUES ${tuples.join(", ")}`, values.flat() as never);
}

/**
 * Replace the metrics of one report with `metrics`, in one transaction. Throws for a metric listed twice for the same
 * period or a value that is not finite, and writes nothing then.
 */
export async function writeMetrics(
  db: Database,
  report: { disclosure_id: number; company_code: string },
  metrics: readonly MetricValue[],
  options: { definitionVersion?: string; computedAt?: Date } = {},
): Promise<void> {
  const version = options.definitionVersion ?? METRIC_DEFINITIONS_VERSION;
  const computedAt = (options.computedAt ?? new Date()).toISOString().replace("Z", "");
  const id = BigInt(report.disclosure_id);
  // Check every value before writing, so a bad one leaves the earlier metrics as they were.
  const keys = new Set<string>();
  for (const m of metrics) {
    const key = `${m.metric_code} ${m.period_type} ${m.period_end}`;
    if (keys.has(key)) throw new Error(`metric ${key} is listed twice for disclosure ${report.disclosure_id}`);
    keys.add(key);
    resultText(m.result);
    for (const i of m.inputs) resultText(i.result);
  }
  await db.con.run("BEGIN TRANSACTION");
  try {
    await db.con.run("DELETE FROM metric_inputs WHERE disclosure_id = $1", [id]);
    await db.con.run("DELETE FROM metrics WHERE disclosure_id = $1", [id]);
    await insertRows(
      db,
      `metrics (disclosure_id, company_code, metric_code, period_type, period_start, period_end, status, value, unit,
         reason_code, reason_message, needs, formula, definition_version, computed_at, derived, needed_report)`,
      metrics.map((m) => {
        const reason = m.result.status === "not_computable" ? m.result.reason : null;
        return [
          id,
          report.company_code,
          m.metric_code,
          m.period_type,
          m.period_start,
          m.period_end,
          m.result.status,
          resultText(m.result),
          m.unit,
          reason?.code ?? null,
          reason?.message ?? null,
          reason === null ? null : JSON.stringify(reason.needs),
          m.formula,
          version,
          computedAt,
          Boolean(m.derived),
          reason?.report ?? null,
        ];
      }),
      { 4: "DATE", 5: "DATE", 11: "VARCHAR[]", 14: "TIMESTAMP" },
    );
    await insertRows(
      db,
      `metric_inputs (disclosure_id, metric_code, period_type, period_end, position, input_code, status, value, unit,
         source_disclosure_id, source_row_id, source_column_class, reason_code, reason_message, needed_report)`,
      metrics.flatMap((m) =>
        m.inputs.map((i, position) => [
          id,
          m.metric_code,
          m.period_type,
          m.period_end,
          position,
          i.code,
          i.result.status,
          resultText(i.result),
          i.unit,
          i.source === null ? null : BigInt(i.source.disclosure_id),
          i.source?.row_id ?? null,
          i.source?.column_class ?? null,
          i.result.status === "not_computable" ? i.result.reason.code : null,
          i.result.status === "not_computable" ? i.result.reason.message : null,
          i.result.status === "not_computable" ? (i.result.reason.report ?? null) : null,
        ]),
      ),
      { 3: "DATE", 9: "BIGINT" },
    );
    await db.con.run("COMMIT");
  } catch (e) {
    await db.con.run("ROLLBACK");
    throw e;
  }
}

/** A stored metric, as read back: the columns of `metrics` with its inputs in order. */
export async function readMetrics(db: Database, disclosureId: number): Promise<Record<string, unknown>[]> {
  const metrics = await rows(
    db,
    `SELECT * EXCLUDE (computed_at, period_start, period_end), strftime(period_start, '%Y-%m-%d') AS period_start,
       strftime(period_end, '%Y-%m-%d') AS period_end
     FROM metrics WHERE disclosure_id = $1 ORDER BY metric_code, period_type, period_end`,
    [BigInt(disclosureId)],
  );
  const inputs = await rows(
    db,
    `SELECT metric_code, period_type, strftime(period_end, '%Y-%m-%d') AS period_end, input_code, status, value, unit,
       source_disclosure_id, source_row_id, source_column_class, reason_code, reason_message, needed_report
     FROM metric_inputs WHERE disclosure_id = $1 ORDER BY metric_code, period_type, period_end, position`,
    [BigInt(disclosureId)],
  );
  return metrics.map((m) => ({
    ...m,
    inputs: inputs
      .filter(
        (i) => i.metric_code === m.metric_code && i.period_type === m.period_type && i.period_end === m.period_end,
      )
      .map(({ metric_code, period_type, period_end, ...rest }) => rest),
  }));
}

/**
 * The reports whose stored metrics were computed under other definitions than `version`, newest first. A change to the
 * definitions comes with a new release and touches no report, so nothing else would compute these again (#518).
 */
export async function reportsWithStaleMetrics(db: Database, version = METRIC_DEFINITIONS_VERSION): Promise<number[]> {
  const stale = await rows(
    db,
    `SELECT r.disclosure_id FROM reports r
     WHERE EXISTS (SELECT 1 FROM metrics m WHERE m.disclosure_id = r.disclosure_id AND m.definition_version <> $1)
     ORDER BY r.year DESC, r.quarter DESC, r.disclosure_id DESC`,
    [version],
  );
  return stale.map((r) => Number(r.disclosure_id));
}
