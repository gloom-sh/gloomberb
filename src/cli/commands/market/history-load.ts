import { splitShareTerms } from "../../../market-data/split-terms";
import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import { type TimeRange, TIME_RANGES } from "../../../time-series/range";
import { RANGE_HISTORY_RESOLUTION, isIntradayResolution, CHART_RESOLUTION_STEP_MS } from "../../../time-series/resolution";
import { yearToDateStartIndex } from "../../../market-data/market/year-to-date";
import { barCloseSession } from "../../../market-data/market/bar-period";
import type { MarketDataRequestContext } from "../../../types/data-provider";
import type { DemergerAction, PricePoint, CorporateActionsData, Quote, SplitAction } from "../../../types/financials";
import { quoteFormatOptions } from "../../../market-data/market/format";
import { isIndexLevel, indexBarVolume } from "../../../market-data/market/index-level";
import { calendarVenue } from "../../../market-data/market/change-basis";
import { futuresSettlementTime } from "../../../market-data/market/session-close-note";
import { takeOption } from "../command-utils";
import { priceBasisBreaks, priceBasisDrawdownNotice } from "../../../market-data/market/split-price-basis";
import { isCurrencyPairListing } from "../../../utils/fx-market-hours";
import { resolveCurrencyUnit, currencyUnitLabel } from "../../../utils/currency-units";
import { isFuturesInstrument, loadFuturesContractTerms, futuresPriceUnit, loadFuturesPriceUnit } from "../../../market-data/futures-contract";
import { isContinuousFuture } from "../../../market-data/futures-roll-returns";
import { calendarMonthsBefore } from "../../../utils/calendar-date";
import { apiClient } from "../../../api-client";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../api-client/plan-rules";
import { dailyFxLeg, loadDailyFxCloses, fxCloseOnOrBefore } from "../../../market-data/fx-closes";
import type { PriceHistoryResult } from "../../../types/price-history";
import { WindowBeforeFirstBarError, historyCoverageNotice } from "../../../sources/history-coverage";
import { fetchHistoryResult } from "../../../sources/history-result";
import { settleWithin } from "../../../utils/async-deadline";
import { withPriceAdjustmentFlags, withSplitFlags, historyDemergerNote, historyAdjustmentNote, hasPriceBreak, withDemergerFlags, SPLIT_FLAG } from "../../history-demergers";
import type { FxInterventionsPayload } from "../../../api-client/fx-interventions";
import { type FxInterventionPair, fxInterventionWindowNote, fxInterventionPair } from "../../../market-data/fx-interventions";
import { ALL_HISTORY_REACH_MONTHS, subtractTimeRange } from "../../../time-series/date-window";
import { type PriceWindow, isPastPriceWindow, loadPriceWindowHistory, priceWindowInterval, priceWindowText, historyFirstBarDay } from "../../../utils/price-window";
import { BAR_INTERVAL_LABELS, type HistoryUnit, type HistoryRow, type HistoryVolume, dailyRebuildSpans, withDailyRebuiltBars, historyUnit, historyVolume, quotedPriceDivisor, historyRows, formingPeriodBar, closedPeriodBarDay, historyVolumeNote, historyVolumeBasis, historyGapNote, historyCoverageWarning, historyPriceDecimals, historyNotes, historyJumpNote, historyRescaleNote, historyFlagNote, historyOpenNote, historyWickNote, historyCopiedCloseNote, historyMissingVolumeNote, historyVenueVolumeNote, historyRollNote, historyThinNote, historyBarStatusNote, venueTradingDay } from "../../history-rows";
import type { CatalogSeriesHistory } from "../../history-catalog-series";
import { failWithError, NO_DATA_CODE } from "../../errors";
import { mapWithConcurrency } from "../../../utils/concurrency";
import { CRYPTO_BOARD_HINT } from "../crypto-hints";
import { futuresBoardContract, treasuryFuturesTick } from "../../../market-data/futures-board";
import { dailyHistoryIssue, dailyOrLongerBarSize, reconcileUsDailyClose, withSessionBar, DAY_SO_FAR_TEXT } from "../../../time-series/session-bar";
import { requestedBarSize } from "../../../time-series/bar-spacing";
import { rowsFreshness } from "../../freshness";
import { cloudRealtimeAccess, barHistoryFreshness, barResolutionFromDates } from "../../../plugins/builtin/shared/report-freshness";
import { type CliListing, type ListingIdentity, loadBareVenues, loadListingQuoteAnswer, listingFateLoader, loadForListing, isNoProviderError, failUnchosenListing, listingIdentity, listingChoiceNotes, ownedCodeNotes } from "../../listing-arg";
import { searchRecordedListingEnd, noQuoteLastTraded, noQuoteLastTradeNote, listingFateNotes, usVenueOf } from "../../../tickers/listing-fate";
import { isUnservedWithoutReason } from "../../../sources/provider-errors";
import { isNetworkFailure } from "../../../utils/network-failure";
import { type ReportFreshness, withSavedCopy } from "../../pane-functions/freshness";
import { subMinuteDataMessage, isSubMinuteInterval } from "../../known-gaps";
import { isCryptoPairSymbol } from "../../../utils/crypto-pair";
import { isUsEquityExchange } from "../../../utils/exchanges";
import { classifyInstrumentType } from "../../../tickers/instrument-kind";
import type { MarketContext } from "../../types";
import { errorMessage } from "../../quote-answer";
import { fxSubUnit } from "../../fx-pair";
import { loadInterventionsFor } from "./shared";

/** The ranges `history` takes: the chart ranges, and YTD, which runs from the prior year's last close. */
type HistoryRange = TimeRange | "YTD";

export const HISTORY_RANGES: HistoryRange[] = [...TIME_RANGES.slice(0, TIME_RANGES.indexOf("1Y")), "YTD", ...TIME_RANGES.slice(TIME_RANGES.indexOf("1Y"))];

const VALID_RANGES = new Set<HistoryRange>(HISTORY_RANGES);

/** The ranges as other tools spell them, which `--range` reads too: a week of sessions is 5d. */
export const HISTORY_RANGE_ALIASES = "5d, 1mo, 3mo, 6mo, 1y, 5y and max";

/**
 * A range as typed, in any case and as other tools spell it: `1mo`, `1m` and `1 month` are 1M, `1wk`
 * and `5d` (a week's five sessions) 1W, `5yr` 5Y, `max` ALL.
 */
function readHistoryRange(value: string): HistoryRange | null {
  const typed = value.trim().toUpperCase().replace(/\s+/g, "");
  if (typed === "MAX") return "ALL";
  const spelled = /^(\d+)(D|DAYS?|W|WKS?|WEEKS?|M|MOS?|MONTHS?|Y|YRS?|YEARS?)$/.exec(typed);
  const range = (spelled ? `${spelled[1]}${spelled[2]![0]}` : typed) as HistoryRange;
  if (range === "5D" as HistoryRange || range === "7D" as HistoryRange) return "1W";
  return VALID_RANGES.has(range) ? range : null;
}

/**
 * The range a symbol's place holds, typed as a count and a unit (`1mo`, `3m`,
 * `5 days`), or null. `history CC=F 1mo` loaded 1MO, a Milan listing, beside
 * cocoa. A bare word stays a symbol: ALL and MAX are listings, and YTD only
 * means a range after --range.
 */
export function rangeTypedAsSymbol(entry: string): HistoryRange | null {
  return /^\s*\d+\s*[a-z]+\s*$/i.test(entry) ? readHistoryRange(entry) : null;
}

export function parseRange(value: string | undefined, ctx: Parameters<CliCommandDef["execute"]>[1]): HistoryRange {
  const range = readHistoryRange(value ?? "1Y");
  // A date (2026/08/01, 2026-08-01, 2026) is where bars start, which --from takes; --range is a span back from now.
  const from = range ? null : rangeTypedAsDate(value ?? "");
  if (from) {
    ctx.fail(`--range takes a span back from now, such as 3M or 1Y; ${value} is a date.`,
      `For the bars from ${from}: --from ${from}${from.length > 4 ? "" : " (a year alone is from its first day)"}, with --to for an end.`);
  }
  if (!range) ctx.fail(`Unknown range "${value}".`, `Use one of ${HISTORY_RANGES.join(", ")}, or ${HISTORY_RANGE_ALIASES}.`);
  return range!;
}

/** A date typed for --range, as --from takes it (2026-08-01 for 2026/08/01 or 2026.08.01, a year as is); null for anything else. */
function rangeTypedAsDate(value: string): string | null {
  const typed = value.trim();
  if (/^(?:19|20)\d{2}$/.test(typed)) return typed;
  const date = /^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(typed);
  if (!date) return null;
  const iso = `${date[1]}-${date[2]!.padStart(2, "0")}-${date[3]!.padStart(2, "0")}`;
  return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? null : iso;
}

/**
 * A crypto pair that will not load points at the crypto board. Structured
 * formats keep the error as thrown, and so does no connection at all, which
 * the board cannot get past either.
 */
function failHistory(error: unknown, symbol: string, ctx: Parameters<CliCommandDef["execute"]>[1], range?: TimeRange): never {
  // A window before the listing's first bar has none to give, asked now or later: "No bars before 2014-09-17 for BTC-USD."
  if (error instanceof WindowBeforeFirstBarError) failWithError({ code: NO_DATA_CODE, message: error.message, retryable: false });
  // A range of intraday bars no source has current bars for (a venue with daily bars only, or bars behind its last
  // session) says so and offers the daily view, never that no provider is available. A coin keeps the crypto board's
  // pointer below: its bars trade around the clock, so a miss is the feed's, not a venue's hours.
  const resolution = range ? RANGE_HISTORY_RESOLUTION[range] : null;
  if (range && resolution && isIntradayResolution(resolution) && !isCryptoPairSymbol(symbol) && isUnservedWithoutReason(error)) {
    failWithError({
      code: NO_DATA_CODE,
      message: `No current ${BAR_INTERVAL_LABELS[resolution]} bars for ${symbol}.`,
      details: `For daily bars: gloom history ${symbol} --range 1M`,
      retryable: true,
    });
  }
  if (ctx.cliOptions.format !== "text" || !isCryptoPairSymbol(symbol) || isNetworkFailure(error)) throw error;
  return ctx.fail(errorMessage(error) ?? `No history available for ${symbol}`, CRYPTO_BOARD_HINT);
}

export const HISTORY_USAGE = "history <symbol...> [--range <range> | --from <year|date> [--to <year|date>]]";

export const HISTORY_ALL_RANGE = "ALL gives the whole history the source keeps, from its first bar, and says where that is";

export const HISTORY_YTD_RANGE = "YTD starts at the prior year's last close, the one year-to-date returns are measured from";

/** Options people reach for to ask for dates, which history answers with --from and --to (or --start and --end). */
const DATE_WINDOW_OPTIONS = new Set(["--since", "--until", "--date", "--start-date", "--end-date"]);

/** Options people reach for to pick a bar size, which history takes as --interval. */
const BAR_SIZE_OPTIONS = new Set(["--resolution", "--bar", "--bars", "--bar-size", "--granularity", "--timeframe", "--frequency", "--freq", "--tick", "--ticks"]);

/** The symbol `history` was given: the first word that is not an option or the value after one. */
function historySymbolArg(args: readonly string[]): string | undefined {
  return args.find((arg, index) => !arg.startsWith("-")
    && !(index > 0 && args[index - 1]!.startsWith("--") && !args[index - 1]!.includes("=")));
}

export function historyOptionHint(flag: string, args: readonly string[]): string | null {
  if (DATE_WINDOW_OPTIONS.has(flag)) {
    return `history takes dates as --from and --to (or --start and --end), each a year or a date (--from 2007 --to 2009), or a --range: ${HISTORY_RANGES.join(", ")}.`;
  }
  if (BAR_SIZE_OPTIONS.has(flag)) return historyBarSizeHint(historySymbolArg(args));
  return null;
}

/** What `history` says to a bar size asked for, as an option or in a symbol's place: it picks one per range, and where finer bars are. */
function historyBarSizeHint(symbol: string | undefined): string {
  return `history serves each --range in one bar size; --interval daily, weekly or monthly picks one. ${subMinuteDataMessage(symbol)}`;
}

/** The bar sizes `--interval` takes, by the words people write them in. */
const HISTORY_INTERVALS: Readonly<Record<string, HistoryInterval>> = {
  daily: "1d", day: "1d", "1d": "1d", d: "1d",
  weekly: "1wk", week: "1wk", "1wk": "1wk", "1w": "1wk", w: "1wk",
  monthly: "1mo", month: "1mo", "1mo": "1mo", mo: "1mo",
};

/** A bar size `--interval` picks in place of the one the range or window comes in. */
type HistoryInterval = "1d" | "1wk" | "1mo";

/** `--interval daily|weekly|monthly`, the bar size every range and window is read in; null without it. */
export function takeHistoryInterval(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): HistoryInterval | null {
  const typed = takeOption(args, "--interval");
  if (typed == null) return null;
  const interval = HISTORY_INTERVALS[typed.trim().toLowerCase()];
  // An intraday size says where intraday bars are, as one typed in a symbol's place does.
  if (!interval) ctx.fail(`--interval is daily, weekly or monthly, not "${typed}".`, historyBarSizeHint(historySymbolArg(args)));
  return interval!;
}

/** The window a range reaches back over, ending today: what `--interval` reads it as, ALL over every year a source keeps. */
function rangePriceWindow(range: TimeRange, now = new Date()): PriceWindow {
  const from = range === "ALL" ? calendarMonthsBefore(now, ALL_HISTORY_REACH_MONTHS) : subtractTimeRange(now, range);
  return { from: from.toISOString().slice(0, 10), to: now.toISOString().slice(0, 10) };
}

/**
 * A bar size typed in a symbol's place (`history GC=F 1s`, `30s`, `1m`,
 * `4h`, `tick`), which no listing is: `history GC=F 1s` printed a year of
 * daily bars and a row for a ticker 1S. False for any other word.
 */
export function barSizeTypedAsSymbol(entry: string): boolean {
  return isSubMinuteInterval(entry) || /^\s*\d+\s*(m|mins?|minutes?|h|hrs?|hours?)\s*$/i.test(entry);
}

/**
 * Fails `history` on a bar size typed in a symbol's place, with where finer
 * bars are; `1m`, which also reads as a month, names that range too.
 */
export function failHistoryBarSize(entry: string, args: readonly string[], ctx: Parameters<CliCommandDef["execute"]>[1]): never {
  const symbol = args.find((arg) => arg !== entry && !barSizeTypedAsSymbol(arg) && !rangeTypedAsSymbol(arg));
  const range = rangeTypedAsSymbol(entry);
  const what = range ? `reads as a bar size or a range, not a symbol (a range is --range ${range})` : "is a bar size, not a symbol";
  return ctx.fail(`"${entry}" ${what}.`, historyBarSizeHint(symbol));
}

/** "Asked from 1990-01-01, data starts 1995-01-03 (first available bar)" when the bars start over a week into the window. */
function windowHistoryNotes(window: PriceWindow, rows: readonly { date: string }[]): string[] {
  const first = rows[0]?.date.slice(0, 10);
  if (!first) return [];
  return Date.parse(`${first}T00:00:00Z`) - Date.parse(`${window.from}T00:00:00Z`) > 7 * 86_400_000
    ? [`Asked from ${window.from}, data starts ${first} (first available bar)`] : [];
}

/** "Asked YTD, data starts 2026-03-05 (first available bar)" when no bar reaches the prior year's last close. */
function ytdHistoryNotes(rows: readonly { date: string }[]): string[] {
  const first = rows[0]?.date.slice(0, 10);
  const last = rows.at(-1)?.date.slice(0, 10);
  return first && last && first > `${Number(last.slice(0, 4)) - 1}-12-31` ? [`Asked YTD, data starts ${first} (first available bar)`] : [];
}

/** What `history` was asked for: a range, or a window of dates in its place, and the bar size `--interval` picked. */
export interface HistoryAsk {
  range: HistoryRange;
  window: PriceWindow | null;
  interval: HistoryInterval | null;
}

/** One listing's bars as `history` prints them, with what its heading, warnings and closing line say. */
export interface ListingHistory {
  listing: CliListing;
  identity: ListingIdentity;
  unit: HistoryUnit;
  data: HistoryRow[];
  resolution: PriceHistoryResult["resolution"];
  interval: HistoryRow["interval"];
  decimals: number;
  /** Intraday bars, which print in UTC as times. */
  intraday: boolean;
  volume: HistoryVolume | null;
  freshness: ReportFreshness | undefined;
  notes: string[];
  /** A continuous future that follows the most traded month (GC=F), as its contract terms say: its bars are that month's. */
  mostTraded: boolean;
  futuresTick?: number;
  /** `--currency`: what the prices were converted from and into, and the daily FX series read. */
  fx?: HistoryConversion;
  /** A catalog series (`CAP:bond-yield:jp-10y`) read beside listings: its values are in `close`, and are no price. */
  catalogSeries?: true;
  monthlyPublisher?: string;
  /** The bars a business was demerged out of the listing at (flag `demerger`): a drawdown is measured within the runs between them. */
  demergers?: Array<{ date: string; action: DemergerAction }>;
  unverifiedPriceBasis?: boolean;
}

/**
 * A catalog series' values as a list's history, each date's value its close:
 * dated, in the unit the catalog names (`%` as pct), with its name.
 */
export function catalogListingHistory(series: CatalogSeriesHistory): ListingHistory {
  const interval = series.monthlyPublisher ? "1mo" : "1d";
  const unit = series.unit === "%" ? "pct" : series.unit;
  const decimals = Math.min(6, Math.max(2, ...series.points.map(({ value }) => (String(value).split(".")[1] ?? "").length)));
  return {
    listing: { symbol: series.id, exchange: "", key: series.id, saved: null, request: { symbol: series.id, exchange: "" } },
    identity: { symbol: series.id, exchange: "", name: series.label },
    unit: { kind: "unknown", currency: null, unit },
    data: series.points.map(({ date, value }) => ({
      date, open: null, high: null, low: null, close: value, volume: null, currency: null, unit, interval, flag: null,
    })),
    resolution: interval, interval, decimals, intraday: false, volume: null, freshness: undefined,
    monthlyPublisher: series.monthlyPublisher,
    notes: series.notes, mostTraded: false, catalogSeries: true,
  };
}

/** A history's prices converted into another currency at each bar's daily FX close (`convertListingHistory`). */
interface HistoryConversion {
  /** The codes as the prices are written, a minor unit as such (GBp, ZAc). */
  from: string;
  to: string;
  /** The pairs whose daily closes were read, as `fx` names them (USD/ZAR), with the symbol they are read under (ZAR=X). */
  series: Array<{ pair: string; symbol: string }>;
  /** The first and last FX close read. */
  firstDate: string | null;
  lastDate: string | null;
}

/**
 * `history --currency`'s code: three letters, the currency the prices are
 * converted into; null without the option. A minor unit (GBp, GBX, ZAc, ILA)
 * is that unit, as `fx` reads it, never upper-cased into a currency: GBp is
 * pence, GBP pounds.
 */
export function takeHistoryCurrency(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): string | null {
  const typed = takeOption(args, "--currency");
  if (typed == null) return null;
  const minor = fxSubUnit(typed);
  const code = minor?.code ?? typed.trim().toUpperCase();
  const major = minor?.currency ?? code;
  if (!dailyFxLeg(major) && major !== "USD") ctx.fail(`--currency takes a currency's code, such as USD: "${typed}" is none.`);
  return code;
}

/**
 * `history --currency USD`: each bar's prices converted from the listing's currency at the daily FX
 * close of its date, the close before it on a day with none (a Sunday bar on Tadawul), never a rate of another week.
 */
export async function convertListingHistory(
  history: ListingHistory,
  to: string,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
): Promise<ListingHistory> {
  const { unit } = history;
  const from = unit.kind === "currency" ? unit.currency : null;
  if (!from) {
    ctx.fail(`--currency converts prices in a currency; ${history.listing.key} is in ${unit.unit ?? "no stated unit"}.`);
  }
  if (history.intraday) ctx.fail("--currency converts daily, weekly and monthly bars at each date's daily FX close: give a range of a month or longer.");
  // Each side as its major currency and how many of its unit make one (GBp: GBP, 100).
  const fromUnit = resolveCurrencyUnit(from), toUnit = resolveCurrencyUnit(to);
  if ((fromUnit.currency === toUnit.currency && fromUnit.divisor === toUnit.divisor) || history.data.length === 0) return history;
  const client = market.fxHistory ?? apiClient;
  const since = history.data[0]!.date.slice(0, 10);
  // Pence into pounds is no FX: the same currency's closes cancel.
  const sameCurrency = fromUnit.currency === toUnit.currency;
  const codes = sameCurrency ? [] : [...new Set([fromUnit.currency, toUnit.currency].filter((code) => code !== "USD"))];
  const unread = codes.filter((code) => !dailyFxLeg(code));
  if (unread.length > 0) ctx.fail(`No daily FX closes for ${unread.join(" or ")} to convert ${history.listing.key} into ${to}.`);
  const legs = await Promise.all(codes.map(async (code) => {
    try {
      return [code, await loadDailyFxCloses(code, since, client)] as const;
    } catch (error) {
      return ctx.fail(`The daily ${code} FX closes could not be read to convert ${history.listing.key} into ${to}.`, errorMessage(error) ?? undefined);
    }
  }));
  const closes = new Map(legs);
  const venue = history.identity.exchange || undefined;
  const now = Date.now();
  const usdPer = (code: string, date: string) => code === "USD" || sameCurrency ? { date, rate: 1 } : fxCloseOnOrBefore(closes.get(code)!, date);
  // A minor unit is its fraction of the major currency's rate: a price in pence is a hundredth of one in pounds.
  const units = toUnit.divisor / fromUnit.divisor;
  const used: string[] = [];
  const data = history.data.map((row): HistoryRow => {
    // A week's or month's close is its last session's.
    const day = barCloseSession(row.interval, row.date, venue, now);
    const fromRate = usdPer(fromUnit.currency, day), toRate = usdPer(toUnit.currency, day);
    const fxDate = codes.length === 0 ? null : fromRate && toRate ? [fromRate.date, toRate.date].sort()[0]! : null;
    const rate = fromRate && toRate ? fromRate.rate / toRate.rate * units : null;
    if (fxDate) used.push(fxDate);
    // To a millionth: past it a product of two prices is float noise.
    const convert = (value: number | null) => value == null || rate == null ? null : Math.round(value * rate * 1e6) / 1e6;
    return {
      ...row, open: convert(row.open), high: convert(row.high), low: convert(row.low), close: convert(row.close),
      currency: to, unit: to, fxRate: rate, fxDate, localClose: row.close,
    };
  });
  const series = codes.map((code) => {
    const leg = dailyFxLeg(code)!;
    return { pair: leg.invert ? `USD/${code}` : `${code}/USD`, symbol: leg.instrument.symbol };
  });
  const sorted = [...used].sort();
  const fx: HistoryConversion = { from: from!, to, series, firstDate: sorted[0] ?? null, lastDate: sorted.at(-1) ?? null };
  return {
    ...history, data, fx,
    unit: { kind: "currency", currency: to, unit: currencyUnitLabel(to, { ofMajor: true }) },
    // Printed as prices in the currency are: cents, and four places under one unit.
    decimals: Math.max(...data.map((row) => row.close ?? 0)) >= 1 ? 2 : 4,
    notes: [historyConversionNote(fx, data), ...history.notes],
  };
}

/**
 * The line a converted history says first: "Prices in USD, converted from ZAR
 * at each date's daily close of USD/ZAR (ZAR=X), 2026-10-12 to 2026-11-10;
 * the 2026-11-11 bar at the 2026-11-10 close." A bar no close was found for
 * is said too.
 */
function historyConversionNote(fx: HistoryConversion, rows: readonly HistoryRow[]): string {
  const to = currencyUnitLabel(fx.to, { ofMajor: true }), from = currencyUnitLabel(fx.from, { ofMajor: true });
  // A minor unit of the same currency (GBp into GBP) is its fraction, read at no FX close.
  if (fx.series.length === 0) {
    const [fromUnit, toUnit] = [resolveCurrencyUnit(fx.from), resolveCurrencyUnit(fx.to)];
    const [many, one] = fromUnit.divisor > toUnit.divisor ? [fx.from, fx.to] : [fx.to, fx.from];
    return `Prices in ${to}, converted from ${from} at ${Math.max(fromUnit.divisor, toUnit.divisor) / Math.min(fromUnit.divisor, toUnit.divisor)} ${many} to 1 ${one}.`;
  }
  const pairs = fx.series.map(({ pair, symbol }) => `${pair} (${symbol})`).join(" and ");
  const span = fx.firstDate && fx.lastDate ? `, ${fx.firstDate === fx.lastDate ? fx.firstDate : `${fx.firstDate} to ${fx.lastDate}`}` : "";
  const last = rows.at(-1);
  const lastDay = last?.date.slice(0, 10);
  const latest = last?.interval === "1d" && last.fxDate && lastDay && last.fxDate < lastDay && last.partial
    ? `; the ${lastDay} bar, still forming, at the ${last.fxDate} close` : "";
  const missing = rows.filter((row) => row.fxRate == null).length;
  const blank = missing > 0 ? `; ${missing} ${missing === 1 ? "bar" : "bars"} with no FX close in the week before left blank` : "";
  return `Prices in ${to}, converted from ${from} at each date's daily close of ${pairs}${span}${latest}${blank}.`;
}

/** The command a listing that cannot be served is pointed back at: `history`, `history --range 5Y`. */
function historyCommand({ range, window, interval }: HistoryAsk): string {
  // A window that runs to today retries to the day it is run on, not the one it was first run on.
  const asked = window ? `history --from ${window.from}${isPastPriceWindow(window) ? ` --to ${window.to}` : ""}` : range === "1Y" ? "history" : `history --range ${range}`;
  return interval ? `${asked} --interval ${BAR_INTERVAL_LABELS[interval]}` : asked;
}

/** How long `history` waits for a future's contract terms (its unit, how it rolls) before using the catalog's unit alone. */
const HISTORY_PRICE_UNIT_WAIT_MS = 1_500;

/** The last day a bar's period covers: a weekly bar's Sunday, a monthly bar's month end, else its own day. */
function barPeriodEnd(date: string, interval: string | null | undefined): string {
  const start = Date.parse(`${date}T00:00:00Z`);
  if (interval === "1wk") return new Date(start + 6 * 86_400_000).toISOString().slice(0, 10);
  if (interval !== "1mo") return date;
  const day = new Date(start);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}

/** The interventions from the first bar shown to the end of the last one's period. */
async function interventionWindowNote(
  record: Promise<FxInterventionsPayload | null>,
  pair: FxInterventionPair | null,
  rows: readonly { date: string; interval?: string | null }[],
): Promise<string | null> {
  const first = rows[0]?.date.slice(0, 10), lastRow = rows.at(-1);
  const last = lastRow ? barPeriodEnd(lastRow.date.slice(0, 10), lastRow.interval) : undefined;
  if (!pair || !first || !last) return null;
  const payload = await record;
  return payload ? fxInterventionWindowNote(payload, pair, first, last) : null;
}

/** How long `history` waits for the daily bars that rebuild contradictory monthly bars before printing them with blanks. */
const MONTHLY_REBUILD_WAIT_MS = 8_000;

/** Reads of daily bars in flight at once to rebuild them. */
const MONTHLY_REBUILD_CONCURRENCY = 3;

/**
 * Monthly bars whose prices contradict each other, rebuilt from the daily
 * bars of the months they span (dailyRebuildSpans, withDailyRebuiltBars),
 * each day the one `venue` trades it on. Any other history, and months
 * whose daily bars fail or do not answer in time, come back as they are.
 */
async function withMonthlyBarsRebuilt(
  rows: HistoryRow[], market: MarketContext, symbol: string, exchange: string,
  context: MarketDataRequestContext, priceDivisor: number, venue: string,
): Promise<HistoryRow[]> {
  const flagged = rows.filter((row) => row.interval === "1mo" && row.close != null && row.open == null && row.flag
    && row.flag.split(",").some((code) => /^(high<|low>)/.test(code)));
  if (flagged.length === 0) return rows;
  // Neighbouring months share a read, a few reads at a time; what has come by the deadline is used, and no read starts after it.
  const spans = dailyRebuildSpans(flagged.map((row) => row.date.slice(0, 7)));
  const points: PricePoint[] = [];
  let reading = true;
  await settleWithin(mapWithConcurrency(spans, MONTHLY_REBUILD_CONCURRENCY, async ({ from, to }) => {
    if (!reading) return;
    const start = new Date(`${from}-01T00:00:00Z`);
    const end = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0, 23, 59, 59));
    const result = await fetchHistoryResult(market.dataProvider, symbol, exchange, { kind: "detail", start, end, interval: "1d" }, context)
      .catch(logFailure("cli.commands-market", "Daily bars to rebuild a monthly bar failed", null));
    if (reading && result?.points) points.push(...result.points);
  }), MONTHLY_REBUILD_WAIT_MS);
  reading = false;
  return points.length ? withDailyRebuiltBars(rows, points, priceDivisor, venue) : rows;
}

/**
 * One listing's bars, dated and checked as `history` prints them. Without
 * `lookups` it does not look up the other venues of a bare symbol or whether
 * its company moved, which a long list skips, as `quote` does.
 */
export async function loadListingHistory(
  listing: CliListing,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  ask: HistoryAsk,
  { lookups }: { lookups: boolean },
): Promise<ListingHistory> {
  const { range, window } = ask;
  // YTD reads the year's daily bars and starts at the last one on or before 31 Dec.
  const loadRange: TimeRange = range === "YTD" ? "1Y" : range;
  const venues = lookups ? loadBareVenues(listing, market) : null;
  const { symbol, exchange } = listing.request;
  const context = { cacheMode: ctx.cliOptions.refresh ? "refresh" as const : "default" as const };
  // --interval reads a range as the dates it reaches back over, in the bar size asked: ALL in daily bars is every day kept.
  const read = window ?? (ask.interval ? rangePriceWindow(loadRange) : null);
  const load = () => read ? loadPriceWindowHistory(market.dataProvider, symbol, exchange, read, context, ask.interval ?? undefined)
    : market.dataProvider.getPriceHistoryWithMetadata
      ? market.dataProvider.getPriceHistoryWithMetadata(symbol, exchange, loadRange, context)
      : market.dataProvider.getPriceHistory(symbol, exchange, loadRange, context).then((points): PriceHistoryResult => ({ points, resolution: null }));
  const quoteAnswer = loadListingQuoteAnswer(market.dataProvider, listing);
  // A future's contract terms, asked beside the bars: its prices are in its contract's unit (US cents / bushel), as FUT
  // and G spell it, and a continuous symbol on the most traded month (GC=F) says so, as `quote` does.
  const futures = isFuturesInstrument(symbol, listing.saved?.metadata.assetCategory);
  const futuresTerms = futures ? settleWithin(loadFuturesContractTerms(symbol), HISTORY_PRICE_UNIT_WAIT_MS) : Promise.resolve(null);
  const priceUnit = futures ? futuresTerms.then((terms) => futuresPriceUnit(futuresBoardContract(symbol), terms)) : Promise.resolve(null);
  const futuresBoard = futures ? futuresBoardContract(symbol) : null;
  const quoted = quoteAnswer.then((answer) => answer.quote);
  const withdrawn = lookups && listing.exchange === "HKEX"
    ? quoted.then((quote) => quote ? null : searchRecordedListingEnd(listing, market.dataProvider)) : null;
  // USDJPY=X's bars name Japan's interventions they span.
  const interventionPair = fxInterventionPair(symbol, exchange);
  const interventions = loadInterventionsFor(interventionPair, market);
  const fate = lookups ? listingFateLoader(listing, market, quoted, { successor: true }) : null;
  const request = { command: historyCommand(ask), noun: "history", ...(fate ? { fate } : {}) };
  const [answered, quote] = await Promise.all([
    loadForListing(listing, market, ctx, async () => {
      const result = await load().catch(async (error: unknown): Promise<PriceHistoryResult> => {
        if (await withdrawn && isNoProviderError(error)) return { points: [], resolution: null };
        throw error;
      });
      return result.points.length === 0 && await withdrawn ? { ...result, withdrawn: true } : result;
    }, (loaded) => loaded.points.length === 0 && !("withdrawn" in loaded), request)
      .catch((error) => failHistory(error, listing.key, ctx, window ? undefined : loadRange)),
    quoted,
  ]);
  // A bare symbol several companies list is never served from the one the data service picked, in a range or a window:
  // it asks for an exchange as `quote` does, and in a list that is the symbol's row alone.
  await failUnchosenListing(listing, market, ctx, request, (await quoteAnswer).error);
  const loaded = quote || window ? answered : await stoppedUsListingHistory(listing, market, loadRange, context, answered);
  // With no quote and no bar in over a month, when the listing last traded is said first.
  const lastTraded = quote || window ? null : noQuoteLastTraded(loaded);
  // The size the bars were served in, else the one asked for, never their spacing alone: B95 on SGX trades a few
  // times a month, and its daily bars a week or two apart are still daily (requestedBarSize).
  const asked = ask.interval ?? (window ? priceWindowInterval(window) : RANGE_HISTORY_RESOLUTION[loadRange]);
  const resolution = loaded.resolution ?? (dailyOrLongerBarSize(asked).barSize
    ? requestedBarSize(loaded.points.map((point) => new Date(point.date).getTime()), asked as "1d" | "1wk" | "1mo") : null);
  // While the session trades the day's bar is the quote's, whatever range the history was cut for (withSessionBar).
  // A window that ended before today has no session in progress.
  const barOptions = { now: Date.now(), venue: quote?.listingExchangeName || exchange || undefined, ...dailyOrLongerBarSize(resolution) };
  const points = window && isPastPriceWindow(window)
    ? resolution === "1d" ? reconcileUsDailyClose(loaded.points, quote, barOptions) : loaded.points
    : withSessionBar(loaded.points, quote, barOptions);
  const fromQuote = points !== loaded.points;
  const endedListing = await withdrawn;
  const identity = listingIdentity(listing, quote);
  if (!identity.name && endedListing) identity.name = endedListing.name;
  // Without a quote currency, the listing metadata research reads (as `ticker` does) may still state it.
  const listed = quote?.currency ? quote : await market.dataProvider.getQuoteMetadata?.(symbol, exchange).catch(logFailure("cli.commands-market", "Read quote metadata for history failed", null));
  // With neither, the currency the listing was saved with from search (TMPV on NSE trades in INR) still names the unit.
  const savedCurrency = listing.saved?.metadata.currency?.trim();
  const contractUnit = futures ? await priceUnit : isFuturesInstrument(symbol, listed?.instrumentType ?? quote?.instrumentType)
    ? await settleWithin(loadFuturesPriceUnit(symbol), HISTORY_PRICE_UNIT_WAIT_MS) : null;
  const unit = historyUnit(listing.key, listed?.currency || quote?.currency || !savedCurrency ? listed ?? quote
    : { ...listed ?? quote ?? {}, currency: savedCurrency }, contractUnit);
  const mostTraded = /=F$/i.test(listing.symbol) && (await futuresTerms)?.roll?.mostTraded === true;
  const traded = {
    listing: listing.key, exchange: quote?.listingExchangeName || exchange || undefined, instrumentType: quote?.instrumentType,
  };
  // A coin's volume is traded value in its quote currency: said in every row and on the status line.
  const volume = historyVolume(unit, traded);
  // Spot FX has no exchange to count its trades: a source's 0 is no volume, printed as missing.
  const pair = quote?.instrumentType === "CURRENCY" || isCurrencyPairListing(symbol, exchange);
  // A London line's bars were priced in pence: cleaned there, and printed to the pence decimals `quote` shows.
  const priceDivisor = quotedPriceDivisor(quote);
  // An index's uncounted 0 (^HSI's hourly bars) is blank, as `quote` and HP leave it.
  const instrumentType = quote?.instrumentType ?? listed?.instrumentType;
  const counted = pair ? points.map(({ volume: _volume, ...point }) => point)
    : isIndexLevel(instrumentType) ? points.map(({ volume: barVolume, ...point }) => {
      const reported = indexBarVolume(barVolume, instrumentType);
      return reported == null ? point : { ...point, volume: reported };
    }) : points;
  const barRows = historyRows(counted, resolution, unit.currency, unit.unit, volume, priceDivisor);
  // A monthly bar whose prices contradict each other keeps its close; its open, high and low come from the daily bars.
  const rows = await withMonthlyBarsRebuilt(barRows, market, symbol, exchange, context, priceDivisor,
    quote?.listingExchangeName || exchange || "");
  // Bars stop arriving on the listing's own trading days, not New York's.
  const venue = quote?.listingExchangeName || exchange || undefined;
  const served = range === "YTD" && !window ? rows.slice(Math.max(0, yearToDateStartIndex(rows.map((row) => row.date), rows[0]?.interval, venue))) : rows;
  // October's monthly bar on 16 Oct runs through the 15th: marked partial, and the status line says how far.
  const forming = formingPeriodBar(served, venue);
  // A complete one is dated by the day its last session closed, the day its close is from.
  const closedDay = forming ? null : closedPeriodBarDay(served, venue);
  // A close that falls a fifth or more below the one before can be a business demerged out of the listing (TMPV's
  // commercial vehicles on 2025-10-14): its corporate actions say, and that bar is flagged rather than read as a crash.
  // One read of the listing's corporate actions serves both, asked only for a share or a fund.
  const actions = shareActionsReader(market, listing, instrumentType);
  // NFLX's bars across its 10-for-1 split are in post-split shares, as META's FB-era bars say they were FB's, and the
  // bar it took effect in is flagged. A long list skips the read, as it skips the other lookups.
  const splits = lookups ? await actions.splits() : [];
  const demergers = lookups ? await actions.demergers() : [];
  const bars = forming?.rows ?? served;
  // CTVA's daily bars before 2026-10-01 are adjusted for the VYLR spin-off (6665:1000): said, and its bar flagged.
  const adjusted = bars.some((row) => row.date.length > 10) ? { rows: bars, adjustments: [], traded: [] }
    : withPriceAdjustmentFlags(bars, splits, demergers);
  // A spin-off the bars are adjusted for, or whose closes do not tell, is no fall in them, and no demerger break. One
  // whose bars fell by its factor is its demerger, however small the fall (1101:1000, from 100 to 90.83).
  const explained = new Set(adjusted.adjustments.flatMap(({ adjustment }) => (adjustment.demerger ? [adjustment.demerger.exDate] : [])));
  const demerged = await listingDemergerFlags(adjusted.rows, actions, explained, adjusted.traded);
  const flaggedSplits = withSplitFlags(demerged.rows, splits, demergers);
  const data = flaggedSplits.rows;
  const interval = data[0]?.interval ?? null;
  const basisBreak = priceBasisBreaks(data, splits, { interval, venue })[0];
  const splitNote = historySplitNote(listing.symbol, flaggedSplits.splits, !basisBreak);
  // Intraday bars print in UTC, as the charts and time and sales label them, not the host zone.
  const intraday = data.some((row) => row.date.length > 10);
  // A bar history: dated by its last bar, stale once bars of its size stop arriving.
  // The day's own bar, while its session trades, is not a close: dated by the quote it was read from.
  const dayToDate = fromQuote && interval === "1d" && data.at(-1)?.partial === true;
  // Signed out or free, the bars of a session in progress run as late as the delayed quote they end on, and say how late.
  const sessionTrading = quote?.marketState === "REGULAR" || quote?.marketState === "PRE" || quote?.marketState === "POST";
  // A coin priced by an exchange's own trade is still a reader without real-time access, whose bars stay held back.
  const barsHeldBack = quote?.dataSource === "delayed" || (quote?.priceVenue != null && intraday && await cloudRealtimeAccess() === false);
  const delayedTail = barsHeldBack && !quote?.delisting && (dayToDate || (intraday && sessionTrading));
  const usIndexCalendar = intraday ? usIndexBarCalendar(quote) : null;
  // The source that served the bars, a broker or another source when Gloom Cloud could not.
  const source = loaded.sourceName ? { source: loaded.sourceName } : {};
  // A coin's volume unit, or what an index's volume counts (a day's total, an intraday count).
  const volumeNote = historyVolumeNote(volume, interval, historyVolumeBasis(data));
  // A window that closed before today is the history asked for: no later bar makes it stale. The line names the days
  // its bars run over, as the heading does (a window from a Saturday starts at Monday's bar).
  const [shownFrom, shownTo] = [data[0]?.date.slice(0, 10), data.at(-1)?.date.slice(0, 10)];
  const shownDays = !window ? "" : shownFrom && shownTo ? shownFrom === shownTo ? shownFrom : `${shownFrom} to ${shownTo}` : priceWindowText(window);
  const freshness = withSavedCopy(window && isPastPriceWindow(window) ? rowsFreshness(data, {
    ...source,
    status: "not-a-feed", basis: `${interval ? BAR_INTERVAL_LABELS[interval] : "price"} bars, ${shownDays}`, observedKey: "date", oldest: null,
    ...(volumeNote ? { note: volumeNote } : {}),
  }) : rowsFreshness(data, {
    ...source,
    // The size the heading names (served, else asked for), not the spacing a thin listing's few trades leave.
    ...barHistoryFreshness(intraday ? null : interval ?? barResolutionFromDates(data.map((row) => row.date))),
    observedKey: "date",
    oldest: null,
    cadenceExchange: venue || identity.exchange,
    // An intraday bar is dated by its open, so the line names its span: `last bar 15:00–16:00 UTC`.
    ...(intraday && interval && interval in CHART_RESOLUTION_STEP_MS ? { barMinutes: CHART_RESOLUTION_STEP_MS[interval] / 60_000 } : {}),
    // An S&P, Dow Jones or Nasdaq index has no session past its venue's close: its bars are that regular session's.
    ...(usIndexCalendar ? { barSession: "regular" as const, barSessionVenue: usIndexCalendar }
      : loaded.extendedHours ? { barSession: "extended" as const } : loaded.session?.kind === "regular" ? { barSession: "regular" as const }
      : isUsEquityExchange(venue || identity.exchange) ? { barSession: "unreported" as const } : {}),
    ...(forming ? { periodToDate: forming.periodToDate } : closedDay ? { asOf: closedDay } : {}),
    ...(dayToDate ? { basis: "daily bars", ...(quote && Number.isFinite(quote.lastUpdated) ? { asOf: new Date(quote.lastUpdated).toISOString() } : {}) } : {}),
    ...(delayedTail ? { status: "delayed" as const, delayMinutes: CLOUD_QUOTE_DELAY_MINUTES } : {}),
    ...(volumeNote || dayToDate ? { note: [volumeNote, dayToDate ? `the newest bar is ${DAY_SO_FAR_TEXT}` : null].filter(Boolean).join("; ") } : {}),
  // The rows are drawn from the bars served, which say whether they are the saved copy.
  }), loaded);
  const gaps = historyGapNote(data, traded);
  const coverage = window ? historyCoverageNotice(loaded.coverageStart, Date.parse(`${window.from}T00:00:00Z`), loaded.coverageNote)
    : range === "YTD" ? null : historyCoverageWarning(range, loaded);
  // A window before the listing's bars begin says where they do.
  const firstDay = data.length === 0 && window ? await historyFirstBarDay(market.dataProvider, symbol, exchange, context) : null;
  // One decimal count for the table and its notes; an HKEX line's half cents keep their third decimal, as its quote does.
  const decimals = historyPriceDecimals(data, listing.saved?.metadata.assetCategory, priceDivisor, quoteFormatOptions(quote).listingTickTable);
  const issue = dailyHistoryIssue(loaded.points, quote, {
    symbol, exchange, resolution, window, now: barOptions.now, sourceKey: loaded.sourceKey,
  });
  const notes = [
    ...issue ? [issue.message] : [],
    ...lastTraded ? [`${noQuoteLastTradeNote(listing.symbol, lastTraded)}.`] : [],
    // A window the source has no bar in (a typo, a weekend, a listing that had not started) is said, not an empty table alone.
    ...endedListing ? [`${listing.key}: ${endedListing.notice}.${data.length === 0 ? " No stored bars for the requested period." : ""}`] : [],
    ...data.length === 0 && !endedListing ? [emptyHistoryNote(listing.key, ask, firstDay)] : [],
    // A read of the oldest dates failed: the bars stop short of the window, and say where.
    ...loaded.truncatedBefore ? [`Bars before ${loaded.truncatedBefore} could not be read; the history shown starts there. Try again for the rest.`] : [],
    // FB's bars are the fund listed there now; META's from 2021 are from when it was FB.
    ...fate ? listingFateNotes(await fate(), { served: data.length > 0, firstDate: data[0]?.date }) : [],
    ...lookups ? await listingChoiceNotes(listing, market, quote, venues) : [],
    // MOVE's bars are Corvex's, GOLD's Gold.com's: the index or future the code is typed for is named, as `quote` names it.
    ...ownedCodeNotes(listing, quote, "history"),
    // ALL says where the source's bars start (BTC-USD's in 2014-09), unless the coverage line does.
    ...window ? [...windowHistoryNotes(window, data), coverage ?? []]
      : range === "YTD" ? ytdHistoryNotes(data) : [...historyNotes(range, interval, data[0]?.date, Date.now(), coverage != null), coverage ?? []],
    // The status line says how far a bar still forming runs; the note is for the bars it does not name.
    gaps ?? [], historyJumpNote(data) ?? [], historyRescaleNote(data) ?? [], historyFlagNote(data, { dailyRebuild: interval === "1mo" }) ?? [], historyOpenNote(data) ?? [], historyWickNote(data) ?? [],
    historyCopiedCloseNote(data) ?? [],
    historyMissingVolumeNote(data) ?? [],
    historyVenueVolumeNote(data) ?? [],
    // NG=F's rows are November's to the 23rd and December's from the 26th: each roll named, and thin bars said.
    historyRollNote(listing.symbol, data, { mostTraded, interval, continuous: isContinuousFuture(listing.symbol) }) ?? [], historyThinNote(data) ?? [],
    historyDemergerNote(data, demerged.breaks, historyPrice(decimals)) ?? [],
    splitNote ?? [],
    ...basisBreak ? [priceBasisDrawdownNotice(listing.symbol, basisBreak)] : [],
    historyAdjustmentNote(listing.symbol, adjusted.adjustments) ?? [],
    historyBarStatusNote(forming ? served : data, { tradingDay: venueTradingDay(venue, Date.now()) }) ?? [],
    (intraday ? historySettleNote(listing.symbol, quote, venue, historyPrice(decimals)) : null) ?? [],
    await interventionWindowNote(interventions, interventionPair, data) ?? [],
  ].flat();
  return {
    listing, identity, unit, data, resolution, interval, intraday, volume, freshness, notes, mostTraded,
    futuresTick: (await futuresTerms)?.spec?.tick ?? futuresBoard?.tick ?? (futuresBoard ? treasuryFuturesTick(futuresBoard.code) : undefined),
    decimals,
    ...demerged.breaks.length > 0 ? { demergers: demerged.breaks } : {},
    ...basisBreak ? { unverifiedPriceBasis: true } : {},
  };
}

/** How long a history waits for the corporate actions it reads beside a price break; the bars are served without them after. */
const DEMERGER_READ_WAIT_MS = 3_000;

/**
 * A listing's corporate actions, read at most once and only for a share or a fund: a future, a pair or an index has
 * no business to split or demerge. `splits` reads them for the bars' splits; `demergers` only once a close has fallen
 * a fifth or more (hasPriceBreak). Fails soft, and waits no longer than DEMERGER_READ_WAIT_MS.
 */
function shareActionsReader(market: MarketContext, listing: CliListing, instrumentType: string | undefined) {
  const kind = classifyInstrumentType(instrumentType ?? "");
  const share = (kind === "equity" || kind === "fund" || !instrumentType)
    && !isFuturesInstrument(listing.symbol, instrumentType ?? null) && !isCurrencyPairListing(listing.symbol, listing.request.exchange)
    && typeof market.dataProvider.getCorporateActions === "function";
  let read: Promise<CorporateActionsData | null> | null = null;
  const actions = () => read ??= settleWithin(Promise.resolve().then(() => market.dataProvider.getCorporateActions!(listing.request.symbol, listing.request.exchange))
    .catch(logFailure("cli.commands-market", "Read corporate actions for a history failed", null)), DEMERGER_READ_WAIT_MS)
    .then((value) => value ?? null);
  return {
    share,
    splits: async (): Promise<SplitAction[]> => share ? (await actions())?.splits ?? [] : [],
    demergers: async (): Promise<DemergerAction[]> => share ? (await actions())?.demergers ?? [] : [],
  };
}

/**
 * A share's bars with the bar each demerger falls in flagged (withDemergerFlags): one whose bars fell by its own
 * price-adjustment factor (`traded`), and any other read only when a close falls a fifth or more below the one before.
 */
async function listingDemergerFlags(
  rows: HistoryRow[],
  actions: ReturnType<typeof shareActionsReader>,
  explained: ReadonlySet<string> = new Set(),
  traded: readonly DemergerAction[] = [],
): Promise<{ rows: HistoryRow[]; breaks: Array<{ date: string; action: DemergerAction }> }> {
  if (!actions.share) return { rows, breaks: [] };
  const witnessed = new Set(traded.map((action) => action.exDate));
  const broken = hasPriceBreak(rows)
    ? (await actions.demergers()).filter((action) => !explained.has(action.exDate) && !witnessed.has(action.exDate)) : [];
  if (traded.length === 0 && broken.length === 0) return { rows, breaks: [] };
  return withDemergerFlags(rows, [...traded, ...broken]);
}

/**
 * "Splits in range: NFLX 10-for-1 on 2025-11-17 (flag split); bars before it are split-adjusted.": the splits a bar is
 * flagged for (withSplitFlags), which the bars run across in post-split shares, whatever bar size holds them. Null
 * with none.
 */
function historySplitNote(symbol: string, flagged: ReadonlyArray<{ split: SplitAction; barBefore: boolean }>, clearBasis: boolean): string | null {
  if (flagged.length === 0) return null;
  const named = flagged.map(({ split }) => `${splitShareTerms(split)!.split(",")[0]} on ${split.date.slice(0, 10)}`);
  // A window that opens on the split's bar has no bar before it to adjust.
  const adjusted = clearBasis && flagged.some(({ barBefore }) => barBefore) ? `; bars before ${named.length === 1 ? "it" : "each"} are split-adjusted` : "";
  return `Splits in range: ${symbol} ${named.join(" and ")} (flag ${SPLIT_FLAG})${adjusted}.`;
}

/**
 * A bare symbol with no quote whose US listing stopped trading is that
 * listing's history: a source can answer the bare symbol with a listing
 * abroad that took it (STPP's bars from 2026 are a UCITS fund's, the iPath
 * steepener's ended in 2020). The bars as answered otherwise.
 */
async function stoppedUsListingHistory(
  listing: CliListing,
  market: MarketContext,
  range: TimeRange,
  context: { cacheMode: "refresh" | "default" },
  answered: PriceHistoryResult,
): Promise<PriceHistoryResult> {
  if (listing.request.exchange || answered.delisting || !market.dataProvider.getPriceHistoryWithMetadata) return answered;
  const venue = await usVenueOf(listing.request.symbol, market.dataProvider);
  // Asked afresh: a copy saved for the bare symbol (the listing abroad's bars) can otherwise answer for the venue.
  const own = await market.dataProvider.getPriceHistoryWithMetadata(listing.request.symbol, venue, range, { ...context, cacheMode: "refresh" })
    .catch(logFailure("cli.commands-market", "Read a stopped US listing's history failed", null));
  const ended = own ? noQuoteLastTraded(own) : null;
  const newest = answered.points.at(-1)?.date;
  return own && ended && own.points.length > 0 && (!newest || new Date(newest).toISOString().slice(0, 10) > ended.date) ? own : answered;
}

/**
 * A continuous future's history is the front month's, not the contract its
 * quote names now: NG=F's rows from before the roll are November's under a
 * quote of "Natural Gas Dec 2026". The heading says "Natural Gas front month"
 * once the bars name their contracts, and "Gold most traded month" for a
 * symbol that follows the most traded month (GC=F).
 */
export function frontMonthIdentity(identity: ListingIdentity, symbol: string, rows: readonly HistoryRow[], mostTraded: boolean): ListingIdentity {
  if (!/=F$/i.test(symbol) || !rows.some((row) => row.contract)) return identity;
  const board = futuresBoardContract(symbol);
  const name = board?.name ?? identity.name?.replace(/\s+[A-Z][a-z]{2}\s+\d{4}$/, "");
  return name ? { ...identity, name: `${name} ${mostTraded ? "most traded month" : "front month"}` } : identity;
}

/**
 * What a listing with no bar for what was asked says, in a warning and in a
 * list's status column; a window before its first bar (`firstDay`) says
 * where its bars start: "No bars for KO from 1950 to 1951; KO's daily bars
 * start 1962-01-02."
 */
export function emptyHistoryNote(symbol: string, { range, window }: HistoryAsk, firstDay: string | null = null): string {
  if (!window) return `No bars for ${symbol} in ${range}.`;
  const starts = firstDay && firstDay > window.to ? `; ${symbol}'s daily bars start ${firstDay}` : "";
  return `No bars for ${symbol} from ${priceWindowText(window)}${starts}.`;
}

/**
 * A future's settlement beside its intraday bars, which carry trades only: the
 * exchange sets it from the trades around its settlement minute, and no bar
 * printed it. `Settle 3783.30 for 2026-12-04, set 18:30 UTC: the exchange's settlement, not a traded bar.` Null for
 * anything else, and for a quote that is no settlement.
 */
function historySettleNote(symbol: string, quote: Quote | null | undefined, venue: string | undefined, price: (value: unknown) => string): string | null {
  if (quote?.futuresPriceKind !== "settlement" || !(quote.price > 0)) return null;
  const session = quote.changeSessionDate ?? null;
  const settledAt = futuresSettlementTime(symbol, venue, session);
  const set = settledAt != null ? `, set ${new Date(settledAt).toISOString().slice(11, 16)} UTC` : "";
  return `Settle ${price(quote.price)}${session ? ` for ${session}` : ""}${set}: the exchange's settlement, not a traded bar.`;
}

/** A bar's prices to the decimals its history prints them to. */
export function historyPrice(decimals: number) {
  return (value: unknown) => typeof value === "number" ? value.toFixed(decimals) : "";
}

/**
 * The calendar whose session an S&P, Dow Jones or Nasdaq index's bars keep
 * (SNP and DJI follow NYSE, Nasdaq's index feed Nasdaq), each day ending at
 * that venue's close. Null for anything else, Cboe's indices included, whose
 * hours run past the bell (^VIX closes 15 minutes after it).
 */
function usIndexBarCalendar(quote: Quote | null | undefined): string | null {
  if (!quote || !isIndexLevel(quote.instrumentType)) return null;
  const venue = calendarVenue(quote);
  return venue === "NYSE" || venue === "NASDAQ" ? venue : null;
}
