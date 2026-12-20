import { BIDI_MARKS, fixedUsdRate, heldCurrencyUnit, isDrawableCurrencySign, minorUnitSign } from "./currency-units";

/** What a cell or figure reads when the source gave no value; an export writes it as an empty cell. */
export const MISSING_VALUE = "—";

const currencyFormatters = new Map<string, Intl.NumberFormat>();
const numberFormatters = new Map<number, Intl.NumberFormat>();

/** Currencies whose minor unit is a thousandth (ISO 4217 exponent 3): an Omani share is OMR 1.366, not OMR 1.37.
 * IQD is left out on purpose: it has the exponent in ISO 4217 but trades in whole units. */
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** Decimals a price or amount in this currency is shown to: 3 for the thousandth currencies, 2 for everything else. */
export function currencyPriceDigits(currency: string | undefined): 2 | 3 {
  return currency != null && THREE_DECIMAL_CURRENCIES.has(currency.trim().toUpperCase()) ? 3 : 2;
}

function getCurrencyFormatter(
  currency: string,
  maximumFractionDigits: number = currencyPriceDigits(currency),
  // Whole units (0) drop the cents rather than throw.
  minimumFractionDigits: number = Math.min(currencyPriceDigits(currency), maximumFractionDigits),
): Intl.NumberFormat {
  const key = `${currency}:${maximumFractionDigits}:${minimumFractionDigits}`;
  let formatter = currencyFormatters.get(key);
  if (!formatter) {
    const options = {
      style: "currency" as const,
      currency,
      minimumFractionDigits,
      maximumFractionDigits,
    };
    formatter = new Intl.NumberFormat("en-US", options);
    // A sign a terminal cannot draw (the riyal's) is written as the code: SAR 25.88.
    const sign = formatter.formatToParts(0).find((part) => part.type === "currency")?.value ?? "";
    if (!isDrawableCurrencySign(sign)) formatter = new Intl.NumberFormat("en-US", { ...options, currencyDisplay: "code" });
    currencyFormatters.set(key, formatter);
  }
  return formatter;
}

function getNumberFormatter(decimals: number): Intl.NumberFormat {
  let formatter = numberFormatters.get(decimals);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    numberFormatters.set(decimals, formatter);
  }
  return formatter;
}

/** Format a number as currency (e.g., $1,234.56) */
/**
 * An amount in a currency. A code the runtime cannot format as money (USDT, a
 * stablecoin perpetual venues quote in) reads as the code before the amount,
 * as a price in it does: USDT101.70.
 */
function formatMoney(value: number, currency: string, maximumFractionDigits: number, minimumFractionDigits?: number): string {
  // A minor unit is written after the amount: 314.95¢ in US cents, 412.50p in pence.
  const minor = minorUnitSign(currency);
  if (minor) {
    const body = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: minimumFractionDigits ?? Math.min(2, maximumFractionDigits),
      maximumFractionDigits,
    }).format(Math.abs(value));
    return `${value < 0 && /[1-9]/.test(body) ? "-" : ""}${body}${minor}`;
  }
  try {
    const formatter = getCurrencyFormatter(currency, maximumFractionDigits, minimumFractionDigits);
    const formatted = formatter.format(value).replace(BIDI_MARKS, "");
    return /[1-9]/.test(formatted) ? formatted : formatter.format(0).replace(BIDI_MARKS, "");
  } catch {
    const body = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: minimumFractionDigits ?? Math.min(currencyPriceDigits(currency), maximumFractionDigits),
      maximumFractionDigits,
    }).format(Math.abs(value));
    return `${value < 0 && /[1-9]/.test(body) ? "-" : ""}${currency.trim().toUpperCase()}${body}`;
  }
}

export function formatCurrency(
  value: number | undefined,
  currency = "USD",
  maximumFractionDigits: number = currencyPriceDigits(currency),
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return formatMoney(value, currency, maximumFractionDigits);
}

/**
 * An amount with its currency's code after it (259.36 USD, -5.57 CAD), for a
 * report read by someone whose own currency shares the sign: $ alone is the
 * US, Canadian and Australian dollar. The same decimals as `formatCurrency`;
 * a minor unit keeps its sign (314.95¢, 412.50p).
 */
export function formatCurrencyCode(
  value: number | undefined,
  currency = "USD",
  maximumFractionDigits: number = currencyPriceDigits(currency),
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  if (minorUnitSign(currency)) return formatMoney(value, currency, maximumFractionDigits);
  const code = currency.trim().toUpperCase();
  const body = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: Math.min(currencyPriceDigits(code), maximumFractionDigits),
    maximumFractionDigits,
  }).format(Math.abs(value));
  return `${value < 0 && /[1-9]/.test(body) ? "-" : ""}${body} ${code}`;
}

/**
 * The decimals a per-share distribution is written to: a ten-thousandth of
 * its currency's minor unit, whichever unit it is in. HSBC states its HK$ and
 * sterling amounts to six decimals (HK$0.784088, £0.076442), the same pound
 * amount in pence is 7.6442p, and a split-adjusted $0.000469 keeps its digits;
 * an amount converted at a market rate (Shell's 29.858244p before its sterling
 * fixing) or a sum of them is no finer than that, 29.8582p.
 */
function distributionAmountDigits(currency = "USD"): number {
  return minorUnitSign(currency) ? 4 : distributionMinorDigits(currency) + 4;
}

const distributionMinorDigits = (currency: string) => heldCurrencyUnit(currency).currency === "JPY"
  ? 0 : currencyPriceDigits(currency);

/**
 * A per-share distribution to distributionAmountDigits, its currency's usual
 * decimals at least; with `digits` (distributionAmountsDigits), to exactly
 * that many, so a column of them reads alike.
 */
export function formatDistributionAmount(value: number | undefined, currency = "USD", digits?: number): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return digits == null
    ? formatMoney(value, currency, distributionAmountDigits(currency), minorUnitSign(currency) ? 2 : distributionMinorDigits(currency))
    : formatMoney(value, currency, digits, digits);
}

/**
 * The decimals per-share distributions shown together share: as many as the
 * finest of them needs, distributionAmountDigits at most, and the currency's
 * usual decimals at least. Haier's CN¥0.89151 beside its CN¥0.2692 makes five
 * (0.89151 over 0.26920), and KO's $0.485 beside $0.51 three ($0.485, $0.510).
 */
export function distributionAmountsDigits(values: readonly number[], currency = "USD"): number {
  const most = distributionAmountDigits(currency);
  let digits = Math.min(minorUnitSign(currency) ? 2 : distributionMinorDigits(currency), most);
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    const finest = Number(value.toFixed(most));
    while (digits < most && Number(value.toFixed(digits)) !== finest) digits += 1;
  }
  return digits;
}

/** Fixed-decimal formatting without `-0.0` when a negative value rounds to zero. */
export function formatFixed(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  return value < 0 && /[1-9]/.test(fixed) ? `-${fixed}` : fixed;
}

/** Signs a fixed-decimal move; one that rounds to zero is unsigned (0.00, never +0.00 or -0.00). */
export function signedFixed(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  if (!/[1-9]/.test(fixed)) return fixed;
  return `${value > 0 ? "+" : "-"}${fixed}`;
}

/** A change as a percentage to `decimals` places (0.0123 -> +1.23%); one that rounds to zero is 0.00%, never -0.00%. */
export function formatPercentTo(value: number | null | undefined, decimals: number): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${signedFixed(value * 100, decimals)}%`;
}

/**
 * Format a number as percentage (e.g., +1.23%); one that rounds to zero is 0.00%, never -0.00%. One argument
 * only, so it can be handed to `map` or a column's `format(value, row)`: other places go through formatPercentTo.
 */
export function formatPercent(value: number | null | undefined): string {
  return formatPercentTo(value, 2);
}

/** A level such as a yield or margin as a percentage to `decimals` places (0.0123 -> 1.23%), with no sign. */
export function formatLevelPercentTo(value: number | null | undefined, decimals: number): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${formatFixed(value * 100, decimals)}%`;
}

/** Format a level such as a yield or margin (0.0123 -> 1.23%). Levels are not changes, so they carry no sign. One argument only. */
export function formatLevelPercent(value: number | null | undefined): string {
  return formatLevelPercentTo(value, 2);
}

/** Format a percentage that's already in percent form (e.g., 1.23 -> +1.23%) */
export function formatPercentRaw(value: number | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${signedFixed(value, 2)}%`;
}

let figureColumnCells = 0;

/**
 * Formats one cell of a right-aligned table column. Inside it `formatCompact`
 * keeps its decimals unless the caller passes `fixedDecimals: false`, so a
 * column of compact figures lines up: 12.00M over 10.73M, 10.0k over 12.5k.
 * The table kit draws, reports and exports every right-aligned cell through
 * this, so a pane's cell keeps the short 12M wherever else it says it (a
 * figure, a sentence, a label).
 */
export function inFigureColumn<T>(format: () => T): T {
  figureColumnCells += 1;
  try {
    return format();
  } finally {
    figureColumnCells -= 1;
  }
}

export interface CompactFormatOptions {
  fixedDecimals?: boolean;
  locale?: string | null;
}

export interface CompactUnit {
  readonly divisor: number;
  readonly decimals: number;
  readonly suffix: string;
}

const COMPACT_UNITS_EN: readonly CompactUnit[] = [
  { divisor: 1e12, decimals: 2, suffix: "T" },
  { divisor: 1e9, decimals: 2, suffix: "B" },
  { divisor: 1e6, decimals: 2, suffix: "M" },
  { divisor: 1e3, decimals: 1, suffix: "k" },
  { divisor: 1, decimals: 2, suffix: "" },
];

const COMPACT_UNITS_ZH_CN: readonly CompactUnit[] = [
  { divisor: 1e12, decimals: 2, suffix: "万亿" },
  { divisor: 1e8, decimals: 2, suffix: "亿" },
  { divisor: 1e4, decimals: 1, suffix: "万" },
  { divisor: 1, decimals: 2, suffix: "" },
];

const COMPACT_UNITS_ZH_TW: readonly CompactUnit[] = [
  { divisor: 1e12, decimals: 2, suffix: "萬億" },
  { divisor: 1e8, decimals: 2, suffix: "億" },
  { divisor: 1e4, decimals: 1, suffix: "萬" },
  { divisor: 1, decimals: 2, suffix: "" },
];

interface CompactUnitTable {
  readonly units: readonly CompactUnit[];
  readonly decimalHalfUp: boolean;
}

const COMPACT_TABLE_EN: CompactUnitTable = { units: COMPACT_UNITS_EN, decimalHalfUp: false };
const COMPACT_TABLE_ZH_CN: CompactUnitTable = { units: COMPACT_UNITS_ZH_CN, decimalHalfUp: true };
const COMPACT_TABLE_ZH_TW: CompactUnitTable = { units: COMPACT_UNITS_ZH_TW, decimalHalfUp: true };

type CompactLocale = "en" | "zh-CN" | "zh-TW";

/**
 * Parse complete BCP 47-shaped subtags rather than prefix-matching a locale.
 * Extensions and trailing private use leave the language, script and region
 * unchanged. Repeated extension markers, malformed tags and unknown Chinese
 * regions fall back to English.
 */
function compactLocale(locale?: string | null): CompactLocale {
  if (typeof locale !== "string") return "en";
  const subtags = locale.trim().replace(/_/g, "-").toLowerCase().split("-");
  if (subtags[0] !== "zh") return "en";
  let script: "hans" | "hant" | undefined;
  let region: string | undefined;
  let index = 1;
  const isScript = (part: string) => /^[a-z]{4}$/.test(part);
  const isRegion = (part: string) => /^(?:[a-z]{2}|\d{3})$/.test(part);
  if (index < subtags.length && isScript(subtags[index]!)) {
    const candidate = subtags[index]!;
    if (candidate !== "hans" && candidate !== "hant") return "en";
    script = candidate;
    index++;
  }
  if (index < subtags.length && isRegion(subtags[index]!)) {
    const candidate = subtags[index]!;
    if (!["cn", "sg", "my", "tw", "hk", "mo"].includes(candidate)) return "en";
    region = candidate;
    index++;
  }
  const extensions = new Set<string>();
  while (index < subtags.length) {
    const singleton = subtags[index]!;
    if (singleton === "x") {
      const privateUse = subtags.slice(index + 1);
      if (privateUse.length === 0 || !privateUse.every((part) => /^[a-z0-9]{1,8}$/.test(part))) return "en";
      break;
    }
    if (!/^[a-z0-9]$/.test(singleton) || extensions.has(singleton)) return "en";
    extensions.add(singleton);
    index++;
    let extensionParts = 0;
    while (index < subtags.length) {
      const part = subtags[index]!;
      if (part.length === 1) break;
      if (!/^[a-z0-9]{2,8}$/.test(part)) return "en";
      extensionParts++;
      index++;
    }
    if (extensionParts === 0) return "en";
  }
  if (script === "hant") return "zh-TW";
  if (script === "hans") return "zh-CN";
  if (region === "tw" || region === "hk" || region === "mo") return "zh-TW";
  return "zh-CN";
}

function compactUnitTable(locale?: string | null): CompactUnitTable {
  const resolved = compactLocale(locale);
  if (resolved === "zh-TW") return COMPACT_TABLE_ZH_TW;
  if (resolved === "zh-CN") return COMPACT_TABLE_ZH_CN;
  return COMPACT_TABLE_EN;
}

/** Compact display units shared by numbers, money amounts and chart axes. */
export function compactUnits(locale?: string | null): readonly CompactUnit[] {
  return compactUnitTable(locale).units;
}

/**
 * A number in one already-chosen compact unit and decimal count. Used by chart
 * axes, which keep one unit across their ticks; Chinese locales round decimal
 * half-up while the existing English path keeps binary `toFixed` behaviour.
 */
export function formatCompactInUnit(
  value: number,
  unit: Pick<CompactUnit, "divisor" | "suffix">,
  digits: number,
  locale?: string | null,
): string {
  if (value === 0) return "0";
  if (!compactUnitTable(locale).decimalHalfUp) {
    return `${(value / unit.divisor).toFixed(digits)}${unit.suffix}`;
  }
  const shift = Math.round(Math.log10(unit.divisor)) - digits;
  const rounded = roundToQuantum(Math.abs(value), shift);
  const sign = value < 0 && rounded !== 0n ? "-" : "";
  return `${sign}${formatDecimals(rounded, digits)}${unit.suffix}`;
}

/**
 * Format large numbers compactly (e.g., 1.5T, 234B, 12.3M, 5k). In a table
 * column (`inFigureColumn`), or with `fixedDecimals`, the decimals stay so
 * 1.70T lines up with 1.33T. Passing a locale uses that locale's compact units
 * while keeping English as the default for existing callers.
 */
export function formatCompact(value: number | undefined, {
  fixedDecimals = figureColumnCells > 0,
  locale = "en",
}: CompactFormatOptions = {}): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const { fixed, suffix } = compactParts(Math.abs(value), compactUnitTable(locale));
  // Strip unnecessary trailing zeros after decimal point
  const trimmed = fixed.includes(".") && (!fixedDecimals || !suffix) ? fixed.replace(/\.?0+$/, "") : fixed;
  // A value that rounds to zero carries no sign.
  const sign = value < 0 && /[1-9]/.test(trimmed) ? "-" : "";
  return `${sign}${trimmed}${suffix}`;
}

/** A finite non-negative number as decimal digits and a power-of-ten exponent. */
function decimalValue(abs: number): { digits: bigint; exponent: number } {
  const text = abs.toString();
  const [mantissa, exponentPart] = text.split("e");
  let exponent = exponentPart ? Number(exponentPart) : 0;
  let digitsText = mantissa!;
  const dot = digitsText.indexOf(".");
  if (dot >= 0) {
    digitsText = digitsText.slice(0, dot) + digitsText.slice(dot + 1);
    exponent -= digitsText.length - dot;
  }
  return { digits: BigInt(digitsText), exponent };
}

/**
 * Round a finite non-negative decimal value to the nearest multiple of
 * 10^shift, ties away from zero (HALF_UP on the magnitude).
 */
function roundToQuantum(abs: number, shift: number): bigint {
  if (abs === 0) return 0n;
  const { digits, exponent } = decimalValue(abs);
  if (exponent >= shift) return digits * 10n ** BigInt(exponent - shift);
  const divisor = 10n ** BigInt(shift - exponent);
  const quotient = digits / divisor;
  const remainder = digits % divisor;
  return remainder * 2n >= divisor ? quotient + 1n : quotient;
}

function formatDecimals(value: bigint, decimals: number): string {
  if (decimals === 0) return value.toString();
  const padded = value.toString().padStart(decimals + 1, "0");
  return `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
}

function compactDecimalParts(abs: number, units: readonly CompactUnit[]): { fixed: string; suffix: string } {
  let index = units.findIndex((unit) => abs >= unit.divisor);
  if (index < 0) index = units.length - 1;
  let unit = units[index]!;
  const roundedFor = (target: CompactUnit) => roundToQuantum(
    abs,
    Math.round(Math.log10(target.divisor)) - target.decimals,
  );
  let rounded = roundedFor(unit);
  const next = index > 0 ? units[index - 1] : null;
  if (next) {
    const threshold = BigInt(next.divisor / unit.divisor) * 10n ** BigInt(unit.decimals);
    if (rounded >= threshold) {
      unit = next;
      rounded = roundedFor(unit);
    }
  }
  return { fixed: formatDecimals(rounded, unit.decimals), suffix: unit.suffix };
}

/** The unit is picked after rounding, so 999,950 is 1.00M rather than 1000.0k. */
function compactParts(abs: number, table: CompactUnitTable): { fixed: string; suffix: string } {
  const { units, decimalHalfUp } = table;
  if (decimalHalfUp) return compactDecimalParts(abs, units);
  let index = units.findIndex((unit) => abs >= unit.divisor);
  if (index < 0) index = units.length - 1;
  let unit = units[index]!;
  let fixed = (abs / unit.divisor).toFixed(unit.decimals);
  const next = index > 0 ? units[index - 1] : null;
  if (next && Number(fixed) >= next.divisor / unit.divisor) {
    unit = next;
    fixed = (abs / unit.divisor).toFixed(unit.decimals);
  }
  return { fixed, suffix: unit.suffix };
}

/**
 * A live money amount (market value, P&L) in compact form that keeps its
 * decimals from tick to tick: 999.50, 12.3k, 1.23M. A signed amount always
 * carries + or -, except one that rounds to zero.
 */
export function formatCompactAmount(
  value: number | undefined,
  { signed = false, locale = "en" }: { signed?: boolean; locale?: string | null } = {},
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const { fixed, suffix } = compactParts(Math.abs(value), compactUnitTable(locale));
  if (!/[1-9]/.test(fixed)) return `${fixed}${suffix}`;
  const sign = value < 0 ? "-" : signed && value > 0 ? "+" : "";
  return `${sign}${fixed}${suffix}`;
}

export type ChineseFinancialLocale = "zh-CN" | "zh-TW";

export interface ChineseFinancialUnit {
  readonly divisor: number;
  readonly suffix: string;
}

const CHINESE_FINANCIAL_SCALES = [1, 1e4, 1e8, 1e12] as const;
const CHINESE_FINANCIAL_POWERS = [0, 4, 8, 12] as const;
const CHINESE_FINANCIAL_SUFFIXES: Readonly<Record<ChineseFinancialLocale, readonly string[]>> = {
  "zh-CN": ["", "万", "亿", "万亿"],
  "zh-TW": ["", "萬", "億", "萬億"],
};

/** The Chinese locale whose financial statement units apply to this display locale. */
export function chineseFinancialLocale(locale?: string | null): ChineseFinancialLocale | null {
  const resolved = compactLocale(locale);
  return resolved === "en" ? null : resolved;
}

/**
 * The one multiplier a Chinese-language statement uses for a dimension group:
 * the highest decimal scale not above its largest valid magnitude, promoted
 * once when the maximum rounds to 10,000.00 at the current scale.
 */
export function chineseFinancialUnit(
  values: readonly (number | null | undefined)[],
  locale: ChineseFinancialLocale,
): ChineseFinancialUnit {
  let largest = 0;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) largest = Math.max(largest, Math.abs(value));
  }
  let index = 0;
  for (let next = 1; next < CHINESE_FINANCIAL_SCALES.length; next += 1) {
    if (largest >= CHINESE_FINANCIAL_SCALES[next]!) index = next;
  }
  if (index < CHINESE_FINANCIAL_SCALES.length - 1) {
    const roundedCents = roundToQuantum(largest, CHINESE_FINANCIAL_POWERS[index]! - 2);
    if (roundedCents >= 10000n * 100n) index += 1;
  }
  return {
    divisor: CHINESE_FINANCIAL_SCALES[index]!,
    suffix: CHINESE_FINANCIAL_SUFFIXES[locale][index]!,
  };
}

function groupThousands(text: string): string {
  const dot = text.indexOf(".");
  const whole = dot < 0 ? text : text.slice(0, dot);
  const fraction = dot < 0 ? "" : text.slice(dot);
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + fraction;
}

const CHINESE_FINANCIAL_POWER_BY_DIVISOR = new Map<number, number>(
  CHINESE_FINANCIAL_SCALES.map((divisor, index) => [divisor, CHINESE_FINANCIAL_POWERS[index]!] as const),
);

/**
 * A statement figure in a fixed Chinese scale: decimal HALF_UP, two decimals
 * (more below 1, capped at six; three significant digits in scientific form
 * below 0.00001), grouped thousands and no negative zero. Whole share counts
 * stay whole when the scale is one.
 */
export function formatChineseFinancialNumber(
  value: number | null | undefined,
  divisor: number,
  { wholeInteger = false }: { wholeInteger?: boolean } = {},
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  if (value === 0) return wholeInteger && divisor === 1 ? "0" : "0.00";
  if (wholeInteger && divisor === 1 && Number.isInteger(value)) {
    return `${value < 0 ? "-" : ""}${groupThousands(Math.abs(value).toFixed(0))}`;
  }
  const power = CHINESE_FINANCIAL_POWER_BY_DIVISOR.get(divisor);
  if (power == null) return String(value);
  const abs = Math.abs(value);
  const { digits, exponent: rawExponent } = decimalValue(abs);
  const exponent = rawExponent - power;
  const adjusted = digits.toString().length - 1 + exponent;
  if (adjusted < -5) {
    let rounded = roundToQuantum(abs, power + adjusted - 2);
    let scientificExponent = adjusted;
    if (rounded >= 1000n) {
      rounded /= 10n;
      scientificExponent += 1;
    }
    return `${value < 0 ? "-" : ""}${formatDecimals(rounded, 2)}e${scientificExponent}`;
  }
  const places = adjusted >= 0 ? 2 : Math.min(6, 1 - adjusted);
  const rounded = roundToQuantum(abs, power - places);
  const sign = value < 0 && rounded !== 0n ? "-" : "";
  return `${sign}${groupThousands(formatDecimals(rounded, places))}`;
}

/** Format a compact value with an explicit currency code (e.g., 1.5T USD) */
export function formatCompactCurrency(
  value: number | undefined,
  currency = "USD",
  options: CompactFormatOptions = {},
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${formatCompact(value, options)} ${currency}`;
}

/** Format a plain number with commas; a value that rounds to zero carries no sign. */
export function formatNumber(value: number | undefined, decimals = 2): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const body = getNumberFormatter(decimals).format(Math.abs(value));
  return value < 0 && /[1-9]/.test(body) ? `-${body}` : body;
}

const tradeSizeFormatters = new Map<number, Intl.NumberFormat>();

/**
 * A traded size, as every book, tape and size column writes it: a bid or ask
 * size, a print's size, a lot count. A whole number reads as it always has
 * (1,500); a fraction keeps up to four decimals, and one under 1 four
 * significant digits (0.001235), so a coin's size never rounds to 0.
 * `compact` writes a thousand or more as a compact column does (1.5k).
 */
export function formatTradeSize(
  value: number | null | undefined,
  { compact = false, locale = "en" }: { compact?: boolean; locale?: string | null } = {},
): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  if (value === 0) return "0";
  if (compact && Math.abs(value) >= (compactUnits(locale)[0]?.suffix === "T" ? 1000 : 10000)) {
    return formatCompact(value, { locale });
  }
  if (Number.isInteger(value)) return getNumberFormatter(0).format(value);
  const abs = Math.abs(value);
  const decimals = abs >= 1 ? 4 : Math.min(12, 3 - Math.floor(Math.log10(abs)));
  let formatter = tradeSizeFormatters.get(decimals);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: decimals });
    tradeSizeFormatters.set(decimals, formatter);
  }
  const body = formatter.format(abs);
  return value < 0 && /[1-9]/.test(body) ? `-${body}` : body;
}

/**
 * A value to a count of significant digits, so a small ratio keeps its leading
 * digits (0.0005664, not 0.0006) while a large one reads as a plain number
 * (1,235). Decimals follow the rounded value, so 9.9996 reads 10.00.
 */
export function formatSignificant(value: number | undefined, digits = 4): string {
  if (value == null || !Number.isFinite(value)) return formatNumber(undefined);
  if (value === 0) return getNumberFormatter(0).format(0);
  return getNumberFormatter(significantDecimals(value, digits)).format(Number(value.toPrecision(digits)));
}

/** The decimals `formatSignificant` writes a value to: 0.8904 has 4, 1.123 has 3, 0 none. */
function significantDecimals(value: number, digits = 4): number {
  if (value === 0 || !Number.isFinite(value)) return 0;
  const rounded = Number(value.toPrecision(digits));
  return Math.min(12, Math.max(0, digits - 1 - Math.floor(Math.log10(Math.abs(rounded)))));
}

/** A percentile rank with its window: "73 pctl 1Y", "-- pctl 1Y" when unranked, "73 pctl" without a window. */
export function formatPercentileRank(value: number | null | undefined, window?: string): string {
  const rank = value == null || !Number.isFinite(value) ? MISSING_VALUE : formatFixed(value, 0);
  return window ? `${rank} pctl ${window}` : `${rank} pctl`;
}

/** Format a growth rate compactly (e.g., +12%, -5%) */
export function formatGrowthShort(value: number): string {
  const pct = value * 100;
  const sign = pct > 0 ? "+" : "";
  if (Math.abs(pct) >= 10) return `${sign}${Math.round(pct)}%`;
  // A change that rounds to zero prints 0.0%, never -0.0%.
  return Math.abs(pct) < 0.05 ? "0.0%" : `${sign}${pct.toFixed(1)}%`;
}

/** Pick a common unit suffix for a set of numbers */
export function pickUnit(values: (number | undefined)[]): { suffix: string; divisor: number } {
  const defined = values.filter((v): v is number => v != null);
  if (!defined.length) return { suffix: "", divisor: 1 };
  const maxAbs = Math.max(...defined.map(Math.abs));
  if (maxAbs >= 1e12) return { suffix: "T", divisor: 1e12 };
  if (maxAbs >= 1e9) return { suffix: "B", divisor: 1e9 };
  if (maxAbs >= 1e6) return { suffix: "M", divisor: 1e6 };
  if (maxAbs >= 1e3) return { suffix: "K", divisor: 1e3 };
  return { suffix: "", divisor: 1 };
}

/** Format a number using a pre-determined divisor (no unit suffix) */
export function formatWithDivisor(value: number | undefined, divisor: number): string {
  if (value === undefined || value === null) return MISSING_VALUE;
  const scaled = value / divisor;
  const abs = Math.abs(scaled);
  const decimals = abs >= 100 ? 1 : 2;
  return formatFixed(scaled, decimals);
}

const COMBINING_MARK_RE = /\p{Mark}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_RE = /\p{Regional_Indicator}/u;

/**
 * Printable ASCII is always one cell per code unit. Table cells are mostly
 * numbers, tickers, and dates, so this skips grapheme segmentation on the
 * render hot path.
 */
const SINGLE_WIDTH_ASCII_RE = /^[\x20-\x7e]*$/;

let graphemeSegmenter: { segment(value: string): Iterable<{ segment: string }> } | null | undefined;

// Constructing Intl.Segmenter costs about 10us; segmenting with a shared one
// costs a fraction of that, and the instance carries no per-call state.
function getGraphemeSegmenter(): typeof graphemeSegmenter {
  if (graphemeSegmenter === undefined) {
    const Segmenter = (Intl as any).Segmenter;
    graphemeSegmenter = typeof Segmenter === "function"
      ? new Segmenter(undefined, { granularity: "grapheme" })
      : null;
  }
  return graphemeSegmenter;
}

function segmentGraphemes(value: string): string[] {
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    return Array.from(segmenter.segment(value), (entry) => entry.segment);
  }
  return Array.from(value);
}

function isFullwidthCodePoint(codePoint: number): boolean {
  return codePoint >= 0x1100 && (
    codePoint <= 0x115f ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function graphemeWidth(segment: string): number {
  if (
    REGIONAL_INDICATOR_RE.test(segment) ||
    EMOJI_PRESENTATION_RE.test(segment) ||
    EXTENDED_PICTOGRAPHIC_RE.test(segment)
  ) {
    return 2;
  }

  let width = 0;
  for (const char of Array.from(segment)) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (
      codePoint === 0 ||
      codePoint < 32 ||
      (codePoint >= 0x7f && codePoint < 0xa0) ||
      codePoint === 0x200d ||
      (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
      COMBINING_MARK_RE.test(char)
    ) {
      continue;
    }
    width += isFullwidthCodePoint(codePoint) ? 2 : 1;
  }
  return width;
}

export function displayWidth(value: string): number {
  if (SINGLE_WIDTH_ASCII_RE.test(value)) return value.length;
  return segmentGraphemes(value).reduce((total, segment) => total + graphemeWidth(segment), 0);
}

function truncateToWidth(value: string, width: number): string {
  if (width <= 0) return "";
  if (SINGLE_WIDTH_ASCII_RE.test(value)) return value.slice(0, width);
  let output = "";
  let used = 0;
  for (const segment of segmentGraphemes(value)) {
    const nextWidth = graphemeWidth(segment);
    if (used + nextWidth > width) break;
    output += segment;
    used += nextWidth;
  }
  return output;
}

/** Cuts to a display width behind one `…`, as clipToDisplayWidth does: every cut text ends the same way. */
export function truncateToDisplayWidth(value: string, width: number): string {
  return clipToDisplayWidth(value, width);
}

/** Clips to a display width behind a single `…`, the one cell every cut text ends with. */
export function clipToDisplayWidth(value: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(value) <= width) return value;
  if (width === 1) return "…";
  return `${truncateToWidth(value, width - 1).trimEnd()}…`;
}

/**
 * Clips a styled run of text to a display width. A highlighted snippet is many
 * text nodes rather than one string, so the clipping cannot go through
 * `truncateToDisplayWidth`; the ellipsis is built by the caller so the returned
 * segments keep whatever styling flags the caller's segment type carries.
 */
export function truncateTextSegments<T extends { text: string }>(
  segments: T[],
  width: number,
  makeEllipsis: (ellipsis: string) => T,
): T[] {
  if (width <= 0) return [];
  const total = segments.reduce((sum, segment) => sum + displayWidth(segment.text), 0);
  if (total <= width) return segments;
  if (width <= 1) return [makeEllipsis("\u2026".slice(0, width))];

  const budget = width - 1;
  const clipped: T[] = [];
  let used = 0;
  for (const segment of segments) {
    const remaining = budget - used;
    if (remaining <= 0) break;
    const segmentWidth = displayWidth(segment.text);
    if (segmentWidth <= remaining) {
      clipped.push(segment);
      used += segmentWidth;
      continue;
    }
    clipped.push({ ...segment, text: truncateToWidth(segment.text, remaining) });
    break;
  }
  clipped.push(makeEllipsis("\u2026"));
  return clipped;
}

/** Pad/truncate a string to a fixed display width */
export function padTo(str: string, width: number, align: "left" | "right" | "center" = "left"): string {
  const clipped = displayWidth(str) > width ? truncateToWidth(str, width) : str;
  const clippedWidth = displayWidth(clipped);
  const padding = Math.max(0, width - clippedWidth);
  if (align === "right") return " ".repeat(padding) + clipped;
  if (align === "center") {
    const leftPadding = Math.floor(padding / 2);
    const rightPadding = padding - leftPadding;
    return " ".repeat(leftPadding) + clipped + " ".repeat(rightPadding);
  }
  return clipped + " ".repeat(padding);
}

/**
 * USD per unit of a currency from USD-per-unit rates: the dollar and US cents
 * (a grain future's USX) at their fixed rates, any other the market's; a
 * minor unit (GBp, GBX, ZAc) without a rate of its own as its major
 * currency's over its divisor.
 */
function usdPerUnit(currency: string, exchangeRates: Map<string, number>): number | undefined {
  const own = fixedUsdRate(currency) ?? exchangeRates.get(currency);
  if (own != null) return own;
  const unit = heldCurrencyUnit(currency);
  if (unit.divisor === 1) return undefined;
  const major = fixedUsdRate(unit.currency) ?? exchangeRates.get(unit.currency);
  return major == null ? undefined : major / unit.divisor;
}

/**
 * Convert using USD-per-unit rates. Missing FX remains unavailable (NaN), so
 * totals cannot silently mix source currency with base currency. Numeric
 * formatters render this as a dash and JSON encodes it as null. Pence (GBp,
 * GBX) count a hundredth of a pound.
 */
export function convertCurrency(
  value: number,
  fromCurrency: string,
  baseCurrency: string,
  exchangeRates: Map<string, number>,
): number {
  if (!Number.isFinite(value)) return Number.NaN;
  if (fromCurrency === baseCurrency || value === 0) return value;
  const fromRate = usdPerUnit(fromCurrency, exchangeRates);
  const baseRate = usdPerUnit(baseCurrency, exchangeRates);
  if (fromRate == null || baseRate == null || !Number.isFinite(fromRate) || !Number.isFinite(baseRate)
    || fromRate <= 0 || baseRate <= 0) return Number.NaN;
  return (value * fromRate) / baseRate;
}

/** Escapes special RegExp metacharacters so text matches literally. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Joins items into an English list: "a", "a and b", "a, b and c". */
export function joinEnglishList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
