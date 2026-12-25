import { currencyMinorDigits } from "../market-data/market/format";
import { getLanguage, tcInLanguage, type AppLanguage } from "../i18n";

const DECIMAL_COMMA = /^([+-]?\d+),(\d+)$/;
/** `1,234` and `95,000` are far likelier a thousands comma than a decimal one. */
const THOUSANDS_COMMA = /^[+-]?\d{1,3},\d{3}$/;

/** What `4,5` typed where a number is read means, as a dotted number (`4.5`); null for any other text, and for a thousands comma. */
function dottedDecimal(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  const match = THOUSANDS_COMMA.test(text) ? null : DECIMAL_COMMA.exec(text);
  return match ? `${match[1]}.${match[2]}` : null;
}

/**
 * The message for a value that is not a number. A decimal comma gets the dotted
 * number to type instead: "Coupon must be a number; use a dot: 4.5".
 */
export function numberErrorMessage(message: string, value: unknown): string {
  const dotted = dottedDecimal(value);
  return dotted == null ? message : `${message.replace(/\.$/, "")}; use a dot: ${dotted}`;
}

/**
 * What to tell someone who typed a decimal (`30,5` or `30.5`) for an option
 * that takes only whole numbers: the whole numbers either side to type, never
 * a decimal, so the way out is not itself refused ("--days takes whole days:
 * 30 or 31, not "30,5"."). Null for text that is not a decimal number, or has
 * no whole number at or above `minimum` beside it.
 */
export function wholeNumberOptionMessage(flag: string, noun: string, value: unknown, minimum = 1): string | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const dotted = dottedDecimal(text) ?? text;
  if (!/^[+-]?\d+\.\d+$/.test(dotted)) return null;
  const number = Number(dotted);
  const choices = [...new Set([Math.floor(number), Math.ceil(number)])].filter((choice) => choice >= minimum);
  return choices.length > 0 ? `${flag} takes whole ${noun}: ${choices.join(" or ")}, not "${text}".` : null;
}

const DECIMAL_COMMA_RANGE = /^([+-]?\d+(?:,\d+)?)\s*(-|to|\.\.)\s*([+-]?\d+(?:,\d+)?)$/i;

/**
 * A range typed with decimal commas, `0,80-0,90`, as the dotted range to type
 * instead (`0.80-0.90`); null when neither end has a decimal comma.
 */
function dottedDecimalRange(value: unknown): string | null {
  const match = DECIMAL_COMMA_RANGE.exec(typeof value === "string" ? value.trim() : "");
  if (!match || !`${match[1]}${match[3]}`.includes(",")) return null;
  return `${match[1]!.replace(",", ".")}${match[2]}${match[3]!.replace(",", ".")}`;
}

/** `numberErrorMessage` for a range of two numbers: "... got "0,80-0,90"; use a dot: 0.80-0.90". */
export function rangeErrorMessage(message: string, value: unknown): string {
  const dotted = dottedDecimalRange(value);
  return dotted == null ? message : `${message.replace(/\.$/, "")}; use a dot: ${dotted}`;
}

/** What a number pasted from a sheet reads as. */
export type PastedNumber =
  | { kind: "number"; value: number }
  /** A comma and exactly three digits (`1,350`) could be thousands or a decimal comma, and nothing says which. */
  | { kind: "ambiguous"; thousands: number; decimal: number }
  | { kind: "invalid" };

const INVALID: PastedNumber = { kind: "invalid" };
/** Digits with the marks a sheet or a European keyboard puts between them: a dot, a comma, and the spaces that group thousands. */
const PASTED_NUMBER = /^([+-]?)(\d[\d.,\u00a0\u2009\u202f ]*\d)$/;
const SPACES = /[\u00a0\u2009\u202f]/g;

/**
 * Reads a number as a sheet or a European keyboard writes it: `1,350.5`,
 * `1.350,5` and `1 350,5` (a space or no-break space groups) are 1350.5, and
 * `1,350,000` and `1.350.000` are 1350000. The last mark is the decimal one
 * when the text shows it is not grouping; the marks before it group
 * thousands, in threes, all of one kind. A comma and exactly three digits
 * (`1,350`) could be either, so it is `ambiguous` and names both readings.
 * A plain dotted number is what it says, `1.350` is 1.35. Anything else that
 * is not a number is `invalid`.
 */
export function parsePastedNumber(value: unknown): PastedNumber {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return INVALID;
  const plain = Number(text);
  if (Number.isFinite(plain)) return { kind: "number", value: plain };
  const match = PASTED_NUMBER.exec(text);
  if (!match) return INVALID;
  const sign = match[1] === "-" ? -1 : 1;
  const body = match[2]!.replace(SPACES, " ");
  const marks = body.replace(/\d/g, "");
  const last = marks.at(-1)!;
  const at = body.lastIndexOf(last);
  const before = body.slice(0, at);
  const after = body.slice(at + 1);

  if (marks.length === 1 && last === "," && after.length === 3 && /^[1-9]\d{0,2}$/.test(before)) {
    return { kind: "ambiguous", thousands: sign * Number(`${before}${after}`), decimal: sign * Number(`${before}.${after}`) };
  }
  // The last mark is the decimal one unless it repeats an earlier mark (1.350.000) or is a space (1 350).
  const decimal = last !== " " && (marks.length === 1 || [...marks].some((mark) => mark !== last));
  const integer = decimal ? before : body;
  const grouping = new Set(integer.replace(/\d/g, ""));
  if (grouping.size > 1 || (decimal && grouping.has(last))) return INVALID;
  if (decimal && !/^\d+$/.test(after)) return INVALID;
  const [mark] = grouping;
  if (mark && !new RegExp(`^[1-9]\\d{0,2}(?:[${mark}]\\d{3})+$`).test(integer)) return INVALID;
  const number = Number(`${integer.replace(/\D/g, "")}${decimal ? `.${after}` : ""}`);
  return Number.isFinite(number) ? { kind: "number", value: sign * number } : INVALID;
}

/** What to tell someone whose number could be read two ways: both readings, and what to type for each. */
export function ambiguousNumberMessage(
  text: string,
  reading: { thousands: number; decimal: number },
  options: { because?: string; decimalAs?: string; language?: AppLanguage } = {},
): string {
  const mark = text.includes(",") ? "decimal comma" : "decimal point";
  const because = options.because ? `, and ${options.because}` : "";
  const english = `${text.trim()} could be ${reading.thousands} (thousands) or ${reading.decimal} (${mark})${because}; type ${reading.thousands} or ${options.decimalAs ?? reading.decimal}`;
  return options.language === "zh-CN" ? localizeAmbiguousNumberMessage(english, options.language) : english;
}

/**
 * Localize the complete client-owned ambiguous-number explanation, including
 * any leading label and trailing guidance, while retaining the typed text,
 * both numeric readings and exact decimal separator spelling.
 */
export function localizeAmbiguousNumberMessage(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return message;
  const marker = " could be ";
  const at = message.indexOf(marker);
  if (at < 0) return message;
  const before = message.slice(0, at);
  const tail = /^([+-]?\d+(?:\.\d+)?) \(thousands\) or ([+-]?\d+(?:\.\d+)?) \((decimal comma|decimal point)\)(?:, and (.+?))?; type ([+-]?\d+(?:\.\d+)?) or ([+-]?\d+(?:\.\d+)?)(\.)?$/.exec(message.slice(at + marker.length));
  if (!tail) return message;
  const prefix = /^(.*?\s)?([+-]?\d[\d.,]*)$/.exec(before);
  const label = prefix?.[1]?.trim() ?? "";
  const typed = prefix?.[2] ?? before;
  const [, thousands, decimal, mark, because = "", thousandsAs, decimalAs, period = ""] = tail;
  const shownLabel = label ? `${tcInLanguage(language, "ambiguous:", label)} ` : "";
  const wholeTrade = /^(.+) trades in whole (shares|contracts)$/.exec(because);
  const decimals = /^([A-Z]{3}) has (\d+) decimals$/.exec(because);
  const becauseZh = wholeTrade
    ? `，且 ${wholeTrade[1]} 按整${wholeTrade[2] === "contracts" ? "张合约" : "股"}交易`
    : decimals ? `，且 ${decimals[1]} 有 ${decimals[2]} 位小数` : "";
  const explained = becauseZh
    ? becauseZh
    : because ? `，且 ${tcInLanguage(language, "ambiguous:", because)}` : "";
  const ending = period === "." ? "。" : "";
  return `${shownLabel}${typed} 既可读作 ${thousands}（千分位）或 ${decimal}（${mark === "decimal comma" ? "逗号小数" : "点号小数"}）${explained}；请输入 ${thousandsAs} 或 ${decimalAs}${ending}`;
}

/** `_` between digits groups them too: 500_000. */
function withoutUnderscores(value: unknown): unknown {
  return typeof value === "string" ? value.trim().replace(/(?<=\d)_(?=\d)/g, "") : value;
}

/**
 * Reads a price per share or a count of shares as an alert reads a price with
 * nothing to compare it with: `parsePastedNumber`, so a lone dot is a decimal
 * point (a cost of `123.456`, `1.234` shares), `18,50`, `1.234,5` and
 * `1,234.5` read as written, and a lone comma before three digits (`1,234`) is
 * `ambiguous`. `_` between digits groups (1_000).
 */
export function parseTypedNumber(value: unknown): PastedNumber {
  return parsePastedNumber(withoutUnderscores(value));
}

/**
 * Reads an amount of a currency (cash, a sum to convert, a notional) by its
 * units. A comma or a dot before exactly three digits (`1,234`, `1.234`,
 * `500,000`) groups thousands when the currency has two minor digits or fewer
 * (USD, EUR, JPY): a third decimal would be below its smallest unit. In a
 * currency with three (KWD, BHD, OMR, JOD, TND) both readings are amounts, so
 * it is `ambiguous`. Anything else reads as `parseTypedNumber` reads it.
 */
function parseCurrencyAmount(value: unknown, currency: string): PastedNumber {
  const text = withoutUnderscores(value);
  const read = parsePastedNumber(text);
  const reading = read.kind === "ambiguous" ? read : read.kind === "number" ? thousandsDotReadings(text) : null;
  if (!reading) return read;
  return currencyMinorDigits(currency) <= 2
    ? { kind: "number", value: reading.thousands }
    : { kind: "ambiguous", thousands: reading.thousands, decimal: reading.decimal };
}

/** How an amount may be written, for the error a malformed one gets. */
export const TYPED_AMOUNT_FORMAT = "1234.5, 1,234.5 or 1.234,5";

/**
 * A labelled price or share count as `parseTypedNumber` reads it: the number,
 * or NaN when it is none. `1,234` throws naming both readings ("Shares 1,234
 * could be 1234 (thousands) or 1.234 (decimal comma); type 1234 or 1.234."),
 * so neither is stored by guess.
 */
export function readTypedNumber(value: unknown, label: string): number {
  const read = parseTypedNumber(value);
  if (read.kind === "ambiguous") throw new Error(`${label} ${ambiguousNumberMessage(String(value), read)}.`);
  return read.kind === "number" ? read.value : Number.NaN;
}

/** The refusal for an amount that reads two ways: both readings, the decimal one typed so it does not read two ways itself. */
function ambiguousAmountError(value: unknown, reading: { thousands: number; decimal: number }, label: string, code: string): Error {
  const decimal = String(reading.decimal);
  const decimalAs = thousandsDotReadings(decimal) ? `${decimal}0` : decimal;
  const digits = currencyMinorDigits(code);
  const because = digits > 2 ? `${code} has ${digits} decimals` : undefined;
  return new Error(`${label} ${ambiguousNumberMessage(String(value), reading, { because, decimalAs })}.`);
}

/**
 * A labelled amount of `currency` as `parseCurrencyAmount` reads it: the
 * number, or NaN when it is none. In a three-decimal currency `1,234` throws
 * naming both readings, the decimal one typed as 1.2340, since 1.234 reads two
 * ways there too.
 */
export function readCurrencyAmount(value: unknown, label: string, currency: string): number {
  const code = currency.trim().toUpperCase();
  const read = parseCurrencyAmount(value, code);
  if (read.kind === "ambiguous") throw ambiguousAmountError(value, read, label, code);
  return read.kind === "number" ? read.value : Number.NaN;
}

/**
 * A labelled amount to convert (`fx 81,000 EUR/USD`): a single comma or dot
 * and exactly three digits (`1,234`, `1.234`) could be thousands or a decimal
 * mark whatever the currency's minor units, so it throws naming both
 * readings, as `alerts add` refuses `1,234` for a price. A dot-decimal reader
 * typing `1.234` is never handed 1234. Anything else reads as
 * `readCurrencyAmount` reads it.
 */
export function readConvertedAmount(value: unknown, label: string, currency: string): number {
  const read = parseTypedNumber(value);
  const dotted = read.kind === "number" ? thousandsDotReadings(withoutUnderscores(value)) : null;
  const reading = read.kind === "ambiguous" ? read : dotted;
  if (reading) throw ambiguousAmountError(value, reading, label, currency.trim().toUpperCase());
  return readCurrencyAmount(value, label, currency);
}

/** What a dot and exactly three digits after one to three (`81.000`, `81.250`) could mean. */
export interface ThousandsDotReadings {
  /** The number as written, the dot a decimal point: 81. */
  decimal: number;
  /** The dot as many locales write it, between thousands: 81000. */
  thousands: number;
}

const THOUSANDS_DOT = /^([+-]?)([1-9]\d{0,2})\.(\d{3})$/;

/** Both readings of `81.000`; null for any other text, which has one. */
export function thousandsDotReadings(value: unknown): ThousandsDotReadings | null {
  const match = THOUSANDS_DOT.exec(typeof value === "string" ? value.trim() : "");
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return { decimal: sign * Number(`${match[2]}.${match[3]}`), thousands: sign * Number(`${match[2]}${match[3]}`) };
}

/**
 * Whether a dot and three digits was meant as a thousands separator, beside a
 * price it must be near (the last price): the number as written is more than
 * 90% away from it, while the thousands reading lands within 10%. A plain
 * dotted number otherwise keeps its meaning, and without a reference it is
 * read as written.
 */
export function meantThousandsDot(readings: ThousandsDotReadings, reference: number | null | undefined): boolean {
  if (reference == null || !Number.isFinite(reference) || reference === 0) return false;
  const scale = Math.abs(reference);
  return Math.abs(readings.decimal - reference) * 10 > scale * 9 && Math.abs(readings.thousands - reference) * 10 <= scale;
}
