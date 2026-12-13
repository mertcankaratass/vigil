/**
 * Filter investment-advice and directive language from LLM explanations (#88, docs/legal.md #12).
 *
 * Vigil presents financial information, never investment advice or directive recommendations.
 * Provider-agnostic: callers pass a generation callback (from any provider configured in settings, #253)
 * and this module checks the output, optionally regenerating on match or blocking with `AdviceFilterError`.
 */

export type AdviceLanguage = "tr" | "en";
export type AdviceCategory = "buy_sell_hold" | "target_or_forecast" | "advice_or_signal" | "directive_wording";

export interface AdviceRule {
  phrase: string;
  language: AdviceLanguage;
  category: AdviceCategory;
  pattern: RegExp;
}

export interface AdviceMatch {
  phrase: string;
  language: AdviceLanguage;
  category: AdviceCategory;
  matchedText: string;
}

export type AdviceCheckResult = { ok: true; matches: [] } | { ok: false; matches: AdviceMatch[] };

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build a Unicode word-bounded regex where internal spaces match any whitespace run. */
function phrasePattern(phrase: string): RegExp {
  const body = phrase
    .split(" ")
    .map((part) => escapeRegex(part))
    .join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "u");
}

function rule(language: AdviceLanguage, category: AdviceCategory, phrase: string): AdviceRule {
  return { phrase, language, category, pattern: phrasePattern(phrase) };
}

/**
 * Turkish and English forbidden phrases from docs/legal.md (#12).
 * Uses word boundaries so neutral accounting terms (e.g. "satışların maliyeti", "ticari alacaklar",
 * "holding", "cost of sales", "buyback") do not trigger false positives.
 */
export const ADVICE_RULES: readonly AdviceRule[] = [
  // Turkish: buy / sell / hold recommendations
  rule("tr", "buy_sell_hold", "al-sat"),
  rule("tr", "buy_sell_hold", "alım tavsiyesi"),
  rule("tr", "buy_sell_hold", "satım tavsiyesi"),
  rule("tr", "buy_sell_hold", "al tavsiyesi"),
  rule("tr", "buy_sell_hold", "sat tavsiyesi"),
  rule("tr", "buy_sell_hold", "tut tavsiyesi"),
  rule("tr", "buy_sell_hold", "al önerisi"),
  rule("tr", "buy_sell_hold", "sat önerisi"),
  rule("tr", "buy_sell_hold", "tut önerisi"),
  rule("tr", "buy_sell_hold", "hisseyi alın"),
  rule("tr", "buy_sell_hold", "hisseyi satın"),
  rule("tr", "buy_sell_hold", "elden çıkarın"),
  rule("tr", "buy_sell_hold", "portföye ekleyin"),

  // Turkish: price targets and return forecasts
  rule("tr", "target_or_forecast", "hedef fiyat"),
  rule("tr", "target_or_forecast", "fiyat hedefi"),
  rule("tr", "target_or_forecast", "getiri tahmini"),
  rule("tr", "target_or_forecast", "fiyat tahmini"),
  rule("tr", "target_or_forecast", "hisse yükselecek"),
  rule("tr", "target_or_forecast", "hisse düşecek"),
  rule("tr", "target_or_forecast", "yükseliş potansiyeli"),

  // Turkish: investment advice and signal framing (docs/legal.md §1)
  rule("tr", "advice_or_signal", "yatırım tavsiyesi"),
  rule("tr", "advice_or_signal", "yatırım önerisi"),
  rule("tr", "advice_or_signal", "al sinyali"),
  rule("tr", "advice_or_signal", "sat sinyali"),
  rule("tr", "advice_or_signal", "sinyal"),

  // Turkish: directive / alarming / personalised wording (docs/legal.md §1)
  rule("tr", "directive_wording", "alım fırsatı"),
  rule("tr", "directive_wording", "satım fırsatı"),
  rule("tr", "directive_wording", "fırsat"),
  rule("tr", "directive_wording", "kaçının"),
  rule("tr", "directive_wording", "uzak durun"),
  rule("tr", "directive_wording", "kırmızı bayrak"),
  rule("tr", "directive_wording", "tehlike"),
  rule("tr", "directive_wording", "sizin için uygun"),

  // English: buy / sell / hold recommendations & ratings
  rule("en", "buy_sell_hold", "strong buy"),
  rule("en", "buy_sell_hold", "strong sell"),
  rule("en", "buy_sell_hold", "buy"),
  rule("en", "buy_sell_hold", "sell"),
  rule("en", "buy_sell_hold", "hold rating"),
  rule("en", "buy_sell_hold", "hold recommendation"),
  rule("en", "buy_sell_hold", "outperform"),
  rule("en", "buy_sell_hold", "underperform"),
  rule("en", "buy_sell_hold", "overweight"),
  rule("en", "buy_sell_hold", "underweight"),

  // English: price targets and return forecasts
  rule("en", "target_or_forecast", "target price"),
  rule("en", "target_or_forecast", "price target"),
  rule("en", "target_or_forecast", "return forecast"),
  rule("en", "target_or_forecast", "price forecast"),
  rule("en", "target_or_forecast", "upside potential"),

  // English: investment advice and signal framing
  rule("en", "advice_or_signal", "investment advice"),
  rule("en", "advice_or_signal", "buy signal"),
  rule("en", "advice_or_signal", "sell signal"),
  rule("en", "advice_or_signal", "buy recommendation"),
  rule("en", "advice_or_signal", "sell recommendation"),

  // English: directive / alarming / personalised wording (docs/legal.md §1)
  rule("en", "directive_wording", "avoid"),
  rule("en", "directive_wording", "stay away"),
  rule("en", "directive_wording", "red flag"),
  rule("en", "directive_wording", "opportunity"),
  rule("en", "directive_wording", "suitable for you"),
];

/** Check text for forbidden Turkish or English investment-advice language. */
export function checkInvestmentAdvice(text: string): AdviceCheckResult {
  const trText = text.toLocaleLowerCase("tr-TR");
  const enText = text.toLowerCase();
  const matches: AdviceMatch[] = [];

  for (const r of ADVICE_RULES) {
    const haystack = r.language === "tr" ? trText : enText;
    const m = r.pattern.exec(haystack);
    if (m !== null) {
      matches.push({
        phrase: r.phrase,
        language: r.language,
        category: r.category,
        matchedText: m[0],
      });
    }
  }

  return matches.length === 0 ? { ok: true, matches: [] } : { ok: false, matches };
}

export class AdviceFilterError extends Error {
  override name = "AdviceFilterError";
  readonly matches: readonly AdviceMatch[];
  readonly attempts: number;

  constructor(matches: readonly AdviceMatch[], attempts: number) {
    const phrases = matches.map((m) => m.phrase).join(", ");
    super(`Blocked output containing investment-advice language after ${attempts} attempt(s): ${phrases}`);
    this.matches = matches;
    this.attempts = attempts;
  }
}

export interface GenerateWithoutAdviceOptions {
  /** Maximum total generation attempts (1 = block without regenerating; default 2). */
  maxAttempts?: number;
}

/**
 * Run a provider-agnostic generation callback, checking each result with `checkInvestmentAdvice`.
 * Regenerates on match up to `maxAttempts` (passing the previous matches so the caller can tighten
 * its prompt), or throws `AdviceFilterError` if every attempt violates the filter.
 */
export async function generateWithoutAdvice(
  generate: (attempt: number, previousMatches: readonly AdviceMatch[]) => Promise<string>,
  options: GenerateWithoutAdviceOptions = {},
): Promise<string> {
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }
  let previousMatches: readonly AdviceMatch[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const text = await generate(attempt, previousMatches);
    const check = checkInvestmentAdvice(text);
    if (check.ok) return text;
    previousMatches = check.matches;
  }
  throw new AdviceFilterError(previousMatches, maxAttempts);
}
