import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { formatCompact } from "../../../../utils/format";
import { dayNeedsNoYear, formatClockTime, formatShortDate } from "../../../../utils/datetime-format";
import { formatExpDate, formatExpDay } from "../../../../utils/options";
import { daysToExpiry, formatDaysToExpiry, isLiveOptionExpiry, missingExpiryText } from "../../../../utils/option-expiry";
import { readerClockZone, readerDate, readerZoneLabel } from "../../../../utils/utc-time";
import type { DataTableCell } from "../../../../components";
import type { OptionColumn, OptionTableRow } from "./types";
import type { OptionSide } from "../../shared/volatility";
import {
  modelSpotLabel,
  modelSpotStamp,
  modelSpotStampVariants,
  formatCalendarDay,
  formatSpotTime,
  type OptionModelSpot,
} from "./model-spot";
import type { OpenInterestAsOf } from "./open-interest-as-of";
import {
  IV_FILLED_DETAIL,
  IV_FILLED_NOTE,
  IV_FILLED_SHORT,
  IV_UNSOLVED_NOTE,
  IV_UNSOLVED_SHORT,
} from "./analytics";
import { strikeWindowShortLabel, type StrikeWindow } from "./strike-window";

/**
 * Simplified-Chinese display text for the options entry. Every helper returns its
 * input unchanged in en, zh-TW, es, ja and ko, so dictionaries, reports and
 * exports keep their existing language.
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

export function optionColumnLabel(label: string, language: AppLanguage = getLanguage()): string {
  return optionsText(label, language);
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

export function optionSideText(side: OptionSide | "call" | "put", language: AppLanguage = getLanguage()): string {
  return side === "call" ? optionsText("Call", language) : optionsText("Put", language);
}

export function optionFieldLabel(field: { label: string }, language: AppLanguage = getLanguage()): string {
  return optionsText(field.label, language);
}

export function optionFieldDescription(field: { description: string }, language: AppLanguage = getLanguage()): string {
  return optionsText(field.description, language);
}

const NEW_YORK_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function optionCalendarDay(date: string, language: AppLanguage): string {
  if (language !== "zh-CN") return formatCalendarDay(date);
  return formatShortDate(date, { year: "numeric", day: "numeric", utc: true, language });
}

function localizedSession(session: NonNullable<OptionModelSpot["session"]>, language: AppLanguage): string {
  return optionsText(session, language);
}

export function optionModelSpotStampText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string | null {
  if (language !== "zh-CN") return modelSpotStamp(spot);
  const dated = Number.isFinite(spot.observedAt);
  const day = dated ? optionCalendarDay(NEW_YORK_DATE.format(spot.observedAt), language) : "";
  if (spot.basis === "future") {
    const label = `${spot.futureSymbol ?? "VX"} ${optionsText("future", language)}`;
    return dated ? `${label} ${day}` : label;
  }
  if (spot.basis === "close") {
    return dated ? `${optionsText("close", language)} ${day}` : optionsText("close", language);
  }
  return spot.session && dated ? `${localizedSession(spot.session, language)} ${formatSpotTime(spot.observedAt)}` : null;
}

export function optionModelSpotStampVariantsText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string[] {
  if (language !== "zh-CN") return modelSpotStampVariants(spot);
  if (!optionModelSpotStampText(spot, language)) return [];
  if (spot.basis === "future") return [`${spot.futureSymbol ?? "VX"} ${optionsText("future", language)}`, optionsText("future", language)];
  if (spot.basis === "close") return [optionsText("close", language)];
  if (!spot.session) return [];
  return [
    `${localizedSession(spot.session, language)} ${formatClockTime(spot.observedAt, "", readerClockZone())} ${readerZoneLabel(spot.observedAt)}`,
    localizedSession(spot.session, language),
  ];
}

export function optionModelSpotLabelText(spot: OptionModelSpot, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return modelSpotLabel(spot);
  return optionModelSpotStampText(spot, language) ?? `${optionsText("last", language)} ${formatSpotTime(spot.observedAt)}`;
}

export function optionExtendedPrintText(
  raw: string | null,
  language: AppLanguage = getLanguage(),
): string | null {
  if (language !== "zh-CN" || raw == null) return raw;
  const session = raw.startsWith("after hours") ? "after hours"
    : raw.startsWith("pre-market") ? "pre-market" : raw.startsWith("overnight") ? "overnight" : null;
  if (!session) return raw;
  const rest = raw.slice(session.length);
  if (rest.startsWith(" mid ")) return `${optionsText(session, language)} ${optionsText("mid", language)}${rest.slice(4)}`;
  return `${optionsText(session, language)}${rest}`;
}

export function optionOpenInterestAsOfLabel(asOf: Pick<OpenInterestAsOf, "date"> | null, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    return asOf?.date ? `OI as of ${formatCalendarDay(asOf.date)}` : "OI date not published";
  }
  return asOf?.date
    ? optionsTemplate("OI as of {date}", { date: optionCalendarDay(asOf.date, language) }, language)
    : optionsText("OI date not published", language);
}

export function optionVolumeSessionLabel(date: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return `Volume for ${formatCalendarDay(date)}`;
  return optionsTemplate("Volume for {date}", { date: optionCalendarDay(date, language) }, language);
}

export function optionOiShortText(date: string | null, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return date ? `OI ${formatDayNoYear(date, language)}` : "OI undated";
  return date
    ? optionsTemplate("OI {date}", { date: formatDayNoYear(date, language) }, language)
    : optionsText("OI undated", language);
}

export function optionVolumeShortText(date: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return `Vol ${formatDayNoYear(date, language)}`;
  return optionsTemplate("Vol {date}", { date: formatDayNoYear(date, language) }, language);
}

function formatDayNoYear(date: string, language: AppLanguage): string {
  const dateLanguage = language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en";
  return formatShortDate(date, { year: false, day: "2-digit", utc: true, language: dateLanguage });
}

export function optionIvFilledNote(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? optionsText(IV_FILLED_NOTE, language) : IV_FILLED_NOTE;
}

export function optionIvFilledShort(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? optionsText(IV_FILLED_SHORT, language) : IV_FILLED_SHORT;
}

export function optionIvFilledDetail(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? optionsText(IV_FILLED_DETAIL, language) : IV_FILLED_DETAIL;
}

export function optionIvUnsolvedNote(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? optionsText(IV_UNSOLVED_NOTE, language) : IV_UNSOLVED_NOTE;
}

export function optionIvUnsolvedShort(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? optionsText(IV_UNSOLVED_SHORT, language) : IV_UNSOLVED_SHORT;
}

export function optionHiddenFieldsText(count: number, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN"
    ? optionsTemplate("{count} fields hidden", { count }, language)
    : `${count} ${count === 1 ? "field" : "fields"} hidden`;
}

export function optionHiddenFieldsShort(count: number, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN"
    ? optionsTemplate("{count} hidden", { count }, language)
    : `${count} hidden`;
}

export function optionHiddenFieldsTitle(fields: readonly string[], language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    const hiddenFields = fields.join(", ");
    return `Too narrow for ${hiddenFields}: a wider pane shows them, and Export CSV keeps them.`;
  }
  return optionsTemplate("Too narrow for {fields}: a wider pane shows them, and Export CSV keeps them.", {
    fields: fields.join("、"),
  }, language);
}

export function optionBasisFooterText(spot: OptionModelSpot, short: boolean, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    if (!short) {
      return spot.basis === "future" ? `${spot.futureSymbol ?? "VX"} future ${formatModelSpotPriceForDisplay(spot.price)}`
        : spot.vixSpotFallback ? `spot ^VIX ${formatModelSpotPriceForDisplay(spot.price)} (no matched VX future)`
          : `spot ${formatModelSpotPriceForDisplay(spot.price)} ${modelSpotLabel(spot)}`;
    }
    return spot.basis === "future" ? `${spot.futureSymbol ?? "VX"} ${formatModelSpotPriceForDisplay(spot.price)}`
      : spot.vixSpotFallback ? `spot ^VIX ${formatModelSpotPriceForDisplay(spot.price)}`
        : `${formatModelSpotPriceForDisplay(spot.price)} last ${readerDateText(spot.observedAt, language)}`;
  }
  const price = formatModelSpotPriceForDisplay(spot.price);
  if (spot.basis === "future") return optionsTemplate("{contract} future {price}", { contract: spot.futureSymbol ?? "VX", price }, language);
  if (spot.vixSpotFallback) {
    return short
      ? optionsTemplate("spot ^VIX {price}", { price }, language)
      : optionsTemplate("spot ^VIX {price} (no matched VX future)", { price }, language);
  }
  if (short) return optionsTemplate("{price} last {time}", { price, time: readerDateText(spot.observedAt, language) }, language);
  return optionsTemplate("spot {price} {label}", { price, label: optionModelSpotLabelText(spot, language) }, language);
}

function formatModelSpotPriceForDisplay(price: number): string {
  return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: price < 1 ? 4 : 2 });
}

function readerDateText(time: number, language: AppLanguage): string {
  const today = readerDate(time) === readerDate(Date.now());
  if (today) return `${formatClockTime(time, "", readerClockZone())} ${readerZoneLabel(time)}`;
  const dateLanguage = language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en";
  return `${formatShortDate(time, { language: dateLanguage })} ${formatClockTime(time, "", readerClockZone())}`;
}

export function optionStrikeShortLabel(window: StrikeWindow, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return strikeWindowShortLabel(window);
  if (window.kind === "all") return optionsText("All", language);
  if (window.kind === "around") return `±${window.count}`;
  const text = (n: number) => n.toFixed(2).replace(/^0\./, ".");
  return `Δ ${text(window.min)}-${text(window.max)}`;
}

export function optionStrikeFallbackNotice(fallback: "no-price" | "no-delta" | null, language: AppLanguage = getLanguage()): string | null {
  if (!fallback) return null;
  return language === "zh-CN"
    ? optionsText(fallback === "no-delta"
      ? "The delta window needs a current underlying quote; showing every strike."
      : "No price to centre the strike window on; showing every strike.", language)
    : fallback === "no-delta"
      ? "The delta window needs a current underlying quote; showing every strike."
      : "No price to centre the strike window on; showing every strike.";
}

const OPTIONS_FILTER_LABELS: Readonly<Record<string, string>> = {
  "zero bid or ask": "零买卖报价",
  "wide spread": "价差过宽",
  "zero open interest": "零未平仓量",
  crossed: "报价交叉",
  "stale duplicate": "过期重复",
  "invalid contract": "无效合约",
};

function optionFilterSummaryText(text: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return text;
  return text.split(", ").map((part) => {
    const match = /^(\d+) (.+)$/.exec(part);
    if (!match) return part;
    const label = OPTIONS_FILTER_LABELS[match[2]!];
    return label ? `${match[1]} ${label}` : part;
  }).join("，");
}

/**
 * Localize known client messages and warnings raised around the options view.
 * Unknown provider errors are returned verbatim.
 */
export function optionsUiMessage(text: string, language: AppLanguage = getLanguage()): string {
  if (!text || language !== "zh-CN") return text;
  const exact = optionsText(text, language);
  if (exact !== text) return exact;

  let match = /^Options chain does not match underlying (.+)$/.exec(text);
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
    if (mapped.some((part, index) => part !== parts[index])) return mapped.join("; ");
  }
  match = /^Treasury (.+) rate held outside the published tenor range$/.exec(text);
  if (match) {
    return optionsTemplate("Treasury {maturity} rate held outside the published tenor range", { maturity: match[1]! }, language);
  }
  match = /^(\d+) butterfly arbitrage warnings?$/.exec(text);
  if (match) return optionsTemplate("{count} butterfly arbitrage warning(s)", { count: Number(match[1]) }, language);
  match = /^No paired two-sided quotes after cleaning: (.+)$/.exec(text);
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
  match = /^No options available for (.+)\.$/.exec(text);
  if (match) return optionsTemplate("No options available for {ticker}.", { ticker: match[1]! }, language);
  match = /^Options are not available for (.+)\.$/.exec(text);
  if (match) return optionsTemplate("Options are not available for {ticker}.", { ticker: match[1]! }, language);
  match = /^Options on spot FX pairs \((.+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on spot FX pairs ({pair}) are not served.", { pair: match[1]! }, language);
  match = /^OTC FX volatility is not covered for (.+)\.$/.exec(text);
  if (match) return optionsTemplate("OTC FX volatility is not covered for {pair}.", { pair: match[1]! }, language);
  match = /^Options on CME (.+) futures \((.+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on CME {currency} futures ({symbol}) are not served.", { currency: match[1]!, symbol: match[2]! }, language);
  match = /^Options on ([A-Z0-9]+) listings \((.+)\) are not served\.$/.exec(text);
  if (match) return optionsTemplate("Options on {venue} listings ({listing}) are not served.", { venue: match[1]!, listing: match[2]! }, language);
  match = /^Options data covers US listings only, and (.+) is listed on (.+)\.$/.exec(text);
  if (match) return optionsTemplate("Options data covers US listings only, and {listing} is listed on {venue}.", { listing: match[1]!, venue: match[2]! }, language);
  match = /^Options data covers US listings only, so (.+) has no current IV\.$/.exec(text);
  if (match) return optionsTemplate("Options data covers US listings only, so {symbol} has no current IV.", { symbol: match[1]! }, language);
  match = /^Nearest listed alternative: (.+) \((.+)\)\.$/.exec(text);
  if (match) return optionsTemplate("Nearest listed alternative: {symbol} ({name}).", { symbol: match[1]!, name: match[2]! }, language);
  match = /^Currency funds with listed options: (.+)\.$/.exec(text);
  if (match) return optionsTemplate("Currency funds with listed options: {funds}.", { funds: match[1]! }, language);
  match = /^no expiry (\d{4}-\d{2}-\d{2})(?: for (.+))?; the chain lists no expiries$/.exec(text);
  if (match) {
    return match[2]
      ? optionsTemplate("No expiry {date} for {subject}; the chain lists no expiries", { date: match[1]!, subject: match[2]! }, language)
      : optionsTemplate("No expiry {date}; the chain lists no expiries", { date: match[1]! }, language);
  }
  match = /^no expiry (\d{4}-\d{2}-\d{2})(?: for (.+))?; available: (.+)$/.exec(text);
  if (match) {
    return match[2]
      ? optionsTemplate("No expiry {date} for {subject}; available: {choices}", {
        date: match[1]!, subject: match[2]!, choices: optionChoicesText(match[3]!, language),
      }, language)
      : optionsTemplate("No expiry {date}; available: {choices}", {
        date: match[1]!, choices: optionChoicesText(match[3]!, language),
      }, language);
  }
  match = /^no option contracts returned for (.+) expiry (\d{4}-\d{2}-\d{2}); nearest others: (.+)$/.exec(text);
  if (match) {
    return optionsTemplate("No option contracts returned for {subject} expiry {date}; nearest others: {choices}", {
      subject: match[1]!, date: match[2]!, choices: optionChoicesText(match[3]!, language),
    }, language);
  }
  return text;
}

function optionChoicesText(choices: string, language: AppLanguage): string {
  if (language !== "zh-CN") return choices;
  return choices.replace(/\(\+(\d+) more\)/g, "（另有 $1 个）");
}

export function optionsMissingExpiryText(
  requested: number,
  expirations: readonly number[],
  language: AppLanguage = getLanguage(),
  subject?: string,
): string {
  const raw = missingExpiryText(requested, expirations, subject);
  if (language !== "zh-CN") return raw;
  const message = optionsUiMessage(raw, language);
  return message.charAt(0).toUpperCase() + message.slice(1);
}

export function optionNoServiceTitle(
  rawTitle: string | null,
  language: AppLanguage = getLanguage(),
): string | null {
  return rawTitle == null ? null : optionsUiMessage(rawTitle, language);
}

export function optionNoServiceHint(rawHint: string, language: AppLanguage = getLanguage()): string {
  return optionsUiMessage(rawHint, language);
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
  return optionsTemplate("Position: {count} {side} contracts{short} @ ${strike}", {
    count,
    side: optionSideText(side, language),
    short: short ? optionsText("short", language) : "",
    strike,
  }, language);
}
