/**
 * Blocking check failures confirmed to be errors in the filing itself, not in Vigil (#148, decision 0006).
 *
 * A filing listed here is still blocked from findings (`blockingFailures` keeps returning the failure); the data
 * quality report shows it as `known_error` with the reason instead of `fail`. Add an entry only after reading the raw
 * file. Key: `${disclosure_id}|${check name}`. The reason is Turkish, because the quality page shows it (#171).
 */
export const KNOWN_FILING_ERRORS: ReadonlyMap<string, string> = new Map([
  [
    "1647085|balance_sheet_profit_equals_parent_profit",
    "AKTVK 2026/2: gelir tablosunun 62. satırı (Ana Ortaklık Payları) KAP dosyasında 0 olarak bildirilmiş; " +
      "dönem kârı (-682.616) 59. satırda ve 151. satırda (kapsamlı gelir, ana ortaklık payı) yer alıyor.",
  ],
  [
    "1695410|balance_sheet_profit_equals_parent_profit",
    "TRMEN-TVM 2026/3: bilançonun 294. satırı (-101.012.967), ana ortaklık kârına (-100.626.067; 59. ve 62. satırlar, " +
      "özkaynak tablosunun 52. satırı) ek olarak gelir tablosunun 73. satırını da içeriyor (-386.900, diğer kapsamlı " +
      "gelir kalemi).",
  ],
]);

export const knownErrorKey = (disclosureId: number, checkName: string) => `${disclosureId}|${checkName}`;
