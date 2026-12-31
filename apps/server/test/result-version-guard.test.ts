/**
 * Guard against changing metric definitions or finding rules without raising `METRIC_DEFINITIONS_VERSION` or
 * `FINDING_RULES_VERSION` (#550, #403, #518).
 *
 * Computes metrics and findings on synthetic fixture reports in an in-memory DuckDB and compares only the SHA-256
 * hashes of the canonicalized results against the hashes recorded for the present versions (no numbers stored —
 * decision 0001).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseCpiCsv } from "@vigil/core";
import { close, connect, loadFiling } from "../src/db.ts";
import { METRIC_DEFINITIONS_VERSION } from "../src/metrics-store.ts";
import { computeReportMetrics, readReportCells } from "../src/report-metrics.ts";
import { BANK, type FixtureFiling, parseFixture } from "./fixtures/index.ts";

const RECORDED_METRICS = {
  version: "2026-12-31",
  hash: "c06ff73565f47723043c09102b9fc4c677a8aec0b787d7640b1ba7d67b90b799",
} as const;

const CPI = parseCpiCsv(
  [
    "month,index,base,source,series_code,retrieved_at",
    "2025-12,100,2025=100,test,TEST,2026-11-14T00:00:00Z",
    "2026-03,105,2025=100,test,TEST,2026-11-14T00:00:00Z",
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

const Q1 = ["Cari Dönem <br>01.01.2026 - 31.03.2026", "Önceki Dönem <br>01.01.2025 - 31.03.2025"];
const H1 = [
  "Cari Dönem <br>01.01.2026 - 30.06.2026",
  "Önceki Dönem <br>01.01.2025 - 30.06.2025",
  "Cari Dönem 3 Aylık <br>01.04.2026 - 30.06.2026",
  "Önceki Dönem 3 Aylık <br>01.04.2025 - 30.06.2025",
];
const FY = ["Cari Dönem <br>01.01.2025 - 31.12.2025", "Önceki Dönem <br>01.01.2024 - 31.12.2024"];

const FY_2025: FixtureFiling = {
  ticker: "TSTVG",
  disclosureId: 9_550_101,
  year: 2025,
  quarter: 4,
  family: "general",
  unit: "TL",
  multiplier: 1n,
  consolidation: "Konsolide",
  published: "10.03.2026 18:00:00",
  tables: [
    {
      role: "210015",
      headers: ["Cari Dönem <br>31.12.2025", "Önceki Dönem <br>31.12.2024"],
      rows: [
        { row: 4, label: "Nakit ve Nakit Benzerleri", values: { 4: 72_727, 5: 70_000 } },
        { row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 900_000, 5: 850_000 } },
      ],
    },
    {
      role: "310003",
      headers: FY,
      rows: [
        { row: 3, label: "Hasılat", values: { 4: 1_800_000, 5: 1_500_000 } },
        { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: 500_000, 5: 420_000 } },
        { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -90_000, 5: -80_000 } },
        { row: 33, label: "Pazarlama Giderleri", values: { 4: -50_000, 5: -45_000 } },
        { row: 34, label: "Araştırma ve Geliştirme Giderleri", values: { 4: -30_000, 5: -25_000 } },
        { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: { 4: 340_000, 5: 280_000 } },
        { row: 59, label: "DÖNEM KARI (ZARARI)", values: { 4: 200_000, 5: 160_000 } },
      ],
    },
    {
      role: "520003",
      headers: FY,
      rows: [
        { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 150_000, 5: 130_000 } },
        { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 70_000, 5: 60_000 } },
        {
          row: 133,
          label: "Maddi ve Maddi Olmayan Duran Varlıkların Alımından Kaynaklanan Nakit Çıkışları",
          values: { 4: -100_000, 5: -90_000 },
        },
      ],
    },
  ],
};

/** First-quarter report: cumulative flows are 3-month flows, and row 34 (R&D) is empty (decision 0020). */
const Q1_2026: FixtureFiling = {
  ticker: "TSTVG",
  disclosureId: 9_550_103,
  year: 2026,
  quarter: 1,
  family: "general",
  unit: "TL",
  multiplier: 1n,
  consolidation: "Konsolide",
  published: "11.05.2026 18:00:00",
  tables: [
    {
      role: "210015",
      headers: ["Cari Dönem <br>31.03.2026", "Önceki Dönem <br>31.12.2025"],
      rows: [
        { row: 4, label: "Nakit ve Nakit Benzerleri", values: { 4: 90_000, 5: 76_364 } },
        { row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 950_000, 5: 900_000 } },
      ],
    },
    {
      role: "310003",
      headers: Q1,
      rows: [
        { row: 3, label: "Hasılat", values: { 4: 400_000, 5: 300_000 } },
        { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: 150_000, 5: 90_000 } },
        { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -25_000, 5: -20_000 } },
        { row: 33, label: "Pazarlama Giderleri", values: { 4: -15_000, 5: -10_000 } },
        // Row 34 (R&D) intentionally omitted: 150,000 - 25,000 - 15,000 = 110,000 matches operating profit (decision 0020).
        { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: { 4: 110_000, 5: 60_000 } },
        { row: 59, label: "DÖNEM KARI (ZARARI)", values: { 4: 60_000, 5: 40_000 } },
      ],
    },
    {
      role: "520003",
      headers: Q1,
      rows: [
        { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 35_000, 5: 30_000 } },
        { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 18_000, 5: 15_000 } },
        {
          row: 133,
          label: "Maddi ve Maddi Olmayan Duran Varlıkların Alımından Kaynaklanan Nakit Çıkışları",
          values: { 4: -25_000, 5: -20_000 },
        },
      ],
    },
  ],
};

const Q2_2026: FixtureFiling = {
  ticker: "TSTVG",
  disclosureId: 9_550_102,
  year: 2026,
  quarter: 2,
  family: "general",
  unit: "TL",
  multiplier: 1n,
  consolidation: "Konsolide",
  published: "17.08.2026 19:05:18",
  tables: [
    {
      role: "210015",
      headers: ["Cari Dönem <br>30.06.2026", "Önceki Dönem <br>31.12.2025"],
      rows: [
        { row: 4, label: "Nakit ve Nakit Benzerleri", values: { 4: 100_000, 5: 80_000 } },
        { row: 40, label: "Stoklar", values: { 4: 50_000 } },
        { row: 55, label: "TOPLAM DÖNEN VARLIKLAR", values: { 4: 400_000 } },
        { row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 1_000_000, 5: 900_000 } },
        { row: 132, label: "Kısa Vadeli Borçlanmalar", values: { 4: 150_000 } },
        { row: 143, label: "Uzun Vadeli Borçlanmaların Kısa Vadeli Kısımları", values: { 4: 0 } },
        { row: 191, label: "TOPLAM KISA VADELİ YÜKÜMLÜLÜKLER", values: { 4: 200_000 } },
        { row: 193, label: "Uzun Vadeli Borçlanmalar", values: { 4: 250_000 } },
        { row: 242, label: "TOPLAM YÜKÜMLÜLÜKLER", values: { 4: 600_000 } },
        { row: 296, label: "TOPLAM ÖZKAYNAKLAR", values: { 4: 400_000 } },
      ],
    },
    {
      role: "310003",
      headers: H1,
      rows: [
        { row: 3, label: "Hasılat", values: { 4: 1_000_000, 5: 800_000, 6: 600_000, 7: 500_000 } },
        { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: 300_000, 5: 200_000, 6: 150_000, 7: 150_000 } },
        { row: 32, label: "Genel Yönetim Giderleri", values: { 4: -50_000, 5: -40_000, 6: -25_000, 7: -20_000 } },
        { row: 33, label: "Pazarlama Giderleri", values: { 4: -30_000, 5: -20_000, 6: -15_000, 7: -10_000 } },
        // Row 34 (R&D) intentionally omitted: 300,000 - 50,000 - 30,000 = 220,000 (6m) and 150,000 - 25,000 - 15,000 = 110,000 (3m) match operating profit (decision 0020).
        { row: 38, label: "ESAS FAALİYET KARI (ZARARI)", values: { 4: 220_000, 5: 140_000, 6: 110_000, 7: 120_000 } },
        { row: 59, label: "DÖNEM KARI (ZARARI)", values: { 4: 120_000, 5: 90_000 } },
      ],
    },
    {
      role: "520003",
      headers: H1.slice(0, 2),
      rows: [
        { row: 2, label: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", values: { 4: 80_000, 5: 70_000 } },
        { row: 7, label: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler", values: { 4: 40_000, 5: 30_000 } },
        {
          row: 133,
          label: "Maddi ve Maddi Olmayan Duran Varlıkların Alımından Kaynaklanan Nakit Çıkışları",
          values: { 4: -60_000, 5: -50_000 },
        },
      ],
    },
  ],
};

describe("metric definitions version guard (#550)", () => {
  test("fails naming METRIC_DEFINITIONS_VERSION when results change without raising the version", () => {
    expect(() =>
      assertVersionedHash({
        label: "Metrics",
        versionName: "METRIC_DEFINITIONS_VERSION",
        versionFile: "apps/server/src/metrics-store.ts",
        currentVersion: "2026-12-27.3",
        recordedVersion: "2026-12-27.3",
        recordedHash: "aaaa",
        actualHash: "bbbb",
        testFile: "apps/server/test/result-version-guard.test.ts",
      }),
    ).toThrow(/Raise METRIC_DEFINITIONS_VERSION in apps\/server\/src\/metrics-store\.ts.*bbbb/);
  });

  test("fails when METRIC_DEFINITIONS_VERSION is raised without updating the recorded literal", () => {
    expect(() =>
      assertVersionedHash({
        label: "Metrics",
        versionName: "METRIC_DEFINITIONS_VERSION",
        versionFile: "apps/server/src/metrics-store.ts",
        currentVersion: "2027-01-01",
        recordedVersion: "2026-12-31",
        recordedHash: "aaaa",
        actualHash: "bbbb",
        testFile: "apps/server/test/result-version-guard.test.ts",
      }),
    ).toThrow(/METRIC_DEFINITIONS_VERSION was raised from "2026-12-31" to "2027-01-01".*bbbb/);
  });

  test("fixture metrics hash matches METRIC_DEFINITIONS_VERSION", async () => {
    const db = await connect(":memory:");
    try {
      for (const f of [FY_2025, Q1_2026, Q2_2026, BANK]) {
        await loadFiling(db, parseFixture(f));
      }
      const fyCells = await readReportCells(db, FY_2025.disclosureId);
      const q1Cells = await readReportCells(db, Q1_2026.disclosureId);
      const q2Cells = await readReportCells(db, Q2_2026.disclosureId);
      const bankCells = await readReportCells(db, BANK.disclosureId);
      if (!fyCells || !q1Cells || !q2Cells || !bankCells) throw new Error("expected fixture cells to load");

      const q1Metrics = computeReportMetrics(q1Cells, { priorYearEnd: fyCells, cpi: CPI, balanceSheetComplete: true });
      const q2Metrics = computeReportMetrics(q2Cells, {
        priorYearEnd: fyCells,
        previousQuarter: q1Cells,
        cpi: CPI,
        balanceSheetComplete: true,
      });
      const fyMetrics = computeReportMetrics(fyCells, { priorYearEnd: null, cpi: CPI, balanceSheetComplete: true });
      const bankMetrics = computeReportMetrics(bankCells, {
        priorYearEnd: null,
        cpi: CPI,
        balanceSheetComplete: false,
      });

      // Ensure real computed metrics exist, including decision 0020 (empty expense row counted as 0)
      // and three-month EBITDA and cash flow on Q1 and Q2, so formula changes alter the hash.
      expect(q2Metrics.some((m) => m.result.status === "ok")).toBe(true);
      expect(
        q1Metrics.some(
          (m) =>
            m.metric_code === "ebitda_a" &&
            m.period_type === "three_month" &&
            m.result.status === "ok" &&
            m.inputs.some((i) => i.code === "r_and_d:three_month" && i.result.status === "not_reported"),
        ),
      ).toBe(true);
      expect(
        q2Metrics.some(
          (m) =>
            m.metric_code === "ebitda_a" &&
            m.period_type === "cumulative" &&
            m.result.status === "ok" &&
            m.inputs.some((i) => i.code === "r_and_d" && i.result.status === "not_reported"),
        ),
      ).toBe(true);
      expect(
        q1Metrics.some(
          (m) => m.metric_code === "ebitda_b" && m.period_type === "three_month" && m.result.status === "ok",
        ),
      ).toBe(true);
      expect(
        q1Metrics.some((m) => m.metric_code === "cfo" && m.period_type === "three_month" && m.result.status === "ok"),
      ).toBe(true);
      expect(
        q2Metrics.some(
          (m) => m.metric_code === "ebitda_a" && m.period_type === "three_month" && m.result.status === "ok",
        ),
      ).toBe(true);
      expect(
        q2Metrics.some((m) => m.metric_code === "cfo" && m.period_type === "three_month" && m.result.status === "ok"),
      ).toBe(true);
      expect(bankMetrics.some((m) => m.result.status === "not_computable")).toBe(true);

      const actualHash = hashResults({
        q1: q1Metrics,
        q2: q2Metrics,
        fy: fyMetrics,
        bank: bankMetrics,
      });

      assertVersionedHash({
        label: "Metrics",
        versionName: "METRIC_DEFINITIONS_VERSION",
        versionFile: "apps/server/src/metrics-store.ts",
        currentVersion: METRIC_DEFINITIONS_VERSION,
        recordedVersion: RECORDED_METRICS.version,
        recordedHash: RECORDED_METRICS.hash,
        actualHash,
        testFile: "apps/server/test/result-version-guard.test.ts",
      });
    } finally {
      close(db);
    }
  });
});
