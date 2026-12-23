import { logFailure } from "../../../../../utils/log-failure";
import { quoteFreshnessFields } from "../../../shared/report-freshness";
import {
  exchangeShortName,
  quoteHeadlineTime,
  type ActiveQuoteDisplay,
  type ExtendedSessionDisplay,
} from "../../../../../market-data/market/status";
import type { DataProvider } from "../../../../../types/data-provider";
import type { TickerRecord } from "../../../../../types/ticker";
import type { TickerFinancials } from "../../../../../types/financials";
import type { TickerInstrumentKind } from "../../../../../types/instrument";
import { resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import { perpetualListing } from "../../../../../tickers/perpetual-listing";
import { loadPerpetualMarket } from "../../../../../sources/gloomberb-cloud/perpetuals";
import { listedMarketCapitalization, selectMarketCapitalization } from "../../../../../utils/market-capitalization";
import { chunked, LIST_FINANCIALS_CONCURRENCY, mapWithConcurrency } from "../../../../../utils/concurrency";
import { liveMarketCapitalization } from "../../../../../market-data/quotes/live-valuation";
import { reportedQuoteVolume } from "../../../../../market-data/market/index-level";
import { isYieldIndexSymbol } from "../../../../../tickers/index-roots";
import { toBasisPoints } from "../../../../../utils/basis-points";
import { watchlistMemberSymbol } from "../../../../../portfolio/collection-name";
import { lastTradeDate } from "../../../../../tickers/listing-fate";
import { type CollectionQuote, collectionQuoteHeadline, listingColumns, changeBasisText, extendedQuoteFields, extendedTimeField, listingLabel } from "./collection-quotes";
import { quotePriceKindField } from "./valuation-basis";

/** One watchlist row: the quote as the table shows it, the market cap in the base currency, and the `--json` and `--csv` row. */
export interface WatchlistRowValue {
  ticker: TickerRecord;
  quote: CollectionQuote | undefined;
  headline: ActiveQuoteDisplay | null;
  extended: ExtendedSessionDisplay | null;
  kind: TickerInstrumentKind;
  /** The Exchange column: the quote's venue, else the saved one. */
  venue: string | null;
  marketCap: number | null;
  /** A perpetual market's funding per eight hours, as a fraction; null when its market cannot be read, undefined for any other row. */
  funding: number | null | undefined;
  /** Whether the quote is stale, as the closing line counts it. */
  stale: boolean;
  /** The exchange-local date of the quote's last trade. */
  lastTrade: string | null;
  row: Record<string, unknown>;
}

/** Financials requested at once, the most the app asks for at a time. */
export const FINANCIALS_BATCH_SIZE = 64;

/**
 * The financials of the listings whose quote carries no market cap, and of
 * every share, through the same batched request the watchlist pane makes. A
 * lightweight quote, as US listings are served, leaves the capitalization to
 * the fundamentals, and a share's share count prices it at its quote.
 */
export async function loadMarketCapFinancials(
  tickers: readonly TickerRecord[],
  quotes: ReadonlyMap<string, CollectionQuote>,
  dataProvider: Pick<DataProvider, "getTickerFinancials" | "getTickerFinancialsBatch">,
): Promise<Map<string, TickerFinancials>> {
  // A share's cap comes at the price beside it (liveMarketCapitalization), on the share count `ticker` shows: the
  // cap a quote carries was measured at another price (BA:LSE's 60.77B GBP beside the 60.96B its close makes).
  const needed = tickers.filter((ticker) => {
    const quote = quotes.get(ticker.metadata.ticker);
    return !selectMarketCapitalization(quote, undefined) || quote?.instrumentType === "EQUITY";
  });
  const financials = new Map<string, TickerFinancials>();
  if (needed.length === 0) return financials;
  const targets = needed.map((ticker) => ({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange }));
  if (dataProvider.getTickerFinancialsBatch) {
    await Promise.all(chunked(targets, FINANCIALS_BATCH_SIZE).map(async (batch) => {
      const results = await dataProvider.getTickerFinancialsBatch!(batch).catch(logFailure("portfolio-list.cli.render", "Load market cap financials batch failed", []));
      batch.forEach((target, index) => {
        const value = (results.find((result) => result.target === target) ?? results[index])?.financials;
        if (value) financials.set(target.symbol, value);
      });
    }));
    return financials;
  }
  await mapWithConcurrency(targets, LIST_FINANCIALS_CONCURRENCY, async (target) => {
    const value = await dataProvider.getTickerFinancials(target.symbol, target.exchange).catch(logFailure("portfolio-list.cli.render", "Load market cap financials failed", null));
    if (value) financials.set(target.symbol, value);
  });
  return financials;
}

/** Perpetual markets read at once, the most the app asks for at a time. */
export const PERPETUAL_CONCURRENCY = 8;

/**
 * The funding per eight hours of each perpetual market in a list, by ticker, as `quote` reads it: null for a market
 * that cannot be read. A list without perpetual markets reads nothing.
 */
export async function loadPerpetualFunding(tickers: readonly TickerRecord[]): Promise<Map<string, number | null>> {
  const markets = tickers.flatMap((ticker) => {
    const listing = perpetualListing(ticker.metadata.ticker, ticker.metadata.exchange);
    return listing ? [{ symbol: ticker.metadata.ticker, listing }] : [];
  });
  const funding = new Map<string, number | null>();
  await mapWithConcurrency(markets, PERPETUAL_CONCURRENCY, async ({ symbol, listing }) => {
    funding.set(symbol, await loadPerpetualMarket(listing).then((market) => market?.row.fundingRate8h ?? null, logFailure("portfolio-list.cli.render", "Load perpetual funding failed", null)));
  });
  return funding;
}

/** Watchlist rows as `watchlist show` prints them, with the market cap the watchlist pane shows. */
export async function valueWatchlistRows({
  tickers,
  quotes,
  dataProvider,
  currency,
  toBase,
}: {
  tickers: readonly TickerRecord[];
  quotes: ReadonlyMap<string, CollectionQuote>;
  dataProvider: Pick<DataProvider, "getTickerFinancials" | "getTickerFinancialsBatch">;
  currency: string;
  toBase: ((value: number, fromCurrency: string) => Promise<number>) & { usdRate?: (currency: string) => Promise<unknown> };
}): Promise<WatchlistRowValue[]> {
  // Every currency's rate asked at once, beside the financials, not one after another as the rows reach a new
  // one: a list across five currencies waited a second and more for them.
  const warmRates = (codes: readonly string[]) => toBase.usdRate ? Promise.all([...new Set(codes)].map((code) => toBase.usdRate!(code))) : null;
  const [financials, perpetualFunding] = await Promise.all([
    loadMarketCapFinancials(tickers, quotes, dataProvider),
    loadPerpetualFunding(tickers),
    warmRates([currency, ...[...quotes.values()].flatMap((quote) => quote?.currency ? [quote.currency] : [])]),
  ]);
  const known = (value: number | null | undefined): number | null => value != null && Number.isFinite(value) ? value : null;
  // The export carries funding on the table's terms: only for a list that holds perpetual markets.
  const hasPerpetuals = perpetualFunding.size > 0;
  const hasYields = tickers.some((ticker) => isYieldIndexSymbol(ticker.metadata.ticker));
  const caps = tickers.map((ticker) => {
    const quote = quotes.get(ticker.metadata.ticker);
    const snapshot = financials.get(ticker.metadata.ticker);
    return liveMarketCapitalization(quote, snapshot?.fundamentals) ?? liveMarketCapitalization(snapshot?.quote, snapshot?.fundamentals);
  });
  await warmRates(caps.flatMap((cap) => cap ? [cap.currency] : []));
  const values: WatchlistRowValue[] = [];
  for (const [index, ticker] of tickers.entries()) {
    const symbol = ticker.metadata.ticker;
    const quote = quotes.get(symbol);
    const snapshot = financials.get(symbol);
    const { headline, extended } = collectionQuoteHeadline(quote);
    const cap = caps[index];
    const marketCap = cap ? listedMarketCapitalization(known(await toBase(cap.value, cap.currency))) : null;
    const kind = resolveTickerInstrumentKind(ticker, { quote: quote ?? snapshot?.quote });
    const venue = exchangeShortName(quote?.tradingExchangeName || quote?.exchangeName, quote?.fullExchangeName) || ticker.metadata.exchange || null;
    const funding = perpetualFunding.get(symbol);
    const stale = quoteFreshnessFields(quote).stale === true;
    const lastTrade = quote ? lastTradeDate(quote) : null;
    const yieldIndex = isYieldIndexSymbol(symbol);
    values.push({
      ticker, quote, headline, extended, kind, venue, marketCap, funding, stale, lastTrade,
      row: {
        // A listing abroad by its venue (ASML:AMS, 2330:TWSE), so a join on the export never meets the US line.
        symbol: watchlistMemberSymbol(ticker.metadata),
        ...listingColumns(ticker, quote),
        exchange: venue,
        kind,
        currency: quote?.currency || ticker.metadata.currency || null,
        price: known(headline?.price),
        change: known(headline?.change),
        changePercent: known(headline?.changePercent),
        // What the move is measured from, as `quote` and QQ say it (`vs Thu 3 Dec close`, `since 00:00 UTC`).
        changeBasis: headline ? changeBasisText(quote) : null,
        // A yield moves in basis points, as `quote` and QQ give it: a column a list earns by holding one.
        ...hasYields ? { changeBasisPoints: yieldIndex && known(headline?.change) != null ? toBasisPoints(headline!.change!, 1) : null } : {},
        ...extendedQuoteFields(extended),
        // An index's or a pair's 0 is volume nobody counts: blank, as `quote` leaves it.
        volume: reportedQuoteVolume(quote),
        ...hasPerpetuals ? { fundingRate8h: known(funding) } : {},
        marketCap,
        marketCapCurrency: marketCap == null ? null : currency,
        // When the price shown was observed, as `quote` dates it, in epoch ms; an export's as_of gives it in ISO.
        quoteAsOf: quote ? known(quoteHeadlineTime(quote)) : null,
        // A stale quote (as the source line counts it) and the exchange-local date it last traded.
        stale,
        lastTradeDate: lastTrade,
        // Only at a nominal price: `quoteAsOf` is the last print, older than the session that price is for.
        ...quotePriceKindField(quote),
        // A listing that no longer trades: its status and last session.
        ...quote?.delisting ? { delisting: quote.delisting } : {},
        ...extendedTimeField(extended, quote),
      },
    });
  }
  return values;
}

/** Kinds of listing that have no market cap at all, as a note names them. */
export const NO_MARKET_CAP: Partial<Record<TickerInstrumentKind, string>> = {
  fund: "funds",
  index: "indices",
  currency: "currencies",
  future: "futures",
  perpetual: "perpetuals",
  prediction: "prediction markets",
  option: "options",
  bond: "bonds",
};

export const NOTE_NAMES = 10;

export function namedList(labels: readonly string[]): string {
  const more = labels.length - NOTE_NAMES;
  return `${labels.slice(0, NOTE_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Why a Mkt Cap cell is blank: funds and indices have none; a company or coin whose figure did not come is unavailable. */
export function marketCapNotes(rows: readonly WatchlistRowValue[]): string[] {
  const blank = rows.filter((row) => row.marketCap == null);
  const notes: string[] = [];
  const byKind = new Map<string, string[]>();
  for (const row of blank) {
    const group = NO_MARKET_CAP[row.kind] ?? "";
    byKind.set(group, [...byKind.get(group) ?? [], listingLabel(row.ticker)]);
  }
  for (const [group, labels] of byKind) {
    if (group) notes.push(`No market cap for ${group}: ${namedList(labels)}.`);
  }
  const unavailable = byKind.get("");
  if (unavailable?.length) notes.push(`Market cap unavailable for ${namedList(unavailable)}.`);
  return notes;
}
