/**
 * Filter investment-advice and directive language from LLM explanations (#88, docs/legal.md §4).
 *
 * `ADVICE_RULES` mirrors the Turkish and English table in `docs/legal.md` §4 phrase for phrase, so the
 * documentation and code stay a single list (enforced by `apps/server/test/advice-filter.test.ts`).
 *
 * Callers must pass only the generated explanation body — never the static UI disclaimer from
 * `docs/legal.md` §3 ("Vigil yatırım tavsiyesi vermez..." / "Vigil does not give investment advice..."),
 * because the disclaimer itself mentions forbidden terms such as `hedef fiyat`, `buy`, `sell`, and `hold`.
 *
 * Provider-agnostic: callers pass a generation callback (from any provider configured in settings, #253)
 * and this module checks the output, optionally regenerating on match or blocking with `AdviceFilterError`.
 */

export type AdviceLanguage = "tr" | "en";
export type AdviceCategory =
  | "buy_sell_hold"
  | "target_or_forecast"
  | "valuation_judgment"
  | "recommendation"
  | "directive_warning"
  | "signal_framing"
  | "promise_or_safety";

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
 * Exact Turkish and English phrases from `docs/legal.md` §4 ("Words and phrases to avoid in user-facing text").
 * Word boundaries ensure neutral accounting terms (e.g. "satışların maliyeti", "ticari alacaklar",
 * "tutar", "holding", "cost of sales", "buyback") do not trigger false positives.
 */
export const ADVICE_RULES: readonly AdviceRule[] = [
  // Row 1: buy / sell / hold / buying & selling opportunity
  rule("tr", "buy_sell_hold", "al"),
  rule("tr", "buy_sell_hold", "sat"),
  rule("tr", "buy_sell_hold", "tut"),
  rule("tr", "buy_sell_hold", "alım fırsatı"),
  rule("tr", "buy_sell_hold", "satış fırsatı"),
  rule("en", "buy_sell_hold", "buy"),
  rule("en", "buy_sell_hold", "sell"),
  rule("en", "buy_sell_hold", "hold"),
  rule("en", "buy_sell_hold", "buying opportunity"),

  // Row 2: target price / upside / price direction forecasts
  rule("tr", "target_or_forecast", "hedef fiyat"),
  rule("tr", "target_or_forecast", "potansiyel getiri"),
  rule("tr", "target_or_forecast", "prim yapar"),
  rule("tr", "target_or_forecast", "düşer"),
  rule("tr", "target_or_forecast", "yükselir"),
  rule("en", "target_or_forecast", "target price"),
  rule("en", "target_or_forecast", "upside"),
  rule("en", "target_or_forecast", "will rise"),
  rule("en", "target_or_forecast", "will fall"),

  // Row 3: valuation judgments
  rule("tr", "valuation_judgment", "ucuz"),
  rule("tr", "valuation_judgment", "pahalı"),
  rule("tr", "valuation_judgment", "iskontolu"),
  rule("tr", "valuation_judgment", "değerinin altında"),
  rule("en", "valuation_judgment", "cheap"),
  rule("en", "valuation_judgment", "expensive"),
  rule("en", "valuation_judgment", "undervalued"),
  rule("en", "valuation_judgment", "overvalued"),

  // Row 4: recommendations & portfolio actions
  rule("tr", "recommendation", "tavsiye ederiz"),
  rule("tr", "recommendation", "öneririz"),
  rule("tr", "recommendation", "portföye ekleyin"),
  rule("en", "recommendation", "we recommend"),
  rule("en", "recommendation", "add to portfolio"),

  // Row 5: alarming / directive warnings
  rule("tr", "directive_warning", "riskli hisse"),
  rule("tr", "directive_warning", "tehlike"),
  rule("tr", "directive_warning", "kırmızı alarm"),
  rule("tr", "directive_warning", "kaçının"),
  rule("en", "directive_warning", "risky stock"),
  rule("en", "directive_warning", "danger"),
  rule("en", "directive_warning", "red flag"),
  rule("en", "directive_warning", "avoid"),

  // Row 6: signal framing
  rule("tr", "signal_framing", "sinyal"),
  rule("en", "signal_framing", "trading signal"),

  // Row 7: safety / return promises
  rule("tr", "promise_or_safety", "güvenli liman"),
  rule("tr", "promise_or_safety", "kazandırır"),
  rule("en", "promise_or_safety", "safe haven"),
  rule("en", "promise_or_safety", "will make money"),
];

/** Check text for forbidden Turkish or English investment-advice language from `docs/legal.md` §4. */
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
