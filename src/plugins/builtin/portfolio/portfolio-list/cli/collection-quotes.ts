import { listingCurrency, portfolioQuote } from "../../../../../portfolio/valuation-quote";
import { logFailure } from "../../../../../utils/log-failure";
import { savedListingName } from "../../../../../cli/listing-arg";
import { currentListingName } from "../../../../../tickers/listing-name";
import {
  cliStyles,
  colorBySign,
} from "../../../../../utils/cli-output";
import { formatPercentRaw } from "../../../../../utils/format";
import { currencyPriceMinDigits, formatMarketPrice, formatMarketPriceWithCurrency, quoteFormatOptions } from "../../../../../market-data/market/format";
import { resolvePriceBasis } from "../../../../../market-data/market/price-basis";
import { changeBasisLabel, quoteChangeBasis } from "../../../../../market-data/market/change-basis";
import {
  extendedPrintTime,
  getActiveQuoteDisplay,
  getExtendedSessionDisplay,
  type ActiveQuoteDisplay,
  type ExtendedSession,
  type ExtendedSessionDisplay,
} from "../../../../../market-data/market/status";
import { headlineQuoteDisplay } from "../../../../../portfolio/column-values";
import type { DataProvider } from "../../../../../types/data-provider";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import { chunked } from "../../../../../utils/concurrency";
import { portfolioDisplayTicker } from "../../../../../portfolio/display-ticker";
import { formatExtendedPrintAsOf } from "../../../../../market-data/quotes/time";
import { instrumentFromTicker } from "../../../../../market-data/request-types";
import { toMarketDataContext } from "../../../../../market-data/selectors";

/** Money prices pad to the currency's minor unit ($337.90, not $337.9), as the ticker view does. */
export function priceFormatOptions(quote: Parameters<typeof quoteFormatOptions>[0] & { currency?: string }, assetCategory?: string) {
  const options = quoteFormatOptions(quote, assetCategory);
  return resolvePriceBasis(options.priceBasis, options.assetCategory) === "per-unit"
    ? { ...options, minimumFractionDigits: currencyPriceMinDigits(quote?.currency) }
    : options;
}

/** A Last as `quote` prints it: money in the quote's currency, and an index level in points, padded to two decimals. */
export function formatListPrice(value: number, quote: CollectionQuote, ticker: TickerRecord): string {
  const options = priceFormatOptions(quote, ticker.metadata.assetCategory);
  const currency = listingCurrency(ticker, quote);
  if (options.priceBasis === "points") return `${formatMarketPrice(value, options)} pts`;
  if (options.assetCategory?.trim().toUpperCase() === "INDEX") return formatMarketPrice(value, { ...options, minimumFractionDigits: 2 });
  return currency ? formatMarketPriceWithCurrency(value, currency, options) : formatMarketPrice(value, options);
}

/**
 * What a collection's Last and Chg show, as the PF and watchlist panes do: the traded price until the
 * regular close, then that close and its move, with a pre-market or after-hours print beside them, measured from that close.
 */
export function collectionQuoteHeadline(quote: CollectionQuote | undefined): {
  headline: ActiveQuoteDisplay | null;
  extended: ExtendedSessionDisplay | null;
} {
  const traded = getActiveQuoteDisplay(quote);
  const headline = traded && Number.isFinite(traded.price) ? headlineQuoteDisplay(traded, quote) : null;
  const extended = headline ? getExtendedSessionDisplay(quote) : null;
  return { headline, extended: extended && Number.isFinite(extended.price) ? extended : null };
}

/** The words a row's move ends with, as `quote` says them; null for a quote with no move. */
export function changeBasisText(quote: CollectionQuote | undefined): string | null {
  const basis = quoteChangeBasis(quote);
  return basis ? changeBasisLabel(basis, Date.now(), "en") : null;
}

/** The extended print as export fields: all null without one. */
export function extendedQuoteFields(extended: ExtendedSessionDisplay | null) {
  return {
    extendedSession: extended?.session ?? null,
    extendedPrice: extended?.price ?? null,
    extendedChange: extended?.change ?? null,
    extendedChangePercent: extended?.changePercent ?? null,
  };
}

/**
 * The listing a row is (SAN:EPA, as the Ticker column names it) and its company, as export fields:
 * the name its quote gives now, as `quote` names it, else the one it was saved with.
 */
export function listingColumns(ticker: TickerRecord, quote: CollectionQuote | undefined) {
  return { listing: listingLabel(ticker), name: currentListingName(ticker, quote) };
}

/** The Chg column's move as export fields: from the close the headline price is measured against. */
export function quoteMoveColumns(headline: ActiveQuoteDisplay | null) {
  const known = (value: number | undefined) => value != null && Number.isFinite(value) ? value : null;
  return { quoteChange: known(headline?.change), quoteChangePercent: known(headline?.changePercent) };
}

/** The extended sessions among the rows' prints, in the order their columns go. */
export function extendedSessionsOf(sessions: Iterable<ExtendedSession | null | undefined>): ExtendedSession[] {
  const present = new Set(sessions);
  return (["PRE", "POST", "OVERNIGHT"] as const).filter((session) => present.has(session));
}

/** A portfolio or watchlist named by its id or its name, either in any case. */
export type CollectionMatch =
  | { kind: "portfolio"; id: string; name: string; portfolio: Portfolio }
  | { kind: "watchlist"; id: string; name: string };

export type CollectionQuote = Awaited<ReturnType<DataProvider["getQuote"]>>;

/** Listings of a watchlist quoted in one request: as many as a signed-out caller's batch may read. */
export const QUOTE_BATCH_SIZE = 100;

/**
 * Current quotes for a collection's tickers, keyed by symbol. A portfolio
 * quotes each holding's own contract; a failed quote leaves its ticker out so
 * the rest still values. A watchlist's tickers, which name no contract, are
 * asked in batch requests where the source takes them: a list of two hundred
 * names is a couple of requests, not two hundred at once.
 */
export async function loadCollectionQuotes(
  tickers: readonly TickerRecord[],
  collection: Pick<CollectionMatch, "kind" | "id">,
  dataProvider: Pick<DataProvider, "getQuote"> & Partial<Pick<DataProvider, "getQuotesBatch">>,
  /** The report prints what the day's move is from (`Day's move ... vs Thu 22 Oct close`). */
  { datesChangeBasis = false }: { datesChangeBasis?: boolean } = {},
): Promise<Map<string, CollectionQuote>> {
  const isPortfolio = collection.kind === "portfolio";
  const quotes = new Map<string, CollectionQuote>();
  const keep = (ticker: TickerRecord, quote: CollectionQuote) => {
    if (!isPortfolio || portfolioQuote(ticker, quote, collection.id)) quotes.set(ticker.metadata.ticker, quote);
  };
  const failed = logFailure("portfolio-list.cli.render", "Load collection quote failed");
  const quoteOne = async (ticker: TickerRecord) => {
    try {
      const instrument = isPortfolio ? instrumentFromTicker(ticker, ticker.metadata.ticker, { portfolioId: collection.id }) : null;
      if (isPortfolio && !instrument) return;
      const context = instrument ? toMarketDataContext(instrument) : undefined;
      const quote = await dataProvider.getQuote(ticker.metadata.ticker, ticker.metadata.exchange,
        datesChangeBasis ? { ...context, datesChangeBasis } : context);
      keep(ticker, quote);
    } catch (error) {
      // A partial quote failure leaves the rest of the table rendering.
      failed(error);
    }
  };
  const batch = !isPortfolio && tickers.length > 1 ? dataProvider.getQuotesBatch : undefined;
  if (!batch) {
    await Promise.all(tickers.map(quoteOne));
    return quotes;
  }
  const targets = tickers.map((ticker) => ({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange ?? "", surface: "watchlist" as const }));
  // A hundred listings a request, as many as the service reads in one for a signed-out caller.
  const results = (await Promise.all(chunked(targets, QUOTE_BATCH_SIZE).map((chunk) =>
    batch.call(dataProvider, chunk, datesChangeBasis ? { datesChangeBasis } : undefined).catch((error: unknown) => {
      failed(error);
      return [];
    })))).flat();
  // A batch that failed, or left a ticker without a quote or a reason, asks those one at a time.
  // Each answer by the listing it names, never by its place: a source may answer in another order.
  const key = (target: { symbol: string; exchange?: string }) => `${target.symbol.toUpperCase()}|${(target.exchange ?? "").toUpperCase()}`;
  const answered = new Map(results.map((result) => [result.target, result] as const));
  const byListing = new Map(results.map((result) => [key(result.target), result] as const));
  const retry: TickerRecord[] = [];
  tickers.forEach((ticker, index) => {
    const target = targets[index]!;
    const result = answered.get(target) ?? byListing.get(key(target));
    if (result?.quote) keep(ticker, result.quote);
    else if (result?.error) failed(result.error);
    else retry.push(ticker);
  });
  await Promise.all(retry.map(quoteOne));
  return quotes;
}

export const NOT_AVAILABLE = "n/a";

/**
 * What a table row calls a listing: SAN:EPA or SAN:NYSE, as the add, remove and
 * target messages name it, not the key it is stored under (SAN, SAN:XNYS),
 * which leaves two listings of one symbol looking alike. JSON and CSV keep the
 * stored key in `symbol`.
 */
export function listingLabel(ticker: TickerRecord): string {
  return savedListingName(portfolioDisplayTicker(ticker)).key;
}

/**
 * One cell per extended column: the print, its move from the close and when
 * it was observed, as `quote` prints it (`$70.60 +1.35% Sat 00:34 UTC`; Last
 * is the close, dated at the close), or blank.
 */
export function extendedCells(
  sessions: readonly ExtendedSession[],
  extended: ExtendedSessionDisplay | null,
  quote: CollectionQuote | undefined,
  ticker: TickerRecord,
): string[] {
  return sessions.map((session) => {
    if (extended?.session !== session || !quote) return "";
    const time = formatExtendedPrintAsOf(quote);
    return [`${formatListPrice(extended.price, quote, ticker)}${extended.mark ? " mid" : ""}`,
      colorBySign(formatPercentRaw(extended.changePercent), extended.change), ...time ? [cliStyles.muted(time)] : []].join(" ");
  });
}

/**
 * The export field that dates a row's extended print (`extendedUpdatedAt`,
 * epoch ms as `quoteAsOf` is), written after every other column so no column
 * an earlier export had moves: `quoteAsOf` dates Last, the close once the
 * session is over, and the print is later.
 */
export const EXTENDED_TIME_APPENDED_KEYS = ["extendedUpdatedAt"] as const;

export function extendedTimeField(extended: ExtendedSessionDisplay | null, quote: CollectionQuote | undefined): { extendedUpdatedAt: number | null } {
  return { extendedUpdatedAt: extended && quote ? extendedPrintTime(quote) : null };
}
