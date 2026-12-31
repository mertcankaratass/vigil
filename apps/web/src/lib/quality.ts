import type { Quality } from "@vigil/api-types";

/** Turkish labels of a report's quality status, shared by the quality page (#171) and the company page (#243). */
export const QUALITY_LABELS: Readonly<Record<Quality, string>> = {
  pass: "Geçti",
  fail: "Geçemedi",
  known_error: "Bilinen hata",
  not_checked: "Kontrol edilmedi",
  parse_error: "Okunamadı",
  no_values: "Değer yok",
};

/** Statuses a reader should notice before trusting the numbers: the checks failed, or the file could not be read. */
export const needsAttention = (quality: Quality) =>
  quality === "fail" || quality === "parse_error" || quality === "no_values";

/** Statuses for which a loaded report gets no findings (decisions 0003, 0006). */
export const withoutFindings = (quality: Quality) => quality !== "pass" && quality !== "not_checked";

/** The company and document of a KAP file name (`docs/kap.md`): `TRMEN-TVM_1695410_2026_3.xls`, by its first code. */
export function reportOfFile(file: string): { code: string; documentId: string } | null {
  const m = /^([^_-]+)(?:-[^_]*)?_(\d+)_\d{4}_[1-4]\.xls$/i.exec(file);
  return m === null ? null : { code: m[1] as string, documentId: m[2] as string };
}

/** What each blocking check compares, by its id (`packages/core/src/checks.ts`). */
const FAILED_CHECKS: Readonly<Record<string, string>> = {
  total_assets_equal_liabilities_and_equity_current:
    "Bilanço dengesi: toplam varlıklar ile toplam kaynaklar birbirini tutmuyor (dönem sonu).",
  total_assets_equal_liabilities_and_equity_prior:
    "Bilanço dengesi: toplam varlıklar ile toplam kaynaklar birbirini tutmuyor (önceki dönem sonu).",
  balance_sheet_profit_equals_parent_profit:
    "Kâr tutarlılığı: bilançodaki dönem kârı ile gelir tablosundaki ana ortaklık kârı birbirini tutmuyor.",
};
const STATEMENT_OF_CHECK: Readonly<Record<string, string>> = {
  income_statement: "gelir tablosunun",
  balance_sheet: "bilançonun",
  cash_flow: "nakit akış tablosunun",
};

/**
 * The check a report failed, in Turkish, from the API's reason (`{check id} at {cell}: …`), or null for a check
 * without a text here. It says that two amounts differ, not whose mistake that is: only a known filing error does.
 * The row is the cell's, as in the filing; the number in the check's id is the row map's and differs in older filings.
 */
export function failedCheck(reason: string | null): string | null {
  const id = /^(\w+)/.exec(reason ?? "")?.[1] ?? "";
  const text = FAILED_CHECKS[id];
  if (text !== undefined) return text;
  const statement = /^(income_statement|balance_sheet|cash_flow)_row_\d+_equals_rows_/.exec(id)?.[1];
  if (statement === undefined) return null;
  const row = / at \S+-row-(\d+)/.exec(reason ?? "")?.[1];
  const total = row === undefined ? "bir ara toplamı" : `${row}. satırı`;
  return `Ara toplam: ${STATEMENT_OF_CHECK[statement]} ${total}, alt satırlarının toplamını tutmuyor.`;
}
