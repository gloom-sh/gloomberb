import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import type { TimeRange } from "../../../time-series/range";
import { barCloseSession } from "../../../market-data/market/bar-period";
import { withMarketData } from "../../context";
import { takeOption, takeFlag, takeFlagOption, requireOneArg } from "../command-utils";
import { CLI_EXIT_CODES } from "../../exit-codes";
import { formatCountCell } from "../../helpers";
import { cliStyles } from "../../../utils/cli-output";
import { isContinuousFuture } from "../../../market-data/futures-roll-returns";
import { controlledSpotRateNote, fxSymbolSpotRate } from "../../../market-data/depositary-pair";
import type { CliResultColumn } from "../../result";
import { demergerRuns } from "../../history-demergers";
import { measuredUntil, maxRunUp, maxDrawdownText, maxRunUpText } from "../../../utils/max-drawdown";
import { type PriceWindow, readPriceWindow, isPastPriceWindow, priceWindowText } from "../../../utils/price-window";
import { historyReportsVolume, historyTextVolumes, historyContractDrawdown, BAR_INTERVAL_LABELS, historyUnbrokenFrom, historyFacts, historyExportUnit, historyRolls, type HistoryRow } from "../../history-rows";
import { backAdjustedDrawdown, type BackAdjustMethod, contractCloses, backAdjustHistory, stitchedRollsNote } from "../../history-back-adjust";
import { historyExportColumns, historyExportStatus, oneLineFailure, type HistoryListRow, historyFailureRow, symbolListNotes } from "../../history-export";
import { catalogSeriesId, loadCatalogSeriesHistory } from "../../history-catalog-series";
import { isCliFailure } from "../../errors";
import { createConcurrencyLimiter, mapWithConcurrency } from "../../../utils/concurrency";
import { MISSING_VOLUME_TEXT, CLOSE_COPIED_FLAG } from "../../../utils/price-history-integrity";
import { tickDecimals, futuresBoardContract } from "../../../market-data/futures-board";
import { formatReaderTime } from "../../../utils/utc-time";
import { rowsFreshness } from "../../freshness";
import { barHistoryFreshness } from "../../../plugins/builtin/shared/report-freshness";
import { requireCliListing, isNoProviderError, listingHeading, MAX_CHOICE_LOOKUPS, resolveCliListing, joinCompanyNameWords, resolveNamedListing } from "../../listing-arg";
import { currencyNameStop, currencyNameMiss } from "../../currency-name-hint";
import { isYieldIndexSymbol } from "../../../tickers/index-roots";
import { notATickerSymbol } from "../../../sources/provider-errors";
import type { TypedForm } from "../../symbol-list";
import { notASymbolError, type NotASymbolError } from "../../symbol-cells";
import type { MarketContext } from "../../types";
import { errorMessage } from "../../quote-answer";
import { HISTORY_USAGE, type HistoryAsk, type ListingHistory, barSizeTypedAsSymbol, catalogListingHistory, convertListingHistory, emptyHistoryNote, failHistoryBarSize, frontMonthIdentity, historyPrice, loadListingHistory, parseRange, rangeTypedAsSymbol, takeHistoryCurrency, takeHistoryInterval } from "./history-load";
import { LIST_INPUT_EXPORT_COLUMNS, type ListRow, currencyCell, dateWindowOption, listRows, listingMetadata, readListedSymbols, refusedList, uniqueEntries, unlistedLineStatus } from "./shared";

/** The columns a history table prints: Time in UTC for intraday bars, prices to `price`'s decimals. */
function historyTextColumns(intraday: boolean, price: (value: unknown, row: Record<string, unknown>) => string): CliResultColumn[] {
  return [
    intraday
      ? { key: "date", header: "Time", format: (value) => typeof value === "string" ? formatReaderTime(value) : "" }
      : { key: "date", header: "Date" },
    { key: "open", header: "Open", align: "right", format: price },
    { key: "high", header: "High", align: "right", format: price },
    { key: "low", header: "Low", align: "right", format: price },
    { key: "close", header: "Close", align: "right", format: price },
    { key: "volume", header: "Volume", align: "right", format: formatCountCell },
  ];
}

/**
 * The volume a table prints: a bar with one venue's count in place of the
 * market's shows it beside the venue, never as its volume, and a bar without
 * volume in a history that reports it prints as missing, never as 0 or blank.
 */
function historyVolumeCell(missingVolume: (row: Record<string, unknown>) => string, shown?: (row: Record<string, unknown>) => number | undefined) {
  // The newest bars' exact counts print at the step of the rest of the column (historyTextVolumes).
  return (value: unknown, row: Record<string, unknown>) => formatCountCell(shown?.(row) ?? value)
    || (typeof row.venueVolume === "number"
      ? cliStyles.muted(`${formatCountCell(row.venueVolume)} ${typeof row.volumeVenue === "string" ? row.volumeVenue : ""}`.trim())
      : missingVolume(row));
}

/** Text marks a bar still forming, rebuilt from hourly bars or closing before its settlement beside its flag; exports keep them as columns. */
const HISTORY_FLAG_TEXT_COLUMN: CliResultColumn = {
  key: "flag",
  header: "Flag",
  format: (value, row) => [
    typeof value === "string" ? cliStyles.warning(value) : "",
    row.partial ? cliStyles.muted("partial") : "",
    row.filled ? cliStyles.muted("filled") : "",
    row.unsettled ? cliStyles.muted("unsettled") : "",
    row.sessionClose ? cliStyles.muted("close") : "",
    row.beforeClose ? cliStyles.muted("before close") : "",
    row.roll && typeof row.contract === "string" ? cliStyles.muted(`roll to ${row.contract}`) : "",
    row.thin ? cliStyles.muted("thin") : "",
    row.settleOnly ? cliStyles.muted("settle only") : "",
    typeof row.status === "string" ? cliStyles.warning(row.status) : "",
  ].filter(Boolean).join(" "),
};

/** The dates `--from` and `--to` (or `--start` and `--end`) name, each given once. */
function historyWindowOption(args: string[], rangeOption: string | undefined, ctx: Parameters<CliCommandDef["execute"]>[1]): PriceWindow | null {
  const typed = dateWindowOption(args, HISTORY_USAGE, ctx);
  if (typed && rangeOption != null) ctx.fail(`${typed.fromFlag} replaces --range; give one of them.`, `Usage: gloom ${HISTORY_USAGE}`);
  return typed?.window ?? null;
}

/** How many symbols of a list load at once: enough that a few hundred take a minute or two, not one call after another. */
export const HISTORY_LIST_CONCURRENCY = 8;

export async function runHistory(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const rangeOption = takeOption(args, "--range");
  // --from 2007 --to 2009: those years' bars, daily up to five years, in place of a range ending now.
  const window = historyWindowOption(args, rangeOption, ctx);
  const range = parseRange(rangeOption, ctx);
  // --interval daily: the bar size every range and window is read in, ALL in daily bars included.
  const interval = takeHistoryInterval(args, ctx);
  const requestedExchange = takeOption(args, "--exchange");
  // `--currency USD`: every bar's prices at its date's daily FX close.
  const currencyAsked = takeHistoryCurrency(args, ctx);
  // One row a date and a close column a symbol, as a spreadsheet lays several series side by side.
  const wide = takeFlag(args, "--wide");
  // A continuous future stitched across its rolls, by difference unless `ratio` follows.
  const backAdjust = takeBackAdjust(args, ctx);
  // Stitching reads daily bars: five years, which come weekly as a range, are read as the window from five years back, which comes daily.
  const ask: HistoryAsk = { range, window: window ?? (backAdjust && range === "5Y" && !interval ? yearsBackWindow(5) : null), interval };
  // A list from a file or standard input (`-`), or several symbols typed (AAPL MSFT, AAPL,MSFT), is one long table.
  // One argument with spaces stays one, as before: it may be a company's name.
  const fileOpt = takeFlagOption(args, "--file");
  const file = fileOpt.given ? fileOpt.value ?? "" : undefined;
  // `history swiss franc` is the franc's pair, not SWISS (a Copenhagen listing) and FRANC.
  const currency = file != null || requestedExchange ? null : currencyNameStop(args, "history");
  if (currency) ctx.fail(currency.message, currency.details);
  // `history GC=F 1s` asks for bars of a second, which no listing named 1S has: it says where the finest bars are.
  // Whole arguments only: a quoted name ("3M Company") is one argument, and a name, never a bar size.
  const words = args.filter((arg, index) => !arg.startsWith("-") && !(index > 0 && args[index - 1]!.startsWith("--") && !args[index - 1]!.includes("=")));
  const barSize = file == null ? words.find((arg) => !/\s/.test(arg.trim()) && barSizeTypedAsSymbol(arg)) : undefined;
  if (barSize) failHistoryBarSize(barSize, words, ctx);
  // A catalog series (CAP:bond-yield:jp-10y) is read as a list's is, alone too.
  if (wide || file != null || args.includes("-") || uniqueEntries(args).length > 1 || args.some((arg) => /[,;]/.test(arg))
    || args.some((arg) => catalogSeriesId(arg) != null)) {
    // `history CC=F 1mo` asks for a month of cocoa, not for cocoa and 1MO: it says which option reads it.
    const typedRange = rangeOption == null && !window ? args.find((arg) => rangeTypedAsSymbol(arg)) : undefined;
    if (typedRange) {
      // The command as typed with the range moved to --range: its other options (--wide, --exchange) and the output
      // flags read before the command (--csv, --limit) stay.
      const range = rangeTypedAsSymbol(typedRange)!;
      const at = rawArgs.indexOf(typedRange);
      const { format, limit, tail } = ctx.cliOptions;
      const words = [...rawArgs.filter((_arg, index) => index !== at), "--range", range,
        ...format === "text" ? [] : [`--${format}`], ...limit == null ? [] : ["--limit", String(limit)], ...tail == null ? [] : ["--tail", String(tail)]];
      const shell = (arg: string) => /[\s"'$`\\!&|;<>()*?#~]/.test(arg) ? `"${arg.replace(/(["\\$`])/g, "\\$1")}"` : arg;
      ctx.fail(`"${typedRange}" reads as a range, not a symbol: give it as --range ${range}.`, `gloom history ${words.map(shell).join(" ")}`);
    }
    if (backAdjust) ctx.fail("--back-adjust stitches one continuous future, such as ES=F.", `Usage: gloom ${HISTORY_USAGE}`);
    return runHistoryList(args, file, requestedExchange, ask, ctx, { wide, currency: currencyAsked });
  }
  if (backAdjust && currencyAsked) ctx.fail("--back-adjust stitches a future's prices in its contract's unit; --currency converts a listing's.");
  const raw = requireOneArg(args, HISTORY_USAGE, "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, requestedExchange, market, ctx, { command: "history" });
    const loaded = await loadListingHistory(listing, market, ctx, ask, { lookups: true }).catch((error: unknown) => {
      // A word no source serves that names a currency (`history yen`) says which pair to ask for.
      const currency = !requestedExchange && isNoProviderError(error) ? currencyNameMiss(raw, "history") : null;
      if (currency) ctx.fail(currency.message, currency.details);
      throw error;
    });
    const history = currencyAsked ? await convertListingHistory(loaded, currencyAsked, market, ctx) : loaded;
    const { identity, unit, interval, intraday, volume, freshness } = history;
    // Raw stays the default; --back-adjust stitches the contracts at the rolls the warning names, and lists them.
    const stitched = backAdjust ? await backAdjustListingHistory(history, backAdjust, market, ctx) : null;
    const data = stitched?.rows ?? history.data;
    const fxSpotControl = fxSymbolSpotRate(history.listing.symbol, history.listing.exchange);
    const fxSpotNote = fxSpotControl ? controlledSpotRateNote([fxSpotControl.currency]) : null;
    const notes = [
      ...(stitched ? [stitched.note] : []),
      ...history.notes,
      ...(fxSpotNote ? [fxSpotNote] : []),
    ];
    const price = historyPrice(stitched && history.futuresTick ? Math.max(history.decimals, tickDecimals(history.futuresTick)) : history.decimals);
    // A bar without volume in a history that reports it prints as missing.
    const missingVolume = historyReportsVolume(data) ? MISSING_VOLUME_TEXT : "";
    const textVolumes = historyTextVolumes(data, intraday);
    const textColumns = historyTextColumns(intraday, price).map((column) => column.key !== "volume" ? column
      : { ...column, format: historyVolumeCell(() => missingVolume, (row) => textVolumes.get(String(row.date))) });
    // The largest fall from a close to a later one in the bars shown, said under the heading: within one contract
    // of a continuous future, never from one month's close to another's across a roll.
    // A yield (^TNX) falls and rises by its level, in bp, and its largest rise is said too.
    const yieldUnits = isYieldIndexSymbol(history.listing.symbol);
    // A week's or month's close is dated by its last session (March 2026 is Tue 31 Mar), not the 1st its bar is dated by.
    // A pair's close its source copied from the open, with nothing to rebuild it from, is no day's close (flag close copied).
    const closes = (interval === "1wk" || interval === "1mo"
      ? data.map((row) => ({ ...row, date: barCloseSession(interval, row.date, identity.exchange || undefined, Date.now()) }))
      : data).filter((row) => !row.flag?.split(",").includes(CLOSE_COPIED_FLAG));
    // Nor from a close that held a business the listing demerged to one that did not (TMPV before 2025-10-14): split
    // before each bar flagged `demerger`, whatever date its close is given, and named by the demerger's own day.
    const demergedOn = history.demergers?.map((entry) => entry.action.exDate) ?? [];
    const contractDrawdown = stitched || history.unverifiedPriceBasis ? null : demergedOn.length > 0
      ? deepestRunDrawdown(demergerRuns(closes).map((run) => historyContractDrawdown(run, yieldUnits ? "yield" : "return")))
      : historyContractDrawdown(closes, yieldUnits ? "yield" : "return");
    // A window's last week can close after the dates asked for (--to 2003, a week ending Fri 2 Jan 2004): measured to its end.
    const until = ask.window?.to;
    const down = stitched ? backAdjustedDrawdown(closes, stitched.from) : contractDrawdown?.drawdown;
    const drawdown = down ? measuredUntil(down, until) : null;
    const rose = yieldUnits ? maxRunUp(closes) : null;
    const runUp = rose && measuredUntil(rose, until);
    const across = demergedOn.length > 0 ? `, not across the ${demergedOn.join(" and ")} ${demergedOn.length === 1 ? "demerger" : "demergers"}` : "";
    const continuousBasis = contractDrawdown && !contractDrawdown.contract && isContinuousFuture(history.listing.symbol) && data.some((row) => !row.contract)
      ? ", continuous, rolls not marked" : "";
    const moveText = interval ? { basis: `${BAR_INTERVAL_LABELS[interval]} closes${stitched ? `, back-adjust window from ${stitched.from}` : contractDrawdown?.contract ? `, ${contractDrawdown.contract}` : continuousBasis}${across}`, price,
      date: (text: string) => intraday ? formatReaderTime(text) : text.slice(0, 10) } : null;
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        range: window ? null : ask.range,
        resolution: history.resolution,
        requestedRange: window ? null : ask.range,
        ...(window ? { requestedWindow: window } : {}),
        currency: unit.currency,
        unit: unit.unit,
        interval,
        firstDate: data[0]?.date ?? null,
        lastDate: data.at(-1)?.date ?? null,
        // The first bar after the last gap or jump; the first bar when there is none.
        unbrokenFrom: historyUnbrokenFrom(data) ?? data[0]?.date ?? null,
        bars: data.length,
        maxDrawdown: drawdown && contractDrawdown?.contract ? { ...drawdown, contract: contractDrawdown.contract }
          : drawdown && continuousBasis ? { ...drawdown, basis: "continuous-unattributed" } : drawdown,
        ...(history.demergers ? { demergers: history.demergers.map(({ date, action }) => ({ bar: date, ...action })) } : {}),
        ...(runUp ? { maxRunUp: runUp } : {}),
        asOf: freshness?.asOf ?? null,
        ...(history.fx ? { converted: history.fx } : {}),
        ...(fxSpotControl ? { rateKind: fxSpotControl.kind } : {}),
        ...(volume ? { volumeUnit: volume.unit, volumePeriod: interval === "1d" ? "UTC day" : interval } : {}),
        ...(stitched ? { backAdjust: { method: backAdjust, from: stitched.from, rolls: stitched.rolls,
          ...(stitched.unstitched.length > 0 ? { unstitched: stitched.unstitched } : {}) } } : {}),
      },
      ...(notes.length > 0 ? { warnings: notes } : {}),
      freshness,
    }, {
      heading: [listingHeading(frontMonthIdentity(identity, history.listing.symbol, data, history.mostTraded)), cliStyles.muted(historyFacts(unit, data).join("  ·  ")),
        ...drawdown && moveText ? [cliStyles.muted(maxDrawdownText(drawdown, moveText))] : [],
        ...runUp && moveText ? [cliStyles.muted(maxRunUpText(runUp, moveText))] : []].join("\n"),
      dateKey: "date",
      textColumns: [...textColumns, HISTORY_FLAG_TEXT_COLUMN],
      // One header whatever the market is doing, for one symbol as for a list (historyExportColumns).
      columns: historyExportColumns(data),
      exportStatus: historyExportStatus,
      // Every exported row says what it is a bar of, the currency a price is in and its bar size, so it survives head and concatenation.
      // A pair's rate is in its quote currency per base: JPY per USD, as the JSON's unit and every other export say.
      exportIdentity: { symbolOrSeries: history.listing.key, currencyOrUnit: historyExportUnit(unit), interval },
    });
  });
}

/** The deepest of the drawdowns measured within each run between demergers. */
function deepestRunDrawdown(runs: ReadonlyArray<ReturnType<typeof historyContractDrawdown>>): ReturnType<typeof historyContractDrawdown> {
  const depth = (entry: NonNullable<ReturnType<typeof historyContractDrawdown>>) => entry.drawdown.bp ?? entry.drawdown.drawdown;
  return runs.reduce<ReturnType<typeof historyContractDrawdown>>((deepest, run) => run && (!deepest || depth(run) < depth(deepest)) ? run : deepest, null);
}

/** The window from `years` back to today. */
function yearsBackWindow(years: number): PriceWindow | null {
  const from = new Date();
  from.setUTCFullYear(from.getUTCFullYear() - years);
  return readPriceWindow(from.toISOString().slice(0, 10), undefined);
}

/** `--back-adjust` and the method after it (`ratio` or `difference`, the default); null without it. */
function takeBackAdjust(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): BackAdjustMethod | null {
  const methods = new Set(["difference", "ratio"]);
  const equals = args.findIndex((arg) => arg.startsWith("--back-adjust="));
  if (equals >= 0) {
    const value = args.splice(equals, 1)[0]!.slice("--back-adjust=".length).toLowerCase();
    if (!methods.has(value)) ctx.fail(`--back-adjust is by difference or ratio, not "${value}".`, `Usage: gloom ${HISTORY_USAGE}`);
    return value as BackAdjustMethod;
  }
  const index = args.indexOf("--back-adjust");
  if (index < 0) return null;
  const next = args[index + 1]?.toLowerCase();
  const method = next && methods.has(next) ? next as BackAdjustMethod : "difference";
  args.splice(index, next && methods.has(next) ? 2 : 1);
  return method;
}

/** Contract reads a back-adjusted history makes at once. */
const BACK_ADJUST_READ_LIMIT = 4;

/** How far before a roll a contract's bars must reach for its close: past a long holiday weekend. */
const ROLL_READ_DAYS = 10;

/** The ranges a contract's bars are read over, each with the days it spans at least. */
const BACK_ADJUST_READ_RANGES: ReadonlyArray<readonly [TimeRange, number]> = [["1M", 28], ["3M", 89], ["6M", 181], ["1Y", 365], ["5Y", 1826]];

/**
 * A continuous future's daily bars back-adjusted at its rolls
 * (backAdjustHistory): each outgoing and incoming contract's bars read
 * around its roll, the stitched rolls and the warning that lists them. Fails
 * for a symbol that is not a continuous future whose bars name their
 * contracts, for bars coarser than daily, and when a roll cannot be priced.
 */
async function backAdjustListingHistory(
  history: ListingHistory,
  method: BackAdjustMethod,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const symbol = history.listing.symbol;
  const board = futuresBoardContract(symbol);
  if (!/=F$/i.test(symbol) || !board || !history.data.some((row) => row.contract)) {
    ctx.fail(`--back-adjust stitches a continuous future's contracts, such as ES=F; ${history.listing.key} is not one whose bars name them.`);
  }
  if (history.interval !== "1d") {
    ctx.fail("--back-adjust stitches daily bars: ask for --range 5Y or less, or a --from window of up to five years.", `Usage: gloom ${HISTORY_USAGE}`);
  }
  const rolls = historyRolls(history.data);
  // Each contract's daily bars over the shortest range that reaches back past its earliest roll.
  const oldest = new Map<string, number>();
  for (const roll of rolls) {
    for (const contract of [roll.from, roll.to]) {
      const at = Date.parse(`${roll.date.slice(0, 10)}T00:00:00Z`) - ROLL_READ_DAYS * 86_400_000;
      oldest.set(contract, Math.min(oldest.get(contract) ?? at, at));
    }
  }
  const context = { cacheMode: ctx.cliOptions.refresh ? "refresh" as const : "default" as const };
  // A few contracts at a time: five years of rolls is forty-odd contracts.
  const read = createConcurrencyLimiter(BACK_ADJUST_READ_LIMIT);
  const loaded = await Promise.all([...oldest].map(([contract, from]) => read(() => {
    const range = BACK_ADJUST_READ_RANGES.find(([, days]) => Date.now() - days * 86_400_000 <= from)?.[0] ?? "5Y";
    return market.dataProvider.getPriceHistory(`${contract}.${board!.venue}`, "", range, context)
      .then((points) => ({ contract, closes: contractCloses(points) }))
      .catch(logFailure("cli.commands-market", "Read a futures contract's bars to back-adjust failed", { contract, closes: new Map<string, number>() }));
  })));
  const closes = new Map(loaded.map(({ contract, closes: read }) => [contract, read]));
  // A contract the source has no bars of leaves its rolls as traded, named in the warning, and the rest are stitched.
  const unserved = new Set(loaded.flatMap(({ contract, closes: read }) => read.size === 0 ? [contract] : []));
  const stitched = backAdjustHistory(history.data, method, (contract) => closes.get(contract), history.futuresTick);
  return { ...stitched, note: stitchedRollsNote(symbol, method, stitched.rolls, stitched.from, stitched.unstitched, unserved) };
}

/** A symbol of a list: its bars, or why it has none. */
type ListedHistory = { symbol: string; history: ListingHistory } | { symbol: string; error: string };

/** Minutes in an intraday bar size; null for daily and longer bars. */
const INTRADAY_BAR_MINUTES: Partial<Record<NonNullable<HistoryRow["interval"]>, number>> = {
  "1m": 1, "5m": 5, "15m": 15, "30m": 30, "45m": 45, "1h": 60,
};

/** The index of the latest of ascending `times` at or before `time`, or -1. */
function latestAtOrBefore(times: readonly number[], time: number): number {
  let low = 0;
  let high = times.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (times[middle]! <= time) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/**
 * Where each symbol's intraday bars go in `--wide`. Bars are listed as they
 * come unless one symbol's bar starts inside another's (an hour stamped on
 * the half hour beside one stamped on the hour, 30m bars beside 1h ones):
 * then every bar is set under the bar it starts in of the coarsest symbol,
 * the one with most bars where several share that size, which keeps its own
 * stamps. A bar no such bar covers keeps its own. Null when nothing moves:
 * daily bars, and intraday ones stamped alike, as US stocks' hours all start
 * at :30.
 */
function wideBarSlots(histories: readonly ListingHistory[]): {
  anchor: number;
  slot: (series: number, row: number) => string;
} | null {
  const minutes = histories.map((history) => history.interval ? INTRADAY_BAR_MINUTES[history.interval] : undefined);
  if (histories.length < 2 || minutes.some((value) => value == null)) return null;
  const times = histories.map((history) => history.data.map((row) => Date.parse(row.date)));
  if (times.some((series) => series.some((time) => !Number.isFinite(time)))) return null;
  const inside = (series: number, time: number) => {
    const at = latestAtOrBefore(times[series]!, time);
    return at >= 0 && times[series]![at]! < time && time < times[series]![at]! + minutes[series]! * 60_000;
  };
  // A live last bar can be stamped at the latest trade inside its slot, so only the others say where a symbol's bars start.
  const crossed = times.some((series, index) => series.slice(0, -1).some((time) =>
    times.some((_, other) => other !== index && inside(other, time))));
  if (!crossed) return null;
  const coarsest = Math.max(...minutes as number[]);
  const anchor = histories.reduce((best, history, index) => minutes[index] === coarsest
    && (best < 0 || history.data.length > histories[best]!.data.length) ? index : best, -1);
  const size = coarsest * 60_000;
  return {
    anchor,
    slot: (series, row) => {
      const own = histories[series]!.data[row]!.date;
      if (series === anchor) return own;
      const time = times[series]![row]!;
      const at = latestAtOrBefore(times[anchor]!, time);
      return at >= 0 && time < times[anchor]![at]! + size ? histories[anchor]!.data[at]!.date : own;
    },
  };
}

/** The symbols as a list: `A`, `A and B`, `A, B and C`. */
function listedKeys(keys: readonly string[]): string {
  return keys.length < 2 ? keys.join("") : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
}

/**
 * `history USDJPY=X USDCHF=X EURCHF=X --wide`: one row a date and one close
 * column a symbol, its unit in the header (`USDJPY=X close (JPY per USD)`),
 * as a spreadsheet sets several series side by side. A symbol with no bar on
 * a date (another market's holiday) leaves its cell blank. Intraday bars
 * that do not line up are set under the bar they start in (`wideBarSlots`):
 * where a symbol has several in one row, the row's close is the last one's,
 * the slot's close. `notes` names the symbols whose bars moved and those
 * whose bars were merged. `interval` is the bars' size when every symbol came
 * in one, else null. Columns go in `order`, the keys as the list asked for
 * them, a column that served nothing (`failed`) in its place, empty.
 */
function wideHistoryTable(served: readonly ListingHistory[], failed: readonly string[] = [], order: readonly string[] = []): {
  rows: Array<Record<string, string | number | null>>;
  columns: CliResultColumn[];
  interval: string | null;
  notes: string[];
} {
  const histories = served.filter((history, index) => served.findIndex((other) => other.listing.key === history.listing.key) === index);
  const key = (history: ListingHistory) => `close:${history.listing.key}`;
  const slots = wideBarSlots(histories);
  const slotOf = histories.map((history, series) => history.data.map((row, index) => slots?.slot(series, index) ?? row.date));
  const closes = histories.map((history, series) => new Map(history.data.map((row, index) => [slotOf[series]![index]!, row.close] as const)));
  const dates = [...new Set(closes.flatMap((bySlot) => [...bySlot.keys()]))].sort();
  const rows = dates.map((date) => Object.fromEntries([
    ["date", date],
    ...histories.map((history, index) => [key(history), closes[index]!.get(date) ?? null] as const),
  ]));
  const intervals = new Set(histories.map((history) => history.interval));
  const notes: string[] = [];
  if (slots) {
    const anchor = histories[slots.anchor]!;
    const under = `under the ${anchor.listing.key} ${anchor.interval} bar they start in`;
    const moved: string[] = [];
    histories.forEach((history, series) => {
      const rowsOf = new Set(slotOf[series]);
      if (rowsOf.size < history.data.length) {
        notes.push(`${history.listing.key}'s ${history.interval} bars are merged ${under}, ${history.data.length} bars into ${rowsOf.size} rows: a row's close is its last bar's.`);
      // The last bar can be stamped at the latest trade inside its slot; the others say where a symbol's bars start.
      } else if (history.data.slice(0, -1).some((row, index) => slotOf[series]![index] !== row.date)) moved.push(history.listing.key);
    });
    if (moved.length) notes.unshift(`${listedKeys(moved)} bars are listed ${under}.`);
  }
  const columns = new Map<string, CliResultColumn>(histories.map((history) => {
    const unit = historyExportUnit(history.unit);
    const price = historyPrice(history.decimals);
    // A catalog series' value is no close: its column is the series, in its unit.
    return [history.listing.key, {
      key: key(history), header: `${history.listing.key}${history.catalogSeries ? "" : " close"}${unit ? ` (${unit})` : ""}`, align: "right",
      format: (value) => value == null ? "" : price(value),
    }];
  }));
  // A column asked for that served nothing stays, empty: its reason is in the notes.
  for (const symbol of failed) {
    if (!columns.has(symbol)) columns.set(symbol, { key: `close:${symbol}`, header: catalogSeriesId(symbol) ? symbol : `${symbol} close`, align: "right", format: () => "" });
  }
  const ordered = [...new Set([...order.filter((symbol) => columns.has(symbol)), ...columns.keys()])];
  return {
    rows,
    columns: [
      { key: "date", header: histories.some((history) => history.intraday) ? "Time" : "Date" },
      ...ordered.map((symbol) => columns.get(symbol)!),
    ],
    interval: intervals.size === 1 ? [...intervals][0] ?? null : null,
    notes,
  };
}

/**
 * `history --file holdings.txt` (or several symbols, or `-` for standard
 * input): every symbol's bars in one long table, `HISTORY_LIST_CONCURRENCY`
 * symbols loading at once. A symbol that serves nothing is one row with its
 * reason in `status`, and a warning; the command fails only when none served.
 */
async function runHistoryList(
  args: string[],
  file: string | undefined,
  exchange: string | undefined,
  ask: HistoryAsk,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  { wide = false, currency = null }: { wide?: boolean; currency?: string | null } = {},
) {
  const usage = `Usage: gloom ${HISTORY_USAGE}`;
  await withMarketData(ctx, async (market) => {
    const list = await readListedSymbols(args, file, market, ctx, usage);
    const refused = list.symbols.flatMap((symbol) => notASymbolError(symbol) ?? []);
    const symbols = list.symbols.filter((symbol) => !notASymbolError(symbol));
    if (symbols.length === 0) ctx.fail(refused.length === 1 ? refused[0]!.message : `No history to read: ${refusedList(refused)} are not symbols.`, usage);
    // A long list is a batch, not a lookup: it skips the per-symbol venue and moved-company lookups, as `quote` does.
    const lookups = symbols.length <= MAX_CHOICE_LOOKUPS;
    // Words typed apart that name one company ("Elbit Systems") are its listing, as `quote` reads them. A list read
    // from a file or standard input, or past the lookups, is tickers: no word in it costs a quote to read as a name.
    const typedList = file === undefined && !args.includes("-") && !exchange;
    const read = await mapWithConcurrency(symbols, HISTORY_LIST_CONCURRENCY, async (symbol) => {
      // A catalog series is no listing: it is read as a series below.
      if (catalogSeriesId(symbol)) return { typed: symbol, listing: null, error: null };
      try {
        const listing = await resolveCliListing(symbol, exchange, market, {
          ownExchangeWins: true, companyWord: lookups && typedList, listingAbroad: lookups, command: "history",
        });
        return { typed: symbol, listing };
      } catch (error) {
        return { typed: symbol, listing: null, error };
      }
    });
    const entries = typedList ? await joinCompanyNameWords(read, market) : read;
    const listed = await mapWithConcurrency(entries, HISTORY_LIST_CONCURRENCY, async (entry): Promise<ListedHistory> => {
      const symbol = entry.typed;
      try {
        // A catalog series (CAP:bond-yield:jp-10y, FRED:DGS10) is read as `fn G` charts it, dated and in its unit.
        const seriesId = catalogSeriesId(symbol);
        if (seriesId) return { symbol: seriesId, history: catalogListingHistory(await loadCatalogSeriesHistory(seriesId, market, ctx.plugins, ask)) };
        if (!("joined" in entry) && !entry.listing) throw entry.error;
        const listing = "joined" in entry ? await resolveNamedListing(entry.joined, market) : entry.listing!;
        const loaded = await loadListingHistory(listing, market, ctx, ask, { lookups });
        return { symbol, history: currency ? await convertListingHistory(loaded, currency, market, ctx) : loaded };
      } catch (error) {
        const message = errorMessage(error) ?? `No history for ${symbol}`;
        return { symbol, error: isCliFailure(error) ? oneLineFailure(message, error.details) : message };
      }
    });
    // A word typed on the command line that is no ticker (`history GC=F banana`) is a mistake, refused as an unknown option is;
    // a list read from a file or standard input keeps a row for it, so one bad line does not lose the rest.
    if (file === undefined && !args.includes("-")) {
      const typo = refused[0]?.message ?? listed.flatMap((entry) => "error" in entry && notATickerSymbol(entry.error) ? [entry.error] : [])[0];
      if (typo) ctx.fail(typo, usage);
    }
    const served = listed.flatMap((entry) => "history" in entry && entry.history.data.length > 0 ? [entry.history] : []);
    // A symbol with no bars, whether its request failed or came back empty, is one row with the reason.
    const entryRows = (entry: ListedHistory): HistoryListRow[] => "history" in entry
      ? entry.history.data.length > 0
        ? entry.history.data.map((row) => ({ symbol: entry.history.listing.key, ...row }))
        : [historyFailureRow(entry.history.listing.key, emptyHistoryNote(entry.history.listing.key, ask))]
      : [historyFailureRow(entry.symbol, entry.error)];
    // An export of a list read from a file or standard input has rows for every line, in its order, as `quote` has:
    // each bar names the line it is for and the earlier line that is the same listing, and a line that names no
    // listing (a blank line, `N/A`) is one row with why.
    const fromList = (file !== undefined || args.includes("-")) && ctx.cliOptions.format !== "text";
    const rows: HistoryListRow[] = fromList ? historyListRows(listed, entryRows, refused, list) : listed.flatMap(entryRows);
    const bySymbol = new Map(served.map((history) => [history.listing.key, history] as const));
    const notes = [
      ...list.notes,
      ...refused.length > 0 ? [`Not ${refused.length === 1 ? "a symbol" : "symbols"}, no history read: ${refusedList(refused)}.`] : [],
      ...symbolListNotes(listed.map((entry) => ({
        symbol: "history" in entry ? entry.history.listing.key : entry.symbol,
        notes: "history" in entry ? entry.history.notes : [entry.error],
      }))),
    ];
    // The closing lines date the list by its newest bar; each row's as_of is its own symbol's.
    const lastBars = served.flatMap((history) => history.data.at(-1) ?? []);
    const pastWindow = ask.window && isPastPriceWindow(ask.window);
    const newestBarDate = lastBars.map((bar) => bar.date).sort().at(-1) ?? "";
    const newestHistories = newestBarDate
      ? served.filter((history) => history.data.at(-1)?.date === newestBarDate)
      : served;
    const periodToDate = newestHistories
      .flatMap((history) => history.freshness?.periodToDate ? [history.freshness.periodToDate] : [])
      .sort((left, right) => (left.through ?? "").localeCompare(right.through ?? ""))
      .at(-1);
    const closedAsOf = !periodToDate && !served.some((history) => history.intraday)
      ? newestHistories
        .map((history) => history.freshness?.asOf)
        .filter((day): day is string => typeof day === "string" && day.length > 0)
        .sort()
        .at(-1)
      : undefined;
    const monthly = served.length > 0 && served.every((history) => history.monthlyPublisher);
    const publishers = monthly ? [...new Set(served.map((history) => history.monthlyPublisher))].join(", ") : undefined;
    const listFreshness = served.length === 0 ? undefined : rowsFreshness(lastBars, monthly ? {
      source: publishers, publisher: publishers, status: "not-a-feed", basis: "published statistics",
      periodicity: "monthly", observedKey: "date", oldest: null,
    } : pastWindow && ask.window ? {
      status: "not-a-feed", basis: `price bars, ${priceWindowText(ask.window)}`, observedKey: "date", oldest: null,
    } : {
      ...barHistoryFreshness(served.some((history) => history.intraday) ? null : served[0]!.interval ?? "1d"),
      observedKey: "date",
      oldest: null,
      ...(periodToDate ? { periodToDate } : closedAsOf ? { asOf: closedAsOf } : {}),
    });
    // A saved copy is marked on the bars a symbol loaded, not on the rows drawn from them (loadListingHistory
    // reads it there): the list ends "couldn't refresh; saved copy from <time>" for the oldest copy among its symbols.
    const savedAt = served.flatMap((history) => history.freshness?.savedAt ?? []).sort()[0];
    const freshness = listFreshness && savedAt && !listFreshness.savedAt ? { ...listFreshness, savedAt } : listFreshness;
    const symbolsMetadata = listed.map((entry) => "history" in entry ? {
      ...listingMetadata(entry.history.identity),
      ...(entry.history.monthlyPublisher ? { publisher: entry.history.monthlyPublisher } : {}),
      currency: entry.history.unit.currency,
      unit: entry.history.unit.unit,
      interval: entry.history.interval,
      firstDate: entry.history.data[0]?.date ?? null,
      lastDate: entry.history.data.at(-1)?.date ?? null,
      bars: entry.history.data.length,
      asOf: entry.history.freshness?.asOf ?? null,
    } : { symbol: entry.symbol, error: entry.error });
    const resultEnvelope = <T,>(data: T) => ({
      data,
      metadata: {
        range: ask.window ? null : ask.range,
        requestedRange: ask.window ? null : ask.range,
        ...(ask.window ? { requestedWindow: ask.window } : {}),
        // Each symbol as a single `history` describes it, or the reason it has no bars.
        symbols: symbolsMetadata,
      },
      ...(notes.length > 0 ? { warnings: notes } : {}),
      ...(served.length === 0 ? { failure: { code: "cli_error", message: `No history for ${symbols.join(", ")}.` } } : {}),
      freshness,
      // With no bars to date, an export still ends its rows with what each is of, under the same header.
      ...(freshness ? {} : { exportFreshness: rowsFreshness([], { status: "not-a-feed", basis: "price bars" }) }),
    });
    if (wide) {
      // A column that served nothing keeps its place, empty, its reason said in the notes.
      const failed = listed.flatMap((entry) => "error" in entry ? [entry.symbol]
        : entry.history.data.length === 0 ? [entry.history.listing.key] : []);
      const table = wideHistoryTable(served, failed, listed.map((entry) => "history" in entry ? entry.history.listing.key : entry.symbol));
      notes.push(...table.notes);
      ctx.printResult(resultEnvelope(table.rows), {
        dateKey: "date",
        columns: table.columns,
        // No symbol served a bar: the table says which, and each one's reason is in the warnings under it.
        empty: `No history for ${listed.map((entry) => "history" in entry ? entry.history.listing.key : entry.symbol).join(", ")}.`,
        // The unit is in each close column's header; a row of several symbols has no one symbol or unit to name.
        exportIdentity: { symbolOrSeries: null, currencyOrUnit: null, interval: table.interval },
      });
    } else {
      const decimals = (row: Record<string, unknown>) => bySymbol.get(String(row.symbol))?.decimals ?? 2;
      const intraday = served.some((history) => history.intraday);
      const textVolumes = new Map(served.map((history) => [history.listing.key, historyTextVolumes(history.data, history.intraday)] as const));
      const textColumns = historyTextColumns(intraday, (value, row) => historyPrice(decimals(row))(value)).map((column) => column.key !== "volume" ? column
        : { ...column, format: historyVolumeCell((row) => {
          const history = bySymbol.get(String(row.symbol));
          return history && row.date && historyReportsVolume(history.data) ? MISSING_VOLUME_TEXT : "";
        }, (row) => textVolumes.get(String(row.symbol))?.get(String(row.date))) });
      ctx.printResult(resultEnvelope(rows), {
        seriesKey: "symbol",
        dateKey: "date",
        textColumns: monthly && listed.length === served.length ? [
          { key: "symbol", header: "Series", shrink: false },
          { key: "date", header: "Date" },
          { key: "close", header: "Value", align: "right", format: (value, row) => historyPrice(decimals(row))(value) },
          { key: "unit", header: "Unit" },
          { key: "publisher", header: "Publisher", format: (_, row) => bySymbol.get(String(row.symbol))?.monthlyPublisher ?? "" },
        ] : [{ key: "symbol", header: "Symbol", shrink: false }, ...textColumns,
          { key: "currency", header: "Cur", shrink: false, format: currencyCell }, HISTORY_FLAG_TEXT_COLUMN],
        columns: [...historyExportColumns(rows), ...fromList ? LIST_INPUT_EXPORT_COLUMNS : []],
        exportStatus: historyExportStatus,
        // Every row names its symbol, the currency its prices are in, its bar size and the as-of of its own symbol's bars.
        exportIdentity: (row) => {
          const history = bySymbol.get(String(row.symbol));
          return {
            symbolOrSeries: String(row.symbol),
            currencyOrUnit: history ? historyExportUnit(history.unit) : null,
            interval: history?.interval ?? null,
            // A symbol with no bars has no as-of of its own.
            asOf: history ? history.freshness?.asOf ?? undefined : null,
          };
        },
        // A bar's as_of is its symbol's bars', the same on each of that symbol's rows, never the bar's own day.
        exportAsOfOf: "symbol",
      });
    }
    // The table and the warnings name each symbol with no bars; with none served, the exit status says so too.
    if (served.length === 0) process.exitCode = CLI_EXIT_CODES.error;
  });
}

/** `history`'s rows of a list read from a file or standard input, for each line in its order (`listRows`). */
function historyListRows(
  listed: readonly ListedHistory[],
  entryRows: (entry: ListedHistory) => HistoryListRow[],
  refused: readonly NotASymbolError[],
  list: { symbols: string[]; typedForms: TypedForm[]; byLine: boolean },
): HistoryListRow[] {
  type EntryRow = ListRow & { bars: HistoryListRow[] };
  const row = (input: string, symbol: string, bars: HistoryListRow[]): EntryRow => ({ input, quote: null, listing: { symbol, exchange: null }, bars });
  const unlisted = (typed: string) => row(typed, typed, [historyFailureRow(typed, unlistedLineStatus(typed))]);
  return listRows([
    ...listed.map((entry) => row(entry.symbol, "history" in entry ? entry.history.listing.key : entry.symbol, entryRows(entry))),
    // A cell that is no symbol (`N/A`) has a row in a list of one entry a line only, as `quote`'s export has.
    ...list.byLine ? refused.map((error) => unlisted(error.input)) : [],
  ], list.symbols, list.typedForms, unlisted)
    .flatMap(({ bars, input, duplicateOf }) => bars.map((bar) => ({ ...bar, input, ...duplicateOf ? { duplicateOf } : {} })));
}
