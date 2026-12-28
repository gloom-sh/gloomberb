import { heldCurrencyUnit, isStablecoinCurrency } from "../../../../../utils/currency-units";
import { isIndexLevel } from "../../../../../market-data/market/index-level";
import { createRowValueCache } from "../../../../../components/ui/row-value-cache";
import { PRICE_SPARKLINE_COLUMN_ID } from "../../../../../components/price-sparkline/view";
import type { AppConfig, ColumnConfig } from "../../../../../types/config";
import type { TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { selectMarketCapitalization } from "../../../../../utils/market-capitalization";
import type { CollectionSortPreference } from "../../../../../state/app/context";
import { isQuoteStaleForCurrentSession } from "../../../../../market-data/quotes/freshness";
import { instrumentFromTicker, type TickerInstrumentOptions } from "../../../../../market-data/request-types";
import { resolveQuoteAgeTimestamp } from "../../../../../market-data/quotes/time";
import { compareSortValues } from "../../../../../utils/sort-values";
import { isOptionTicker } from "../../../../../portfolio/position-metrics";
import { portfolioDisplayTicker } from "../../../../../portfolio/display-ticker";
import { formulaSortValue } from "../../../../../portfolio/formula-rows/cells";
import { formulaRowOf } from "../../../../../portfolio/formula-rows/row";
import { orderWatchlistItems } from "../../../../../portfolio/watchlist-order";
import { getSortValue, type ColumnContext } from "../metrics";
import { objectVersion } from "../../../../../utils/object-version";
import { columnContextVersion } from "../cell-version";
import type { ResolvedPortfolioAccountState } from "../summary";

export const VISIBLE_QUOTE_REFRESH_COOLDOWN_MS = 15_000;
const VISIBLE_QUOTE_STREAM_MAX_AGE_MS = 15_000;
export const VISIBLE_QUOTE_STREAM_WATCHDOG_MS = 5_000;
export const VISIBLE_SNAPSHOT_REFRESH_COOLDOWN_MS = 5 * 60_000;
export const VISIBLE_FINANCIAL_WARMUP_DELAY_MS = 350;
/** A warmup batch whose rows keep changing is sent at the latest this long after it was first scheduled. */
export const VISIBLE_FINANCIAL_WARMUP_MAX_WAIT_MS = 1_000;
/**
 * Visible rows whose financials are missing go out as one batch, up to what the service takes in one
 * request (100 targets).
 */
const VISIBLE_SNAPSHOT_WARMUP_BATCH_LIMIT = 100;
/** A row on a broker contract is read from the broker one request at a time, so those still trickle in. */
const VISIBLE_BROKER_SNAPSHOT_WARMUP_BATCH_LIMIT = 3;
export const SORT_QUOTE_WARMUP_BATCH_LIMIT = 64;

const STREAM_OVERSCAN_ROWS = 6;
const QUOTE_SORT_COLUMN_IDS = new Set([
  "price",
  "change",
  "change_pct",
  "volume",
  "dollar_volume",
  "range_52w",
  "market_cap",
  "latency",
  "as_of",
  "ext_hours",
  "mkt_value",
  "weight",
  "drift",
  "trade",
  "trade_value",
  "day_pnl",
  "pnl",
  "pnl_pct",
  "mark_delta",
]);
const FUNDAMENTAL_COLUMN_IDS = new Set(["pe", "forward_pe", "dividend_yield"]);
const PROFILE_COLUMN_IDS = new Set(["sector", "industry"]);
const sortValueCache = createRowValueCache<string, ReturnType<typeof getSortValue>>(5000);

export interface VisibleWarmupRequirements {
  fundamentals: boolean;
  profile: boolean;
  priceHistory: boolean;
}

export function resolveVisibleWarmupRequirements(columns: ColumnConfig[]): VisibleWarmupRequirements {
  return {
    fundamentals: columns.some((column) => FUNDAMENTAL_COLUMN_IDS.has(column.id)),
    profile: columns.some((column) => PROFILE_COLUMN_IDS.has(column.id)),
    priceHistory: columns.some((column) => column.id === PRICE_SPARKLINE_COLUMN_ID),
  };
}

export function visibleWarmupKey(kind: "quote" | "snapshot", ticker: TickerRecord): string {
  return `${kind}:${ticker.metadata.ticker}:${ticker.metadata.exchange ?? ""}`;
}

export function needsVisibleQuoteWarmup(financials: TickerFinancials | undefined, now = Date.now()): boolean {
  return !financials?.quote || isQuoteStaleForCurrentSession(financials.quote, now);
}

export function needsVisibleQuoteWatchdogRefresh(
  financials: TickerFinancials | undefined,
  now = Date.now(),
  maxAgeMs = VISIBLE_QUOTE_STREAM_MAX_AGE_MS,
): boolean {
  if (needsVisibleQuoteWarmup(financials, now)) return true;
  const quoteTimestamp = resolveQuoteAgeTimestamp(financials?.quote, now);
  return quoteTimestamp == null || now - quoteTimestamp >= maxAgeMs;
}

/**
 * How a row whose quote needs warming is refreshed now, or null while it waits.
 * A quote sort warms with the snapshot, which carries the change baseline, but
 * a quote can stay missing or stale for good (an index without a feed, a
 * listing that has not traded this session). Such a row gets one snapshot per
 * snapshot cooldown and quote refreshes in between, never its full financials
 * every quote cooldown.
 */
export function selectQuoteWarmupRoute(
  attempts: { quoteAt?: number; snapshotAt?: number },
  withSnapshot: boolean,
  now = Date.now(),
): "snapshot" | "quote" | null {
  if (withSnapshot && now - (attempts.snapshotAt ?? 0) >= VISIBLE_SNAPSHOT_REFRESH_COOLDOWN_MS) return "snapshot";
  return now - (attempts.quoteAt ?? 0) >= VISIBLE_QUOTE_REFRESH_COOLDOWN_MS ? "quote" : null;
}

export function needsVisibleSnapshotWarmup(
  ticker: TickerRecord,
  financials: TickerFinancials | undefined,
  requirements: VisibleWarmupRequirements,
): boolean {
  if (isOptionTicker(ticker)) return false;
  if (!financials?.quote) return false;
  if (requirements.fundamentals && Object.keys(financials.fundamentals ?? {}).length === 0) return true;
  if (requirements.profile && !financials.profile) return true;
  return requirements.priceHistory && financials.priceHistory.length === 0;
}

/** The rows the next visible warmup asks the financials batch for: the batch limit, with broker rows kept to a few. */
export function selectVisibleSnapshotBatch(
  queue: readonly TickerRecord[],
  instrumentOptions: TickerInstrumentOptions,
): TickerRecord[] {
  const batch: TickerRecord[] = [];
  let providerRows = 0;
  let brokerRows = 0;
  for (const ticker of queue) {
    if (instrumentFromTicker(ticker, ticker.metadata.ticker, instrumentOptions)?.brokerId) {
      if (brokerRows >= VISIBLE_BROKER_SNAPSHOT_WARMUP_BATCH_LIMIT) continue;
      brokerRows += 1;
    } else {
      if (providerRows >= VISIBLE_SNAPSHOT_WARMUP_BATCH_LIMIT) continue;
      providerRows += 1;
    }
    batch.push(ticker);
  }
  return batch;
}

export function selectStreamTickers(
  tickers: TickerRecord[],
  visibleRange: { start: number; end: number },
  selectedSymbol?: string | null,
) {
  const start = Math.max(0, visibleRange.start - STREAM_OVERSCAN_ROWS);
  const end = Math.min(tickers.length, visibleRange.end + STREAM_OVERSCAN_ROWS);
  const visible = tickers.slice(start, end);
  if (!selectedSymbol || visible.some((ticker) => ticker.metadata.ticker === selectedSymbol)) {
    return visible;
  }
  const selectedTicker = tickers.find((ticker) => ticker.metadata.ticker === selectedSymbol);
  return selectedTicker ? [...visible, selectedTicker] : visible;
}

export function sortPreferenceUsesQuote(sortPreference: CollectionSortPreference): boolean {
  return !!sortPreference.columnId && QUOTE_SORT_COLUMN_IDS.has(sortPreference.columnId);
}

export function selectQuoteWarmupTickers(
  sortedTickers: TickerRecord[],
  visibleRange: { start: number; end: number },
  financialsMap: Map<string, TickerFinancials>,
  sortPreference: CollectionSortPreference,
  now = Date.now(),
  hiddenLimit = SORT_QUOTE_WARMUP_BATCH_LIMIT,
): TickerRecord[] {
  const visible = sortedTickers.slice(visibleRange.start, visibleRange.end);
  if (!sortPreferenceUsesQuote(sortPreference)) {
    return visible;
  }

  const seen = new Set(visible.map((ticker) => ticker.metadata.ticker));
  const hidden: TickerRecord[] = [];
  for (const ticker of sortedTickers) {
    if (seen.has(ticker.metadata.ticker)) continue;
    if (!needsVisibleQuoteWarmup(financialsMap.get(ticker.metadata.ticker), now)) continue;
    hidden.push(ticker);
    seen.add(ticker.metadata.ticker);
    if (hidden.length >= hiddenLimit) break;
  }
  return [...visible, ...hidden];
}

export function buildTrackedCurrencies(
  tickers: TickerRecord[],
  financialsMap: Map<string, TickerFinancials>,
  accountState: ResolvedPortfolioAccountState | null,
  baseCurrency: string,
  /** The currencies of cash entered by hand. */
  cashCurrencies?: readonly (string | null | undefined)[],
): string[] {
  const currencies = new Set<string>([baseCurrency]);
  if (accountState?.account.currency) currencies.add(accountState.account.currency);
  for (const currency of cashCurrencies ?? []) if (currency) currencies.add(currency);

  for (const ticker of tickers) {
    if (ticker.metadata.currency) {
      currencies.add(ticker.metadata.currency);
    }
    for (const position of ticker.metadata.positions) {
      if (position.currency) {
        currencies.add(position.currency);
      }
    }
    const financials = financialsMap.get(ticker.metadata.ticker);
    if (financials?.quote?.currency) {
      currencies.add(financials.quote.currency);
    }
    const cap = selectMarketCapitalization(financials?.quote, financials?.fundamentals);
    if (cap) currencies.add(cap.currency);
  }

  for (const balance of accountState?.visibleCashBalances ?? []) {
    if (balance.currency) {
      currencies.add(balance.currency);
    }
    if (balance.baseCurrency) {
      currencies.add(balance.baseCurrency);
    }
  }

  // A stablecoin has no rate to ask for: its rows keep their own currency, and a holding in one says its value
  // is unavailable rather than the whole list reporting FX as down.
  return [...currencies].filter((currency) => !isStablecoinCurrency(currency));
}

/**
 * Whether a row is priced in another currency than the collection's totals
 * (RY in CAD beside JNJ in USD, or a US stock in a CAD portfolio), so its
 * prices need their currency beside them. Pence and cents count as their
 * currency, whose sign the price already carries; an index has none.
 */
export function holdsOtherCurrencies(
  tickers: readonly TickerRecord[],
  financialsMap: ReadonlyMap<string, TickerFinancials>,
  totalsCurrency: string,
): boolean {
  const totals = heldCurrencyUnit(totalsCurrency).currency;
  return tickers.some((ticker) => {
    const quote = financialsMap.get(ticker.metadata.ticker)?.quote;
    if (isIndexLevel(quote?.instrumentType || ticker.metadata.assetCategory)) return false;
    const currency = heldCurrencyUnit(ticker.metadata.positions.find((position) => position.currency)?.currency
      || quote?.currency || ticker.metadata.currency).currency;
    return !!currency && currency !== totals;
  });
}

export function getCollectionTypeFromConfig(config: AppConfig, collectionId: string | null): "portfolio" | "watchlist" | null {
  if (!collectionId) return null;
  if (config.portfolios.some((portfolio) => portfolio.id === collectionId)) return "portfolio";
  if (config.watchlists.some((watchlist) => watchlist.id === collectionId)) return "watchlist";
  return null;
}

export function getCollectionTickersFromConfig(
  config: AppConfig,
  tickersBySymbol: Map<string, TickerRecord>,
  collectionId: string | null,
): TickerRecord[] {
  if (!collectionId) return [];
  const isPortfolio = config.portfolios.some((portfolio) => portfolio.id === collectionId);
  const watchlist = isPortfolio ? undefined : config.watchlists.find((entry) => entry.id === collectionId);
  if (!isPortfolio && !watchlist) return [];
  const tickers = [...tickersBySymbol.values()]
    .filter((ticker) => (
      isPortfolio
        ? ticker.metadata.portfolios.includes(collectionId)
        : ticker.metadata.watchlists.includes(collectionId)
    ))
    .map(portfolioDisplayTicker)
    .sort((left, right) => left.metadata.ticker.localeCompare(right.metadata.ticker));
  // Alphabetical, unless the user put the watchlist in an order of their own.
  return orderWatchlistItems(watchlist, tickers, (ticker) => ticker.metadata.ticker);
}

export interface SortedTickers {
  tickers: TickerRecord[];
  /** The rows that have a figure in the sort column; the rest sit last, in their listed order. */
  valued: Set<string>;
}

export function sortTickers(
  tickers: TickerRecord[],
  financialsMap: Map<string, TickerFinancials>,
  sortPreference: CollectionSortPreference,
  columnContext: ColumnContext,
  columns: ColumnConfig[],
): SortedTickers {
  const valued = new Set<string>();
  if (!sortPreference.columnId) return { tickers, valued };

  const sortColumn = columns.find((column) => column.id === sortPreference.columnId);
  if (!sortColumn) return { tickers, valued };
  const sortContextVersion = `${sortColumn.id}|${columnContextVersion(sortColumn.id, columnContext)}`;
  const sortValues = new Map<string, ReturnType<typeof getSortValue>>();
  for (const ticker of tickers) {
    const financials = financialsMap.get(ticker.metadata.ticker);
    // Ticker records and financials are replaced, never mutated, so their
    // identities version a row without walking its positions on every tick.
    const version = `${sortContextVersion}|${objectVersion(ticker)}|${objectVersion(financials)}`;
    const value = sortValueCache.get(
      `${ticker.metadata.ticker}:${sortColumn.id}`,
      version,
      () => {
        const formula = formulaRowOf(financials);
        return formula ? formulaSortValue(sortColumn, ticker, formula, columnContext) : getSortValue(sortColumn, ticker, financials, columnContext);
      },
    );
    sortValues.set(ticker.metadata.ticker, value);
    if (value != null && !(typeof value === "number" && !Number.isFinite(value))) valued.add(ticker.metadata.ticker);
  }

  const sorted = [...tickers].sort((leftTicker, rightTicker) => {
    const leftValue = sortValues.get(leftTicker.metadata.ticker) ?? null;
    const rightValue = sortValues.get(rightTicker.metadata.ticker) ?? null;

    return compareSortValues(leftValue, rightValue, sortPreference.direction);
  });
  return { tickers: sorted, valued };
}
