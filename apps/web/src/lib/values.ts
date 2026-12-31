/**
 * Text for API values (#234), shared by server and client components: `SourcedValue` shows values through these, and
 * pages can call them directly (a function exported from a "use client" module cannot be called on the server).
 */
import type { Value } from "@vigil/api-types";
import {
  type AmountScale,
  formatAmount,
  formatAmountNumber,
  formatPercentage,
  formatPercentagePoints,
  formatRatio,
} from "./format.ts";

/** The statement a KAP table holds, from its role code (`general_role_310003` -> income statement). */
export function statementOfTable(table: string): string {
  const role = /_role_(\d+)$/.exec(table)?.[1] ?? "";
  if (role.startsWith("2105")) return "Nazım hesaplar";
  if (role.startsWith("21")) return "Finansal durum tablosu (bilanço)";
  if (role.startsWith("31")) return "Kâr veya zarar tablosu";
  if (role.startsWith("41") || role.startsWith("42")) return "Diğer kapsamlı gelir tablosu";
  if (role.startsWith("51") || role.startsWith("52")) return "Nakit akış tablosu";
  if (role.startsWith("61")) return "Özkaynak değişim tablosu";
  return table;
}

export interface ValueFormat {
  /** Amounts in TL, thousand or million TL. */
  scale?: AmountScale;
  /** Leave the amount's unit out, when a table shows it once. */
  bare?: boolean;
  /** How a ratio reads: a percentage (default) or a plain number, see `metricFormat`. */
  ratio?: "percentage" | "plain";
}

/** Metrics that compare two amounts and read as "times" (`docs/VIGIL.md`): `4,04`, not `%404,34`. */
const PLAIN_RATIOS: ReadonlySet<string> = new Set([
  "current_ratio",
  "quick_ratio",
  "cash_ratio",
  "net_debt_to_equity",
  "net_debt_to_ebitda",
  "liabilities_to_assets",
  "capex_to_d_and_a",
]);

/** The format of a metric's value. Percentages and plain ratios have the same unit in the API. */
export const metricFormat = (metricId: string): ValueFormat => (PLAIN_RATIOS.has(metricId) ? { ratio: "plain" } : {});

/** `-4.17e-7` -> `-0.000000417`: the API writes very small ratios with an exponent. */
function withoutExponent(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?e-(\d+)$/.exec(text);
  if (m === null) return text;
  const [, sign, whole = "", fraction = "", exponent] = m;
  const digits = whole.padStart(Number(exponent) + 1, "0");
  const point = digits.length - Number(exponent);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}${fraction}`;
}

/**
 * The value as text: amounts in TL, ratios with two decimals as percentages or plain numbers, basis points as
 * percentage points. The exact ratio is shown with the calculation (`CalculationSteps`, `SourcedValue`).
 */
export function formatValue(value: Value, { scale = "tl", bare = false, ratio }: ValueFormat = {}): string {
  if (value.status === "not_reported") return "—";
  if (value.status === "not_computable") return "Hesaplanamaz";
  switch (value.unit) {
    case "TRY":
      return bare ? formatAmountNumber(BigInt(value.value), scale) : formatAmount(BigInt(value.value), scale);
    case "ratio":
      return ratio === "plain"
        ? formatRatio(withoutExponent(value.value), 2)
        : formatPercentage(withoutExponent(value.value), 2);
    case "bps": {
      if (/^-?\d+$/.test(value.value)) return formatPercentagePoints(BigInt(value.value));
      if (value.value.trim() === "") return value.value;
      const parsed = Number(value.value);
      if (!Number.isFinite(parsed)) return value.value;
      return formatPercentagePoints(BigInt(Math.round(parsed)));
    }
    case "days":
      return `${value.value} gün`;
    default:
      return value.value;
  }
}
