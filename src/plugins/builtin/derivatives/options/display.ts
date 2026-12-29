import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { formatCompact } from "../../../../utils/format";
import { dayNeedsNoYear, formatShortDate } from "../../../../utils/datetime-format";
import { formatDay } from "../../../../utils/day-format";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { formatExpDate, formatExpDay } from "../../../../utils/options";
import { daysToExpiry, formatDaysToExpiry, isLiveOptionExpiry } from "../../../../utils/option-expiry";
import { formatReaderClockLabel, readerDate } from "../../../../utils/utc-time";
import type { DataTableCell } from "../../../../components";
import type { OptionColumn, OptionTableRow } from "./types";
import type { OptionSide } from "../../shared/volatility";
import {
  formatModelSpotPrice,
  modelSpotLabel,
  modelSpotStamp,
  modelSpotStampVariants,
  formatSpotTime,
  type OptionModelSpot,
} from "./model-spot";
import { openInterestAsOfLabel, volumeSessionLabel, type OpenInterestAsOf } from "./open-interest-as-of";

/**
 * What the options chain draws, in Simplified Chinese; every other language keeps the English passed in.
 * Reports, CSV and the remote tree never come through here.
 */
export function optionsText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, "options:", text) : text;
}

export function optionsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(optionsText(template, language), params);
}

/**
 * A chain header: the side keeps its letter, as in the band's `P/C`, and sits against the translated field
 * (`C买价`), so a pane fits the same fields as in English.
 */
export function optionColumnLabel(label: string, language: AppLanguage = getLanguage()): string {
  const [, side = "", field = label] = /^([CP]) (.+)$/.exec(label) ?? [];
  const text = optionsText(field, language);
  return text === field ? label : `${side}${text}`;
}

/** Localize headers for display; raw labels stay available to reports and CSV. */
export function localizeOptionColumns<C extends Pick<OptionColumn, "label">>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => {
    const displayLabel = optionColumnLabel(column.label, language);
    return displayLabel === column.label ? column : { ...column, displayLabel };
  });
}

/**
 * Localize the compact cells the chain draws. Reports and CSV keep the original
 * cell text/values, so only the visible text changes.
 */
export function optionDisplayCell(
  row: OptionTableRow,
  column: OptionColumn,
  cell: DataTableCell,
  language: AppLanguage = getLanguage(),
): DataTableCell {
  if (language !== "zh-CN") return cell;
  const contract = column.side === "call" ? row.call : column.side === "put" ? row.put : undefined;
  let text = cell.text;
  if ((column.field === "volume" || column.field === "openInterest") && contract) {
    const value = column.field === "volume" ? contract.volume : contract.openInterest;
    if (value != null && Number.isFinite(value)) text = formatCompact(value, { fixedDecimals: true, locale: language });
  } else if (cell.text === "stale") {
    text = optionsText("stale", language);
  }
  return text === cell.text ? cell : { ...cell, text, reportText: cell.reportText ?? cell.text };
}

export function optionExpiryDate(
  expiration: number,
  language: AppLanguage = getLanguage(),
  { year = true }: { year?: boolean } = {},
): string {
  if (language !== "zh-CN") return formatExpDate(expiration, { year });
  return formatShortDate(new Date(expiration * 1000), {
    year: year ? "numeric" : false,
    day: "numeric",
    utc: true,
    language,
  });
}

export function optionExpiryDay(
  expiration: number,
  language: AppLanguage = getLanguage(),
  now = Date.now(),
): string {
  if (language !== "zh-CN") return formatExpDay(expiration, now);
  return optionExpiryDate(expiration, language, {
    year: !dayNeedsNoYear((expiration * 1000 - now) / 86_400_000),
  });
}

export function optionDaysToExpiry(
  expiration: number,
  asOfMs: number,
  exchange: string | undefined,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return formatDaysToExpiry(expiration, asOfMs, exchange);
  return isLiveOptionExpiry(expiration, asOfMs, exchange)
    ? `${Math.max(0, daysToExpiry(expiration, asOfMs))}天`
    : optionsText("expired", language);
}

/** `~1d` from `optionGreekClock` reads as `~1天` in Simplified Chinese. */
export function optionGreekClockText(greekDays: string | null, language: AppLanguage = getLanguage()): string | null {
  if (language !== "zh-CN" || greekDays == null) return greekDays;
  return greekDays.replace(/^~(\d+)d$/, "~$1天");
}

function optionSideText(side: OptionSide, language: AppLanguage = getLanguage()): string {
  return optionsText(side === "call" ? "Call" : "Put", language);
}

const NEW_YORK_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function chineseDay(date: string): string {
  return formatShortDate(date, { year: "numeric", day: "numeric", utc: true, language: "zh-CN" });
}

export function optionModelSpotStampText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string | null {
  if (language !== "zh-CN") return modelSpotStamp(spot);
  const dated = Number.isFinite(spot.observedAt);
  const day = dated ? chineseDay(NEW_YORK_DATE.format(spot.observedAt)) : "";
  if (spot.basis === "future") {
    const label = `${spot.futureSymbol ?? "VX"} ${optionsText("future", language)}`;
    return dated ? `${label} ${day}` : label;
  }
  if (spot.basis === "close") {
    return dated ? `${optionsText("close", language)} ${day}` : optionsText("close", language);
  }
  return spot.session && dated ? `${optionsText(spot.session, language)} ${formatSpotTime(spot.observedAt)}` : null;
}

export function optionModelSpotStampVariantsText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string[] {
  if (language !== "zh-CN") return modelSpotStampVariants(spot);
  if (!optionModelSpotStampText(spot, language)) return [];
  if (spot.basis === "future") return [`${spot.futureSymbol ?? "VX"} ${optionsText("future", language)}`, optionsText("future", language)];
  if (spot.basis === "close") return [optionsText("close", language)];
  if (!spot.session) return [];
  return [
    `${optionsText(spot.session, language)} ${formatReaderClockLabel(spot.observedAt)}`,
    optionsText(spot.session, language),
  ];
}

export function optionModelSpotLabelText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return modelSpotLabel(spot);
  return optionModelSpotStampText(spot, language) ?? `${optionsText("last", language)} ${formatSpotTime(spot.observedAt)}`;
}

/** The extended print beside a close: `after hours 201.50`, `overnight mid 201.50`. */
export function optionExtendedPrintText(print: string | null, language: AppLanguage = getLanguage()): string | null {
  if (language !== "zh-CN" || print == null) return print;
  return print.replace(/^(after hours|pre-market|overnight)( mid)?/, (_, session: string, mid?: string) =>
    `${optionsText(session, language)}${mid ? ` ${optionsText("mid", language)}` : ""}`);
}

export function optionOpenInterestAsOfLabel(asOf: Pick<OpenInterestAsOf, "date"> | null, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return openInterestAsOfLabel(asOf);
  return asOf?.date
    ? optionsTemplate("OI as of {date}", { date: chineseDay(asOf.date) }, language)
    : optionsText("OI date not published", language);
}

export function optionVolumeSessionLabel(date: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return volumeSessionLabel(date);
  return optionsTemplate("Volume for {date}", { date: chineseDay(date) }, language);
}

export function optionOiShortText(date: string | null, language: AppLanguage = getLanguage()): string {
  return date ? optionsTemplate("OI {date}", { date: formatDay(date, "no-year") }, language) : optionsText("OI undated", language);
}

export function optionVolumeShortText(date: string, language: AppLanguage = getLanguage()): string {
  return optionsTemplate("Vol {date}", { date: formatDay(date, "no-year") }, language);
}

export function optionHiddenFieldsText(count: number, language: AppLanguage = getLanguage()): string {
  return optionsTemplate(count === 1 ? "{count} field hidden" : "{count} fields hidden", { count }, language);
}

/** The footer's Greeks price: the VX future, a spot index standing in for it, or the last trade with its time. */
export function optionBasisFooterText(spot: OptionModelSpot, short: boolean, language: AppLanguage = getLanguage()): string {
  const price = formatModelSpotPrice(spot.price);
  if (spot.basis === "future") {
    const contract = spot.futureSymbol ?? "VX";
    return short ? `${contract} ${price}` : optionsTemplate("{contract} future {price}", { contract, price }, language);
  }
  if (spot.vixSpotFallback) {
    return optionsTemplate(short ? "spot ^VIX {price}" : "spot ^VIX {price} (no matched VX future)", { price }, language);
  }
  if (!short) return optionsTemplate("spot {price} {label}", { price, label: optionModelSpotLabelText(spot, language) }, language);
  const clock = formatReaderClockLabel(spot.observedAt);
  const time = readerDate(spot.observedAt) === readerDate(Date.now()) ? clock : footerDate(spot.observedAt)?.full ?? clock;
  return optionsTemplate("{price} last {time}", { price, time }, language);
}

/** What the quote cleaner dropped: `187 zero open interest, 74 zero bid or ask`. */
function optionFilterSummaryText(text: string, language: AppLanguage): string {
  return text.split(", ").map((part) => {
    const [, count, reason] = /^(\d+) (.+)$/.exec(part) ?? [];
    return count ? optionsTemplate("{count} {reason}", { count, reason: optionsText(reason!, language) }, language) : part;
  }).join("，");
}

/**
 * Localize known client messages and warnings raised around the options view.
 * Unknown provider errors are returned verbatim, and so is a longer note that opens with a sentence known here:
 * a pattern takes a symbol as one word and a name without a full stop, so it never reads on into the next sentence.
 */
export function optionsUiMessage(text: string, language: AppLanguage = getLanguage()): string {
  if (!text || language !== "zh-CN") return text;
  const exact = optionsText(text, language);
  if (exact !== text) return exact;

  let match = /^Options chain does not match underlying (\S+)$/.exec(text);
  if (match) return optionsTemplate("Options chain does not match underlying {symbol}", { symbol: match[1]! }, language);
  match = /^Expiry (\d{4}-\d{2}-\d{2}) unavailable$/.exec(text);
  if (match) return optionsTemplate("Expiry {date} unavailable", { date: match[1]! }, language);
  match = /^Selected ([^ ]+) (call|put) unavailable$/.exec(text);
  if (match) {
    return optionsTemplate("Selected {strike} {side} unavailable", {
      strike: match[1]!, side: optionSideText(match[2] as OptionSide, language),
    }, language);
  }
  match = /^Treasury: (.+)$/.exec(text);
  if (match) return optionsTemplate("Treasury: {message}", { message: optionsUiMessage(match[1]!, language) }, language);
  match = /^Adjacent expiry: (.+)$/.exec(text);
  if (match) return optionsTemplate("Adjacent expiry: {message}", { message: optionsUiMessage(match[1]!, language) }, language);
  if (text.includes("; ")) {
    const parts = text.split("; ");
    const mapped = parts.map((part) => optionsUiMessage(part, language));
    if (mapped.some((part, index) => part !== parts[index])) return mapped.join("；");
  }
  match = /^Treasury (\S+) rate held outside the published tenor range$/.exec(text);
  if (match) {
    return optionsTemplate("Treasury {maturity} rate held outside the published tenor range", { maturity: match[1]! }, language);
  }
  match = /^(\d+) butterfly arbitrage warnings?$/.exec(text);
  if (match) return optionsTemplate("{count} butterfly arbitrage warning(s)", { count: Number(match[1]) }, language);
  match = /^No paired two-sided quotes after cleaning: ([^.]+)$/.exec(text);
  if (match) {
    return optionsTemplate("No paired two-sided quotes after cleaning: {counts}", {
      counts: optionFilterSummaryText(match[1]!, language),
    }, language);
  }
  for (const label of ["HV30 unavailable: ", "Daily history unavailable: ", "Realized volatility unavailable: "]) {
    if (text.startsWith(label)) {
      const reason = text.slice(label.length);
      return optionsTemplate(`${label.trimEnd()} {reason}`, { reason: optionsText(reason, language) }, language);
    }
  }
  match = /^No options available for (\S+)\.$/.exec(text);
  if (match) return optionsTemplate("No options available for {ticker}.", { ticker: match[1]! }, language);
  match = /^Options are not available for (\S+)\.$/.exec(text);
  if (match) return optionsTemplate("Options are not available for {ticker}.", { ticker: match[1]! }, language);
  match = /^Options on spot FX pairs \((\S+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on spot FX pairs ({pair}) are not served.", { pair: match[1]! }, language);
  match = /^OTC FX volatility is not covered for (\S+)\.$/.exec(text);
  if (match) return optionsTemplate("OTC FX volatility is not covered for {pair}.", { pair: match[1]! }, language);
  match = /^Options on CME [^.]+ futures \((\S+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on CME currency futures ({symbol}) are not served.", { symbol: match[1]! }, language);
  match = /^Options on ([A-Z0-9]+) listings \((\S+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on {venue} listings ({listing}) are not served.", { venue: match[1]!, listing: match[2]! }, language);
  match = /^Options data covers US listings only, and (\S+) is listed on ([^.]+)\.$/.exec(text);
  if (match) return optionsTemplate("Options data covers US listings only, and {listing} is listed on {venue}.", { listing: match[1]!, venue: match[2]! }, language);
  match = /^Options data covers US listings only, so (\S+) has no current IV\.$/.exec(text);
  if (match) return optionsTemplate("Options data covers US listings only, so {symbol} has no current IV.", { symbol: match[1]! }, language);
  match = /^Nearest listed alternative: (\S+) \(([^.]+)\)\.$/.exec(text);
  if (match) return optionsTemplate("Nearest listed alternative: {symbol} ({name}).", { symbol: match[1]!, name: match[2]! }, language);
  match = /^Currency funds with listed options: (\S+(?:, \S+)*)\.$/.exec(text);
  if (match) return optionsTemplate("Currency funds with listed options: {funds}.", { funds: match[1]! }, language);
  match = /^no expiry (\d{4}-\d{2}-\d{2})(?: for (\S+))?; the chain lists no expiries$/.exec(text);
  if (match) return optionSubject(match[2]) + optionsTemplate("no expiry {date}; the chain lists no expiries", { date: match[1]! }, language);
  match = /^no expiry (\d{4}-\d{2}-\d{2})(?: for (\S+))?; available: ([^.;]+)$/.exec(text);
  if (match) {
    return optionSubject(match[2])
      + optionsTemplate("no expiry {date}; available: {choices}", { date: match[1]!, choices: optionChoicesText(match[3]!) }, language);
  }
  match = /^no option contracts returned for (?:(\S+) )?expiry (\d{4}-\d{2}-\d{2}); nearest others: ([^.;]+)$/.exec(text);
  if (match) {
    return optionSubject(match[1]) + optionsTemplate("no option contracts returned for expiry {date}; nearest others: {choices}", {
      date: match[2]!, choices: optionChoicesText(match[3]!),
    }, language);
  }
  return text;
}

/** The ticker a message names, leading its Chinese sentence. */
function optionSubject(symbol: string | undefined): string {
  return symbol ? `${symbol} ` : "";
}

function optionChoicesText(choices: string): string {
  return choices.replace(/ ?\(\+(\d+) more\)/g, "（另有 $1 个）");
}

export function optionPositionText(
  count: number,
  side: OptionSide,
  strike: number,
  short: boolean,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    return `Position: ${count} ${side} contract${Math.abs(count) !== 1 ? "s" : ""}${short ? " (SHORT)" : ""} @ $${strike}`;
  }
  return optionsTemplate(short ? "Position: {count} {side} contracts (SHORT) @ ${strike}" : "Position: {count} {side} contracts @ ${strike}", {
    count, side: optionSideText(side, language), strike,
  }, language);
}
