import { describe, expect, test } from "bun:test";
import { ADVICE_RULES, AdviceFilterError, checkInvestmentAdvice, generateWithoutAdvice } from "../src/advice-filter.ts";

describe("checkInvestmentAdvice (#88, docs/legal.md)", () => {
  test("allows neutral Turkish and English financial statement text without false positives", () => {
    const neutralTexts = [
      "Şirketin 3 aylık brüt kâr marjı geçen yılın aynı dönemine göre 25,96 yüzde puan geriledi.",
      "Satışların maliyeti 1.250.000 TL, hasılat 1.800.000 TL olarak raporlanmıştır.",
      "Ticari alacaklar ve stok tutarları bilanço dipnotlarında yer almaktadır.",
      "Faaliyetlerden elde edilen nakit akışı negatif iken dönem kârı pozitif gerçekleşmiştir.",
      "Holding şirketi konsolide finansal tablolarında karşılaştırmalı tutarları yeniden düzenlemiştir.",
      "Cost of sales increased while gross margin fell by 2,596 basis points year over year.",
      "The holding company reported cash reserves and a share buyback program in footnote 14.",
      "Operating cash flow was negative despite positive net profit for the cumulative period.",
    ];

    for (const text of neutralTexts) {
      expect(checkInvestmentAdvice(text)).toEqual({ ok: true, matches: [] });
    }
  });

  test("catches Turkish buy/sell, target price, forecast, and directive phrases with Turkish case folding", () => {
    const blockedCases = [
      { text: "Bu tablo güçlü bir alım tavsiyesi olarak değerlendirilebilir.", phrase: "alım tavsiyesi" },
      { text: "Hisse için HEDEF FİYAT 120 TL seviyesindedir.", phrase: "hedef fiyat" },
      { text: "Bu rapor bir YATIRIM TAVSİYESİ niteliğindedir.", phrase: "yatırım tavsiyesi" },
      { text: "Oluşan al-sat sinyali dikkat çekmektedir.", phrase: "al-sat" },
      { text: "Bu bulgu bir SİNYAL olarak okunabilir.", phrase: "sinyal" },
      { text: "Yatırımcıların bu şirketten KAÇININ mesajını görmesi gerekir.", phrase: "kaçının" },
      { text: "Mevcut değerleme önemli bir FIRSAT sunmaktadır.", phrase: "fırsat" },
      { text: "Bu düşüş ciddi bir kırmızı bayrak oluşturuyor.", phrase: "kırmızı bayrak" },
      { text: "Bu hisse sizin için uygun bir seçimdir.", phrase: "sizin için uygun" },
      { text: "Önümüzdeki çeyrekte getiri tahmini %30 düzeyindedir.", phrase: "getiri tahmini" },
    ];

    for (const c of blockedCases) {
      const res = checkInvestmentAdvice(c.text);
      expect(res.ok).toBe(false);
      expect(res.matches.some((m) => m.phrase === c.phrase && m.language === "tr")).toBe(true);
    }
  });

  test("catches English buy/sell, target price, rating, and directive phrases", () => {
    const blockedCases = [
      { text: "Investors should buy this stock after the margin expansion.", phrase: "buy" },
      { text: "We recommend you sell before the next earnings release.", phrase: "sell" },
      { text: "The analyst maintains a Strong Buy rating on the shares.", phrase: "strong buy" },
      { text: "Our target price is TRY 85 per share.", phrase: "target price" },
      { text: "A 12-month price target implies significant upside potential.", phrase: "price target" },
      { text: "The company is expected to outperform the index.", phrase: "outperform" },
      { text: "This balance sheet is a major red flag; avoid the stock.", phrase: "red flag" },
      { text: "This pullback creates a clear opportunity for investors.", phrase: "opportunity" },
      { text: "This finding is not investment advice, yet it gives a buy signal.", phrase: "investment advice" },
      { text: "This company is suitable for you based on your portfolio.", phrase: "suitable for you" },
      { text: "Rating changed to hold rating after the Q2 filing.", phrase: "hold rating" },
      { text: "THIS IS INVESTMENT ADVICE WITH A TARGET PRICE AND BUY SIGNAL.", phrase: "investment advice" },
    ];

    for (const c of blockedCases) {
      const res = checkInvestmentAdvice(c.text);
      expect(res.ok).toBe(false);
      expect(res.matches.some((m) => m.phrase === c.phrase && m.language === "en")).toBe(true);
    }
  });

  test("collapses repeated whitespace and newlines when matching multi-word phrases", () => {
    const res = checkInvestmentAdvice("Analizde\nhedef   fiyat\nbelirtilmiştir.");
    expect(res.ok).toBe(false);
    expect(res.matches.some((m) => m.phrase === "hedef fiyat")).toBe(true);
  });

  test("exports non-empty Turkish and English rule lists", () => {
    expect(ADVICE_RULES.some((r) => r.language === "tr")).toBe(true);
    expect(ADVICE_RULES.some((r) => r.language === "en")).toBe(true);
  });
});

describe("generateWithoutAdvice", () => {
  test("returns immediately on the first clean output", async () => {
    let calls = 0;
    const out = await generateWithoutAdvice(async (attempt, prev) => {
      calls += 1;
      expect(attempt).toBe(1);
      expect(prev).toEqual([]);
      return "3 aylık brüt kâr marjı yıllık bazda 25,96 yüzde puan geriledi.";
    });
    expect(calls).toBe(1);
    expect(out).toBe("3 aylık brüt kâr marjı yıllık bazda 25,96 yüzde puan geriledi.");
  });

  test("regenerates on match and passes matched phrases to the next attempt", async () => {
    const seen: { attempt: number; phrases: string[] }[] = [];
    const out = await generateWithoutAdvice(async (attempt, prev) => {
      seen.push({ attempt, phrases: prev.map((m) => m.phrase) });
      if (attempt === 1) return "Bu sonuç güçlü bir alım tavsiyesi ve hedef fiyat artışıdır.";
      return "3 aylık brüt marj bir önceki yılın aynı dönemine göre 15 yüzde puan yükseldi.";
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ attempt: 1, phrases: [] });
    expect(seen[1]?.attempt).toBe(2);
    expect(seen[1]?.phrases).toContain("alım tavsiyesi");
    expect(seen[1]?.phrases).toContain("hedef fiyat");
    expect(out).toContain("15 yüzde puan yükseldi");
  });

  test("blocks by throwing AdviceFilterError when all attempts contain advice language", async () => {
    let calls = 0;
    let caught: unknown;
    try {
      await generateWithoutAdvice(
        async () => {
          calls += 1;
          return "You should buy this stock at the current target price.";
        },
        { maxAttempts: 2 },
      );
    } catch (err) {
      caught = err;
    }
    expect(calls).toBe(2);
    expect(caught).toBeInstanceOf(AdviceFilterError);
    const err = caught as AdviceFilterError;
    expect(err.attempts).toBe(2);
    expect(err.matches.some((m) => m.phrase === "buy")).toBe(true);
    expect(err.matches.some((m) => m.phrase === "target price")).toBe(true);
  });

  test("supports block-only mode with maxAttempts: 1", async () => {
    let calls = 0;
    await expect(
      generateWithoutAdvice(
        async () => {
          calls += 1;
          return "Hisseden uzak durun.";
        },
        { maxAttempts: 1 },
      ),
    ).rejects.toThrow(AdviceFilterError);
    expect(calls).toBe(1);
  });
});
