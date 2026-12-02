
const SUB_UNIT_CURRENCIES: Record<string, { currency: string; divisor: number }> = {
  GBp: { currency: "GBP", divisor: 100 },
  GBX: { currency: "GBP", divisor: 100 },
  ILA: { currency: "ILS", divisor: 100 },
  ZAc: { currency: "ZAR", divisor: 100 },
};

/** The code of a currency's hundredths as quotes write it (GBp for GBP, ZAc, ILA), or null for a currency quoted in none. */
export function minorUnitCode(currency: string | null | undefined): string | null {
  const code = (currency ?? "").trim().toUpperCase();
  return Object.entries(SUB_UNIT_CURRENCIES).find(([, unit]) => unit.currency === code)?.[0] ?? null;
}

const SUB_UNIT_NAMES: Record<string, string> = {
  GBp: "pence",
  GBX: "pence",
  ILA: "agorot",
  ZAc: "cents",
};

/**
 * A currency code as a reader should see it; a sub-unit says which one,
 * "GBp (pence)", "US¢ (US cents)", and with `ofMajor` what it divides:
 * "ILA (agorot, 1/100 ILS)".
 */
export function currencyUnitLabel(code?: string | null, { ofMajor = false }: { ofMajor?: boolean } = {}): string {
  const raw = (code ?? "").trim();
  // US cents have no standard code; the one quotes carry (USX) is shown as US¢.
  if (raw.toUpperCase() === US_CENTS) return ofMajor ? "US¢ (US cents, 1/100 USD)" : "US¢ (US cents)";
  const unit = SUB_UNIT_NAMES[raw];
  const major = SUB_UNIT_CURRENCIES[raw];
  if (!unit) return raw;
  return ofMajor && major ? `${raw} (${unit}, 1/${major.divisor} ${major.currency})` : `${raw} (${unit})`;
}

const LIKELY_UNIT_MISMATCH_RATIOS: Record<string, number[]> = {
  BHD: [1000],
  GBP: [100],
  ILS: [100],
  JOD: [1000],
  KWD: [1000],
  OMR: [1000],
  TND: [1000],
  ZAR: [100],
};

const SUB_UNIT_EXCHANGE_RULES = [
  { exchanges: new Set(["LSE"]), currency: "GBP", divisor: 100 },
  { exchanges: new Set(["TASE"]), currency: "ILS", divisor: 100 },
  { exchanges: new Set(["JSE"]), currency: "ZAR", divisor: 100 },
] as const;

/**
 * US cents, in which CBOT grains and ICE softs quote (corn at USX 473.25). Kept
 * out of SUB_UNIT_CURRENCIES, whose divisor rescales quotes and histories into
 * dollars: a cents future's price and chart stay in cents, and only money held
 * in cents converts, at its fixed hundredth of a dollar.
 */
export const US_CENTS = "USX";

/**
 * Minor units with a sign of their own, by upper-cased code; GBp is read in
 * its own case, as GBP is pounds. Agorot (ILA) have none in common use and
 * keep their code.
 */
const MINOR_UNIT_SIGNS: Readonly<Record<string, string>> = { USX: "¢", GBX: "p", ZAC: "c" };

/**
 * The sign a price in a minor unit is written with, after the amount, where
 * a major currency's symbol goes before it: US cents 314.95¢ (grains and
 * softs), pence 412.50p, South African cents 1,250.00c. Null for a major
 * currency, or a minor unit without one.
 */
export function minorUnitSign(code: string | null | undefined): string | null {
  const raw = (code ?? "").trim();
  if (raw === "GBp") return "p";
  return MINOR_UNIT_SIGNS[raw.toUpperCase()] ?? null;
}

/**
 * Whether a terminal can draw a currency sign: one with a character from the
 * last few Unicode versions is left to its code, as monospace fonts lack it.
 * The Saudi riyal's sign (U+20C1, Unicode 17) and the Kyrgyz som's (U+20C0)
 * print as an empty box, beside the left-to-right mark Intl puts before
 * them, so a Tadawul price read "\u200e\u20c1 25.88".
 */
export function isDrawableCurrencySign(sign: string): boolean {
  return !/[\u20c0-\u20cf]/u.test(sign);
}

/** Bidirectional marks Intl puts around a currency sign (U+200E, U+200F, U+061C and the isolates), which a terminal prints as width. */
export const BIDI_MARKS = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/gu;

/**
 * A quote currency's code as a column of codes shows it: US cents, a code no
 * standard has, as US¢; every other code as it is (USD, GBp).
 */
export function currencyCodeLabel(code: string | null | undefined): string {
  const raw = (code ?? "").trim();
  return raw.toUpperCase() === US_CENTS ? "US¢" : raw;
}

/**
 * A currency's rate to USD where it is fixed rather than quoted: the dollar
 * itself, and US cents. Undefined for any other, whose rate the market sets.
 */
export function fixedUsdRate(currency: string | null | undefined): number | undefined {
  const code = currency?.trim().toUpperCase();
  return code === "USD" ? 1 : code === US_CENTS ? 0.01 : undefined;
}

export interface CurrencyUnitInfo {
  currency: string;
  divisor: number;
}

/**
 * The currency money held in a code is counted in, and how many of the code
 * make one of it: resolveCurrencyUnit's, and US cents as a hundredth of a
 * dollar, which a lot's cost in USX is.
 */
export function heldCurrencyUnit(currency?: string | null): CurrencyUnitInfo {
  return currency?.trim().toUpperCase() === US_CENTS ? { currency: "USD", divisor: 100 } : resolveCurrencyUnit(currency);
}

/**
 * The codes whose USD rates convert money held in `currencies`: each as a
 * rate is asked for (upper-cased), and a minor unit's major currency too,
 * which convertCurrency reads a hundredth of when the unit has no rate of its
 * own. Gloom Cloud serves none for GBX or ILA, and ZAc and GBp are kept in
 * their own case, which no upper-cased rate matches.
 */
export function fxRateCurrencies(currencies: Iterable<string | null | undefined>): string[] {
  const codes = new Set<string>();
  for (const currency of currencies) {
    const raw = currency?.trim();
    if (!raw) continue;
    codes.add(raw.toUpperCase());
    const unit = heldCurrencyUnit(raw);
    if (unit.divisor !== 1 && unit.currency) codes.add(unit.currency);
  }
  return [...codes].sort((left, right) => left.localeCompare(right));
}

interface ExchangeSubUnitOptions {
  allowDefaultCurrency?: boolean;
  allowMissingCurrency?: boolean;
  defaultCurrency?: string;
}

function normalizeExchange(value?: string | null): string {
  return (value ?? "").trim().toUpperCase();
}

/**
 * A currency code as a position saves it: upper-cased, except a minor unit
 * whose code is written in its own case (GBp, ZAc), which stays as typed so
 * pence are not read as pounds. GBX and gbp read as pence and pounds.
 */
export function normalizeHeldCurrencyCode(code: string | null | undefined): string {
  const raw = (code ?? "").trim();
  return SUB_UNIT_CURRENCIES[raw] && raw !== raw.toUpperCase() ? raw : raw.toUpperCase();
}

export function resolveCurrencyUnit(currency?: string | null): CurrencyUnitInfo {
  const raw = (currency ?? "").trim();
  if (!raw) {
    return { currency: "", divisor: 1 };
  }

  const normalized = SUB_UNIT_CURRENCIES[raw];
  if (normalized) {
    return normalized;
  }

  return {
    currency: raw.toUpperCase(),
    divisor: 1,
  };
}

export function resolveExchangeSubUnitCurrencyUnit(
  currency?: string | null,
  exchanges: Array<string | null | undefined> = [],
  options: ExchangeSubUnitOptions = {},
): CurrencyUnitInfo {
  const unit = resolveCurrencyUnit(currency);
  if (unit.divisor !== 1) return unit;

  const normalizedExchanges = new Set(exchanges.map((exchange) => normalizeExchange(exchange)).filter(Boolean));
  if (normalizedExchanges.size === 0) return unit;

  const defaultCurrency = (options.defaultCurrency ?? "USD").trim().toUpperCase();
  for (const rule of SUB_UNIT_EXCHANGE_RULES) {
    const matchesCurrency = unit.currency === rule.currency
      || (options.allowMissingCurrency === true && !unit.currency)
      || (options.allowDefaultCurrency === true && unit.currency === defaultCurrency);
    if (!matchesCurrency) continue;

    const matchesExchange = [...normalizedExchanges].some((exchange) => rule.exchanges.has(exchange));
    if (matchesExchange) {
      return {
        currency: unit.currency === rule.currency ? unit.currency : rule.currency,
        divisor: rule.divisor,
      };
    }
  }

  return unit;
}

export function resolvePriceHistoryCurrencyUnit(
  currency?: string | null,
  exchange?: string | null,
): CurrencyUnitInfo {
  return resolveExchangeSubUnitCurrencyUnit(currency, [exchange], {
    allowDefaultCurrency: true,
    allowMissingCurrency: true,
  });
}

export function normalizePriceValueByDivisor(value: number | undefined, divisor: number): number | undefined {
  if (value == null || !Number.isFinite(value) || divisor === 1) return value;
  return value / divisor;
}

function normalizedRatio(left: number, right: number): number {
  const ratio = left / right;
  return ratio >= 1 ? ratio : 1 / ratio;
}

function isRatioWithin(ratio: number, target: number, tolerance = 0.05): boolean {
  return Math.abs(ratio - target) / target < tolerance;
}

function likelyUnitMismatchRatios(currency: string): number[] {
  return LIKELY_UNIT_MISMATCH_RATIOS[currency] ?? [100];
}

export function hasLikelyQuoteUnitMismatch(
  left: { currency?: string; price: number } | null | undefined,
  right: { currency?: string; price: number } | null | undefined,
): boolean {
  if (!left || !right) return false;

  const leftUnit = resolveCurrencyUnit(left.currency);
  const rightUnit = resolveCurrencyUnit(right.currency);
  if (!leftUnit.currency || !rightUnit.currency) return false;
  if (leftUnit.currency !== rightUnit.currency) return false;
  if (!Number.isFinite(left.price) || !Number.isFinite(right.price)) return false;
  if (left.price <= 0 || right.price <= 0) return false;

  if (leftUnit.divisor !== rightUnit.divisor) {
    const leftCanonicalPrice = left.price / leftUnit.divisor;
    const rightCanonicalPrice = right.price / rightUnit.divisor;
    if (isRatioWithin(normalizedRatio(leftCanonicalPrice, rightCanonicalPrice), 1)) {
      return true;
    }
  }

  const ratio = normalizedRatio(left.price, right.price);
  return likelyUnitMismatchRatios(leftUnit.currency).some((target) => isRatioWithin(ratio, target));
}

/**
 * Stablecoins perpetual venues quote and settle in (USDT, USDC). Gloom has no
 * exchange rate for them and does not read one as a dollar, so a price in one
 * stays in it: there is no rate to ask for.
 */
const STABLECOIN_CURRENCIES: ReadonlySet<string> = new Set(["USDT", "USDC", "USDE", "USDH", "USD1", "DAI", "FDUSD", "PYUSD", "TUSD", "BUSD"]);

export function isStablecoinCurrency(currency?: string | null): boolean {
  return STABLECOIN_CURRENCIES.has((currency ?? "").trim().toUpperCase());
}
