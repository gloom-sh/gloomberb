import { resolveCurrencyUnit } from "../../../utils/currency-units";
import {
  getRegularSessionQuoteDisplay,
  overlayScreenerQuoteEntries,
} from "../../../market-data/quotes/screener-live-quotes";
import {
  extendedPrintTime,
  getExtendedSessionDisplay,
  getRegularSessionDisplay,
  type ExtendedSession,
  type ExtendedSessionDisplay,
} from "../../../market-data/market/status";
import { buildQuoteKey, resolveEntryData } from "../../../market-data/selectors";
import { canonicalExchange } from "../../../utils/exchanges";
import { isFiniteNumber } from "../../../utils/guards";
import type { Quote } from "../../../types/financials";
import type { CloudSessionMoversCategory } from "../../../api-client/market-movers";
import type { QueryEntry } from "../../../market-data/result-types";
import { formatNumber } from "../../../utils/format";
import { formatMarketPriceWithCurrency, stablePriceFractionDigits } from "../../../market-data/market/format";
import type { DataTableColumn } from "../../../components";
import { compareSortValues, type SortDirection } from "../../../utils/sort-values";
import { MARKET_SUMMARY_SYMBOLS, convertScreenerPriceUnit, screenerNumber, screenerVolume, screenerVolumeRatio, type MarketSummaryQuote, type ScreenerCategory, type ScreenerQuote } from "./screener";

/** Lists ranked from day screeners and trending symbols. */
export type ScreenerTabId = "gainers" | "losers" | "actives" | "trending";
/** Pre-market, after-hours and gap lists from the whole listed market. */
export type SessionTabId = CloudSessionMoversCategory;
export type TabId = ScreenerTabId | SessionTabId;

/** Gaps only open with Gloom Cloud Pro; every plan reads the other lists (session-body.tsx). */
export function isProOnlyTab(tab: string): boolean {
  return tab === "gaps";
}

export const TABS: Array<{ id: TabId; label: string }> = [
  { id: "gainers", label: "Gainers" },
  { id: "losers", label: "Losers" },
  { id: "actives", label: "Most Active" },
  { id: "trending", label: "Trending" },
  { id: "premarket", label: "Pre-market" },
  { id: "afterhours", label: "After hours" },
  { id: "gaps", label: "Gaps" },
];

export const CATEGORY_MAP: Record<Exclude<ScreenerTabId, "trending">, ScreenerCategory> = {
  gainers: "day_gainers",
  losers: "day_losers",
  actives: "most_actives",
};

type MarketMoverColumnId =
  | "rank"
  | "symbol"
  | "name"
  | "price"
  | "changePercent"
  | "preMarket"
  | "afterHours"
  | "volume"
  | "volumeRatio"
  | "range"
  | "marketCap"
  | "floatShares";
export type MarketMoverColumn = DataTableColumn & { id: MarketMoverColumnId };
/**
 * A row's pre-market or after-hours print with when it was observed
 * (extendedPrintTime); null when the row's time is not that print's, as a row
 * stamped with its day alone is.
 */
export type MoverExtendedPrint = ExtendedSessionDisplay & { printedAt?: number | null };

/**
 * A list row. Price and change are the regular session's, as `ticker` reads
 * them; a row whose quote has a pre-market or after-hours print carries it in
 * `extended`, measured from that session's close. `closedSession` is set
 * while they are a completed session's close and move (that session's New
 * York date, null when the quote cannot date it), so the volume beside them
 * is known to be that session's too.
 */
export type MoverQuote = ScreenerQuote & {
  extended?: MoverExtendedPrint | null;
  closedSession?: string | null;
};
export type MarketMoverRow = MoverQuote & { rank: number };

export interface MarketMoverSortPreference {
  columnId: MarketMoverColumnId | null;
  direction: SortDirection;
}

export const DEFAULT_SORT_PREFERENCE: MarketMoverSortPreference = {
  columnId: null,
  direction: "asc",
};

/** The saved list selection, falling back to every list when it is unusable. */
export function resolveTabs(saved?: readonly string[]): Array<{ id: TabId; label: string }> {
  const byId = new Map(TABS.map((tab) => [tab.id as string, tab]));
  const resolved = (saved ?? [])
    .map((id) => byId.get(id))
    .filter((tab): tab is { id: TabId; label: string } => !!tab);
  return resolved.length > 0 ? resolved : [...TABS];
}

/** The saved index-summary selection, falling back to every index. */
export function resolveSummarySymbols(saved?: readonly string[]): string[] {
  const resolved = (saved ?? []).filter((symbol) => MARKET_SUMMARY_SYMBOLS.includes(symbol as never));
  return resolved.length > 0 ? resolved : [...MARKET_SUMMARY_SYMBOLS];
}

export const INDEX_SHORT: Record<string, string> = {
  "^GSPC": "SPX",
  "^DJI": "DJIA",
  "^IXIC": "COMP",
  "^RUT": "RUT",
};

export function fiftyTwoWeekPositionPercent(price: number | null, low: number | undefined, high: number | undefined): number | null {
  if (price == null || !Number.isFinite(price) || low == null || high == null || !Number.isFinite(low) || !Number.isFinite(high) || high <= low) return null;
  return ((price - low) / (high - low)) * 100;
}

function getSortValue(
  columnId: MarketMoverColumnId,
  row: MarketMoverRow,
): string | number | null {
  switch (columnId) {
    case "rank":
      return row.rank;
    case "symbol":
      return row.symbol;
    case "name":
      return row.name;
    case "price":
      return row.price;
    case "changePercent":
      return row.changePercent;
    case "preMarket":
    case "afterHours":
      return moverExtendedMove(row, columnId === "preMarket" ? "PRE" : "POST");
    case "volume":
      return row.volume;
    case "volumeRatio":
      return row.volumeRatio;
    case "range":
      return fiftyTwoWeekPositionPercent(row.price, row.fiftyTwoWeekLow, row.fiftyTwoWeekHigh);
    case "marketCap":
      return row.marketCap ?? null;
    case "floatShares":
      return row.floatShares ?? null;
  }
}

export function sortRows(
  rows: MarketMoverRow[],
  sortPreference: MarketMoverSortPreference,
): MarketMoverRow[] {
  const sortColumnId = sortPreference.columnId;
  if (!sortColumnId) return rows;
  return [...rows].sort((left, right) => compareSortValues(
    getSortValue(sortColumnId, left),
    getSortValue(sortColumnId, right),
    sortPreference.direction,
  ));
}

/** A row is rebuilt only when its quote or rank moved, so unchanged rows skip the render. */
const moverRows = new WeakMap<ScreenerQuote, MarketMoverRow>();

/** The extended print's move from the close, when the row has one for `session`. */
export function moverExtendedMove(row: MoverQuote, session: ExtendedSession): number | null {
  return row.extended?.session === session && isFiniteNumber(row.extended.changePercent) ? row.extended.changePercent : null;
}

/**
 * Flatten a mover quote's extended print fields for CLI and headless tabular rows, with when the print was
 * observed (`extendedUpdatedAt`, epoch ms), as `quote` dates an extended print: the print's own time
 * (MoverExtendedPrint.printedAt), never the row's, which a list read from a day's stored figures dates at
 * that day's midnight. Null when the print has no time of its own, so its cell shows the figures alone.
 */
export function flattenMoverQuote<T extends MoverQuote>({ extended, closedSession: _closedSession, ...row }: T) {
  const printedAt = extended?.printedAt;
  return {
    ...row,
    extendedSession: extended?.session ?? null,
    extendedPrice: extended?.price ?? null,
    extendedChange: extended?.change ?? null,
    extendedChangePercent: extended?.changePercent ?? null,
    extendedUpdatedAt: isFiniteNumber(printedAt) && printedAt > 0 ? printedAt : null,
  };
}

/** The extended sessions some row has a print for, in the order their columns go. */
export function moverExtendedSessions(rows: readonly MoverQuote[]): ExtendedSession[] {
  return (["PRE", "POST"] as const).filter((session) => rows.some((row) => row.extended?.session === session));
}

/**
 * What Gainers and Losers rank by: `regular` the regular session's move, the
 * Chg% each row shows (once the session is over, its close's move); `extended`
 * the pre-market or after-hours move from that close.
 */
export type MoverRankBasis = "regular" | "extended";
export const MOVER_RANK_BASES: readonly MoverRankBasis[] = ["regular", "extended"];

/** What a list was ranked by, as its header names it. */
export type MoverRanking = "regular" | ExtendedSession | "volume";

export const MOVER_RANKING_LABELS: Record<MoverRanking, string> = {
  regular: "the regular-session move",
  PRE: "the pre-market move",
  POST: "the after-hours move",
  OVERNIGHT: "the overnight move",
  volume: "volume",
};

/** The extended session most rows have a print for; null when none has one. */
function prevailingExtendedSession(rows: readonly MoverQuote[]): ExtendedSession | null {
  const counts = new Map<ExtendedSession, number>();
  for (const row of rows) {
    if (row.extended && isFiniteNumber(row.extended.changePercent)) {
      counts.set(row.extended.session, (counts.get(row.extended.session) ?? 0) + 1);
    }
  }
  let best: ExtendedSession | null = null;
  for (const [session, count] of counts) if (best == null || count > counts.get(best)!) best = session;
  return best;
}

/**
 * A list's rows, read as `ticker` reads them (moverRegularSession), in the
 * order its header names. Most Active ranks by volume. Gainers and Losers rank
 * by the move on `basis`, largest first, and keep only rows moving the list's
 * way on it: after the close a gainer is a stock whose regular session closed
 * up, whatever it did after hours. While the regular session trades its move
 * is the live one, so nothing changes. The extended basis ranks by the
 * pre-market or after-hours move most rows have; with none (the regular
 * session is open) the list ranks by the regular-session move and says so.
 */
export function rankMoverQuotes(
  category: ScreenerCategory,
  rows: readonly MoverQuote[],
  basis: MoverRankBasis = "regular",
): { quotes: MoverQuote[]; rankedBy: MoverRanking } {
  const byVolume = (left: MoverQuote, right: MoverQuote) => (right.volume ?? 0) - (left.volume ?? 0);
  if (category === "most_actives") {
    const known = (row: MoverQuote) => row.volume != null && Number.isFinite(row.volume);
    return { quotes: [...rows].sort((left, right) => known(left) !== known(right) ? (known(left) ? -1 : 1) : byVolume(left, right)), rankedBy: "volume" };
  }
  const session = basis === "extended" ? prevailingExtendedSession(rows) : null;
  const move = (row: MoverQuote) => session ? moverExtendedMove(row, session)
    : isFiniteNumber(row.changePercent) ? row.changePercent : null;
  const sign = category === "day_losers" ? -1 : 1;
  const quotes = rows
    .filter((row) => (move(row) ?? 0) * sign > 0)
    .sort((left, right) => (move(right)! - move(left)!) * sign || byVolume(left, right) || left.symbol.localeCompare(right.symbol));
  return { quotes, rankedBy: session ?? "regular" };
}

export function createRows(quotes: readonly MoverQuote[]): MarketMoverRow[] {
  return quotes.map((quote, index) => {
    const cached = moverRows.get(quote);
    if (cached?.rank === index + 1) return cached;
    const row = {
      ...quote,
      volumeRatio: screenerVolumeRatio(quote.volume, quote.avgVolume),
      rank: index + 1,
    };
    moverRows.set(quote, row);
    return row;
  });
}

/** An index in the summary strip, at its regular session's level and move. */
export function summaryQuoteFromQuote(symbol: string, quote: Quote): MarketSummaryQuote {
  const headline = getRegularSessionDisplay(quote)!;
  return {
    symbol,
    name: quote.name ?? symbol,
    price: headline.price,
    change: headline.change ?? Number.NaN,
    changePercent: headline.changePercent ?? Number.NaN,
  };
}

/** The extended print beside a quote's regular session, with its own time, or null; a non-finite price is none. */
function moverExtended(quote: Quote): MoverExtendedPrint | null {
  const extended = getExtendedSessionDisplay(quote);
  return extended && isFiniteNumber(extended.price) ? { ...extended, printedAt: extendedPrintTime(quote) } : null;
}

/** The completed regular session a quote's headline is, as the live overlay reads it; undefined while it is the live session's. */
function closedSessionOf(quote: Quote): string | null | undefined {
  const display = getRegularSessionQuoteDisplay(quote);
  return display?.completed ? display.closedSession : undefined;
}

/**
 * A listed row as `ticker` reads its quote: Last and Chg% are the regular
 * session's close and move, and a pre-market or after-hours print is its
 * `extended`, measured from that close; rankMoverQuotes then places it. A row
 * without its quote's sessions (an older server) reads as it came.
 */
export function moverRegularSession({ sessions, ...row }: ScreenerQuote): MoverQuote {
  if (!sessions || row.price == null) return row;
  const quote: Quote = {
    symbol: row.symbol,
    price: row.price,
    change: row.change ?? Number.NaN,
    changePercent: row.changePercent ?? Number.NaN,
    previousClose: row.previousClose,
    currency: row.currency,
    lastUpdated: row.lastUpdated ?? Number.NaN,
    listingExchangeName: row.exchange || undefined,
    ...sessions,
  };
  const headline = getRegularSessionDisplay(quote)!;
  return {
    ...row,
    price: screenerNumber(headline.price),
    change: screenerNumber(headline.change),
    changePercent: screenerNumber(headline.changePercent),
    extended: moverExtended(quote),
    ...closedSessionField(quote),
  };
}

function closedSessionField(quote: Quote): Pick<MoverQuote, "closedSession"> {
  const closedSession = closedSessionOf(quote);
  return closedSession === undefined ? {} : { closedSession };
}

/**
 * A trending row from its quote: Last and Chg% are the regular session, as
 * `ticker` reads it, and a pre-market or after-hours print rides beside them.
 * The quote gives its 52-week range; it has no average volume or market cap,
 * so the list shows no columns for them (buildMarketMoverColumns).
 */
export function screenerQuoteFromQuote(symbol: string, quote: Quote): MoverQuote {
  const headline = getRegularSessionDisplay(quote)!;
  return {
    symbol,
    name: quote.name ?? symbol,
    price: screenerNumber(headline.price),
    change: screenerNumber(headline.change),
    changePercent: screenerNumber(headline.changePercent),
    volume: screenerVolume(quote.volume),
    avgVolume: null,
    volumeRatio: null,
    marketCap: undefined,
    currency: quote.currency ?? "",
    fiftyTwoWeekHigh: screenerNumber(quote.high52w) ?? undefined,
    fiftyTwoWeekLow: screenerNumber(quote.low52w) ?? undefined,
    dayHigh: undefined,
    dayLow: undefined,
    exchange: quote.listingExchangeName ?? quote.exchangeName ?? "",
    lastUpdated: quote.lastUpdated,
    previousClose: screenerNumber(quote.previousClose) ?? undefined,
    extended: moverExtended(quote),
    ...closedSessionField(quote),
  };
}

/** The session-fixed price a mover's decimals are read from: its previous
 * close, else price less change (the same close), and only without either the
 * price itself. */
export function moverReferencePrice(row: Pick<ScreenerQuote, "price" | "change" | "previousClose">): number | undefined {
  if (row.previousClose != null && Number.isFinite(row.previousClose) && row.previousClose > 0) return row.previousClose;
  if (row.price == null) return undefined;
  // Rounded so float residue on a close of exactly $1 cannot flip the decimals between ticks.
  const close = row.change == null ? Number.NaN : Number((row.price - row.change).toPrecision(12));
  return Number.isFinite(close) && close > 0 ? close : row.price;
}

/** Listing currency at its minor unit (¥ none, $ two), four decimals under one
 * unit and a sub-cent coin's digits. A missing listing currency cannot be
 * represented by a USD symbol. The decimals come from `referencePrice`, so a
 * streamed tick landing on $0.50 or crossing $1 keeps the column's digits. */
export function formatMoverPrice(price: number | null, currency: string, referencePrice: number | null | undefined = price): string {
  if (!currency) return formatNumber(price ?? undefined);
  const unit = resolveCurrencyUnit(currency);
  const reference = referencePrice == null ? undefined : referencePrice / unit.divisor;
  // Movers are priced as stocks: the currency's minor unit, not a fixed two, sets the digits above one unit.
  const fixedFractionDigits = stablePriceFractionDigits({ assetCategory: "EQUITY", currency: unit.currency, referencePrice: reference });
  return formatMarketPriceWithCurrency(price == null ? undefined : price / unit.divisor, unit.currency,
    { fixedFractionDigits, referencePrice: reference });
}

/** Keyed by the overlaid row, which the shared overlay keeps while its quote holds. */
const convertedOverlays = new WeakMap<ScreenerQuote, MoverQuote>();

/**
 * The volume beside a quote's completed regular session on a list row: the
 * list's, the volume of the session the row was listed in, while the quote
 * reads that same session, as the quote's own volume is by then often the
 * next day's (none in the pre-market); the quote's otherwise.
 */
function completedSessionVolume(original: MoverQuote, closedSession: string | null, quote: Quote): number | null {
  const quoted = screenerVolume(quote.volume);
  const sameSession = original.closedSession !== undefined
    && (original.closedSession == null || closedSession == null || original.closedSession === closedSession);
  return sameSession ? original.volume ?? quoted : quoted;
}

/**
 * Live quotes on the list's rows, which keep the list's order. Price and
 * change are the regular session's, as `ticker` reads them, so after the
 * close they hold at it and a pre-market or after-hours print is the row's
 * `extended`, and the volume beside that close stays the session's. A row
 * listed as a completed session's close keeps the list's price, move, volume
 * and extended print, taking only the quote's name, while its quote cannot
 * name the close it follows: its own figures would read a pre-market or
 * after-hours print as the day's move, beside rows ranked by the last
 * session's. Range endpoints and the previous close belong to the original
 * screener price denomination.
 */
export function overlayMarketMoverQuotes(
  rows: readonly MoverQuote[],
  entries: ReadonlyMap<string, QueryEntry<Quote>>,
): MoverQuote[] {
  return overlayScreenerQuoteEntries(rows, entries).map((row, index) => {
    const original = rows[index]!;
    if (row === original) return row;
    const cached = convertedOverlays.get(row);
    if (cached) return cached;
    const quote = resolveEntryData(entries.get(buildQuoteKey({ symbol: row.symbol, exchange: row.exchange })));
    const venue = canonicalExchange(original.exchange);
    const quotedCap = quote?.symbol === original.symbol && venue && venue === canonicalExchange(quote.listingExchangeName || quote.exchangeName)
      && original.currency && quote.currency === original.currency ? screenerVolume(quote.marketCap) : null;
    const marketCap = original.marketCap ?? quotedCap ?? undefined;
    const regular = quote ? getRegularSessionQuoteDisplay(quote) : null;
    let converted: MoverQuote;
    if (quote && !regular && original.closedSession !== undefined) {
      converted = { ...original, name: row.name, marketCap };
    } else {
      const convert = (value: number | undefined) => convertScreenerPriceUnit(value, original.currency, row.currency);
      const headline = regular ?? (quote ? getRegularSessionDisplay(quote) : null);
      const { closedSession: _listed, ...overlaid } = row;
      converted = {
        ...overlaid,
        marketCap,
        ...(quote && headline ? {
          price: headline.price,
          change: isFiniteNumber(headline.change) ? headline.change : null,
          changePercent: isFiniteNumber(headline.changePercent) ? headline.changePercent : null,
          extended: moverExtended(quote),
        } : {}),
        ...(quote && regular?.completed ? {
          closedSession: regular.closedSession,
          volume: completedSessionVolume(original, regular.closedSession, quote),
        } : {}),
        fiftyTwoWeekLow: convert(original.fiftyTwoWeekLow),
        fiftyTwoWeekHigh: convert(original.fiftyTwoWeekHigh),
        dayLow: convert(original.dayLow),
        dayHigh: convert(original.dayHigh),
        previousClose: row.previousClose ?? convert(original.previousClose),
      };
    }
    convertedOverlays.set(row, converted);
    return converted;
  });
}
