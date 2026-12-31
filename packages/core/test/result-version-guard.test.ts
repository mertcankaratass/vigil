/**
 * Guard against changing finding rules without raising `FINDING_RULES_VERSION` (#550, #403).
 *
 * Computes S1, S2 and S3 on synthetic fixture filings and compares only the SHA-256 hash of the canonicalized
 * results against the hash recorded for the current `FINDING_RULES_VERSION` (only the hash is stored, never
 * numbers from KAP filings — decision 0001).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  detectCashProfitQualityDivergence,
  detectGrossMarginDeviation,
  detectRestatementTripwire,
  FINDING_RULES_VERSION,
  type ParsedFiling,
  parseCpiCsv,
} from "../src/index.ts";
import { CONFIG, fact, filing, MANUFACTURING } from "./helpers.ts";

const RECORDED_FINDINGS = {
  version: 6,
  hash: "432b5db93e16908ac827a4428790a9b2d66d481cf73c1bd05003f0bbb4e32dd8",
} as const;

const CPI = parseCpiCsv(
  [
    "month,index,base,source,series_code,retrieved_at",
    "2025-12,100,2025=100,test,TEST,2026-11-14T00:00:00Z",
    "2026-06,110,2025=100,test,TEST,2026-11-14T00:00:00Z",
  ].join("\n"),
);

function canonicalJson(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(`${value}n`);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function hashResults(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function assertVersionedHash(params: {
  label: string;
  versionName: string;
  versionFile: string;
  currentVersion: string | number;
  recordedVersion: string | number;
  recordedHash: string;
  actualHash: string;
  testFile: string;
}): void {
  const { label, versionName, versionFile, currentVersion, recordedVersion, recordedHash, actualHash, testFile } =
    params;
  if (currentVersion === recordedVersion && actualHash !== recordedHash) {
    throw new Error(
      `${label} results changed while ${versionName} is still ${JSON.stringify(currentVersion)}. ` +
        `Raise ${versionName} in ${versionFile} and update the recorded hash in ${testFile} (new hash: ${actualHash}).`,
    );
  }
  if (currentVersion !== recordedVersion) {
    throw new Error(
      `${versionName} was raised from ${JSON.stringify(recordedVersion)} to ${JSON.stringify(currentVersion)}. ` +
        `Update the recorded version and hash in ${testFile} (new hash: ${actualHash}).`,
    );
  }
}

/** Synthetic Q2 2026 + FY 2025 pair covering S1 (margin drop), S2 (profit vs cash flow), and S3 (restated lines). */
function fixturePair(): { current: ParsedFiling; yearEnd: ParsedFiling } {
  const bsRow = (row: number, label: string, currentVal: bigint, priorVal: bigint, restatedVal?: bigint) => {
    const out = [
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_002,
        role_code: "210015",
        statement_type: "BALANCE_SHEET",
        row_id: `general_role_210015-row-${row}`,
        label_tr: label,
        column_class: "col-order-class-4",
        period_type: "POINT_IN_TIME",
        period_label: "Cari Dönem 30.06.2026",
        period_end: "2026-06-30",
        raw_value: currentVal,
        normalized_value_tl: currentVal,
      }),
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_002,
        role_code: "210015",
        statement_type: "BALANCE_SHEET",
        row_id: `general_role_210015-row-${row}`,
        label_tr: label,
        column_class: "col-order-class-5",
        period_type: "POINT_IN_TIME",
        period_label: "Önceki Dönem 31.12.2025",
        period_end: "2025-12-31",
        raw_value: priorVal,
        normalized_value_tl: priorVal,
      }),
    ];
    if (restatedVal !== undefined) {
      out.push(
        fact({
          company_code: "TSTVG",
          raw_ticker_group: "TSTVG",
          disclosure_id: 9_550_002,
          role_code: "210015",
          statement_type: "BALANCE_SHEET",
          row_id: `general_role_210015-row-${row}`,
          label_tr: label,
          column_class: "col-order-class-6",
          period_type: "POINT_IN_TIME",
          period_label: "Yeniden Düzenlenmiş Önceki Dönem 31.12.2025",
          period_end: "2025-12-31",
          is_restated_comparative: true,
          raw_value: restatedVal,
          normalized_value_tl: restatedVal,
        }),
      );
    }
    return out;
  };

  const isRow = (row: number, label: string, c6: bigint, p6: bigint, c3: bigint, p3: bigint) => [
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "310003",
      statement_type: "INCOME_STATEMENT",
      row_id: `general_role_310003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-4",
      period_type: "YTD_CUMULATIVE",
      period_label: "Cari Dönem 01.01.2026 - 30.06.2026",
      period_start: "2026-01-01",
      period_end: "2026-06-30",
      raw_value: c6,
      normalized_value_tl: c6,
    }),
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "310003",
      statement_type: "INCOME_STATEMENT",
      row_id: `general_role_310003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-5",
      period_type: "YTD_CUMULATIVE",
      period_label: "Önceki Dönem 01.01.2025 - 30.06.2025",
      period_start: "2025-01-01",
      period_end: "2025-06-30",
      raw_value: p6,
      normalized_value_tl: p6,
    }),
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "310003",
      statement_type: "INCOME_STATEMENT",
      row_id: `general_role_310003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-6",
      period_type: "Q_STANDALONE",
      period_label: "Cari Dönem 3 Aylık 01.04.2026 - 30.06.2026",
      period_start: "2026-04-01",
      period_end: "2026-06-30",
      raw_value: c3,
      normalized_value_tl: c3,
    }),
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "310003",
      statement_type: "INCOME_STATEMENT",
      row_id: `general_role_310003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-7",
      period_type: "Q_STANDALONE",
      period_label: "Önceki Dönem 3 Aylık 01.04.2025 - 30.06.2025",
      period_start: "2025-04-01",
      period_end: "2025-06-30",
      raw_value: p3,
      normalized_value_tl: p3,
    }),
  ];

  const cfRow = (row: number, label: string, c6: bigint, p6: bigint) => [
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "520003",
      statement_type: "CASH_FLOW_INDIRECT",
      row_id: `general_role_520003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-4",
      period_type: "YTD_CUMULATIVE",
      period_label: "Cari Dönem 01.01.2026 - 30.06.2026",
      period_start: "2026-01-01",
      period_end: "2026-06-30",
      raw_value: c6,
      normalized_value_tl: c6,
    }),
    fact({
      company_code: "TSTVG",
      raw_ticker_group: "TSTVG",
      disclosure_id: 9_550_002,
      role_code: "520003",
      statement_type: "CASH_FLOW_INDIRECT",
      row_id: `general_role_520003-row-${row}`,
      label_tr: label,
      column_class: "col-order-class-5",
      period_type: "YTD_CUMULATIVE",
      period_label: "Önceki Dönem 01.01.2025 - 30.06.2025",
      period_start: "2025-01-01",
      period_end: "2025-06-30",
      raw_value: p6,
      normalized_value_tl: p6,
    }),
  ];

  const current = filing({
    file_name: "TSTVG_9550002_2026_2.xls",
    company_code: "TSTVG",
    raw_ticker_group: "TSTVG",
    disclosure_id: 9_550_002,
    year: 2026,
    quarter: 2,
    role_codes: ["210015", "310003", "520003"],
    has_tms29_monetary_item: true,
    period_start: "2026-01-01",
    period_end: "2026-06-30",
    facts: [
      ...bsRow(4, "Nakit ve Nakit Benzerleri", 100_000_000n, 88_000_000n, 80_000_000n),
      ...bsRow(40, "Stoklar", 250_000_000n, 220_000_000n, 200_000_000n),
      ...bsRow(129, "TOPLAM VARLIKLAR", 1_000_000_000n, 990_000_000n, 900_000_000n),
      // 3-month gross margin drops from 45% (225M/500M) to 20% (120M/600M) -> -2500 bps (S1).
      ...isRow(3, "Hasılat", 1_200_000_000n, 1_000_000_000n, 600_000_000n, 500_000_000n),
      ...isRow(4, "Satışların Maliyeti", -900_000_000n, -550_000_000n, -480_000_000n, -275_000_000n),
      ...isRow(5, "TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)", 300_000_000n, 450_000_000n, 120_000_000n, 225_000_000n),
      ...isRow(31, "BRÜT KAR (ZARAR)", 300_000_000n, 450_000_000n, 120_000_000n, 225_000_000n),
      // Positive net profit vs negative operating cash flow (S2).
      ...isRow(59, "DÖNEM KARI (ZARARI)", 180_000_000n, 110_000_000n, 90_000_000n, 55_000_000n),
      ...cfRow(2, "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", -90_000_000n, -40_000_000n),
    ],
  });

  const yearEnd = filing({
    file_name: "TSTVG_9550001_2025_4.xls",
    company_code: "TSTVG",
    raw_ticker_group: "TSTVG",
    disclosure_id: 9_550_001,
    year: 2025,
    quarter: 4,
    role_codes: ["210015", "310003", "520003"],
    has_tms29_monetary_item: true,
    period_start: "2025-01-01",
    period_end: "2025-12-31",
    facts: [
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_001,
        year: 2025,
        quarter: 4,
        role_code: "210015",
        statement_type: "BALANCE_SHEET",
        row_id: "general_role_210015-row-4",
        label_tr: "Nakit ve Nakit Benzerleri",
        column_class: "col-order-class-4",
        period_type: "POINT_IN_TIME",
        period_label: "Cari Dönem 31.12.2025",
        period_end: "2025-12-31",
        raw_value: 80_000_000n,
        normalized_value_tl: 80_000_000n,
      }),
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_001,
        year: 2025,
        quarter: 4,
        role_code: "210015",
        statement_type: "BALANCE_SHEET",
        row_id: "general_role_210015-row-40",
        label_tr: "Stoklar",
        column_class: "col-order-class-4",
        period_type: "POINT_IN_TIME",
        period_label: "Cari Dönem 31.12.2025",
        period_end: "2025-12-31",
        raw_value: 200_000_000n,
        normalized_value_tl: 200_000_000n,
      }),
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_001,
        year: 2025,
        quarter: 4,
        role_code: "210015",
        statement_type: "BALANCE_SHEET",
        row_id: "general_role_210015-row-129",
        label_tr: "TOPLAM VARLIKLAR",
        column_class: "col-order-class-4",
        period_type: "POINT_IN_TIME",
        period_label: "Cari Dönem 31.12.2025",
        period_end: "2025-12-31",
        raw_value: 900_000_000n,
        normalized_value_tl: 900_000_000n,
      }),
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_001,
        year: 2025,
        quarter: 4,
        role_code: "310003",
        statement_type: "INCOME_STATEMENT",
        row_id: "general_role_310003-row-59",
        label_tr: "DÖNEM KARI (ZARARI)",
        column_class: "col-order-class-4",
        period_type: "YTD_CUMULATIVE",
        period_label: "Cari Dönem 01.01.2025 - 31.12.2025",
        period_start: "2025-01-01",
        period_end: "2025-12-31",
        raw_value: 200_000_000n,
        normalized_value_tl: 200_000_000n,
      }),
      fact({
        company_code: "TSTVG",
        raw_ticker_group: "TSTVG",
        disclosure_id: 9_550_001,
        year: 2025,
        quarter: 4,
        role_code: "520003",
        statement_type: "CASH_FLOW_INDIRECT",
        row_id: "general_role_520003-row-2",
        label_tr: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI",
        column_class: "col-order-class-4",
        period_type: "YTD_CUMULATIVE",
        period_label: "Cari Dönem 01.01.2025 - 31.12.2025",
        period_start: "2025-01-01",
        period_end: "2025-12-31",
        raw_value: -80_000_000n,
        normalized_value_tl: -80_000_000n,
      }),
    ],
  });

  return { current, yearEnd };
}

describe("finding rules version guard (#550)", () => {
  test("fails naming FINDING_RULES_VERSION when results change without raising the version", () => {
    expect(() =>
      assertVersionedHash({
        label: "Findings",
        versionName: "FINDING_RULES_VERSION",
        versionFile: "packages/core/src/signals.ts",
        currentVersion: 6,
        recordedVersion: 6,
        recordedHash: "aaaa",
        actualHash: "bbbb",
        testFile: "packages/core/test/result-version-guard.test.ts",
      }),
    ).toThrow(/Raise FINDING_RULES_VERSION in packages\/core\/src\/signals\.ts.*bbbb/);
  });

  test("fails when FINDING_RULES_VERSION is raised without updating the recorded literal", () => {
    expect(() =>
      assertVersionedHash({
        label: "Findings",
        versionName: "FINDING_RULES_VERSION",
        versionFile: "packages/core/src/signals.ts",
        currentVersion: 7,
        recordedVersion: 6,
        recordedHash: "aaaa",
        actualHash: "bbbb",
        testFile: "packages/core/test/result-version-guard.test.ts",
      }),
    ).toThrow(/FINDING_RULES_VERSION was raised from 6 to 7.*bbbb/);
  });

  test("fixture findings hash matches FINDING_RULES_VERSION", () => {
    const { current, yearEnd } = fixturePair();
    const s1 = detectGrossMarginDeviation(current, CONFIG, MANUFACTURING);
    const s2 = detectCashProfitQualityDivergence(current, CONFIG, MANUFACTURING, { priorYearEnd: yearEnd, cpi: CPI });
    const s3 = detectRestatementTripwire(current, CONFIG, { priorYearEnd: yearEnd, cpi: CPI });

    // Confirm all three rules actually fire on the fixture so a change to any rule alters the hash.
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();
    expect(s3).not.toBeNull();

    const actualHash = hashResults([s1, s2, s3]);
    assertVersionedHash({
      label: "Findings",
      versionName: "FINDING_RULES_VERSION",
      versionFile: "packages/core/src/signals.ts",
      currentVersion: FINDING_RULES_VERSION,
      recordedVersion: RECORDED_FINDINGS.version,
      recordedHash: RECORDED_FINDINGS.hash,
      actualHash,
      testFile: "packages/core/test/result-version-guard.test.ts",
    });
  });
});
