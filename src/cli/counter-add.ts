import { isQuoteStaleForCurrentSession } from "../market-data/quotes/freshness";
import { tf } from "../i18n";
import { equityListingKey } from "../tickers/search/mainland-names";
import { classifyInstrumentKind } from "../tickers/search/ranking";
import { readListingNames } from "../tickers/search/listing-names";
import { readListingQuote } from "../tickers/collection-listings";
import type { DataProvider } from "../types/data-provider";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange } from "../utils/exchanges";
import { foldTypedText } from "../utils/typed-text";
import { StagedTickerRepository, type TickerSource } from "./staged-tickers";
import { resolveCliTicker, type CliTickerResolution } from "./ticker-resolution";

export function matchesCounter(ticker: TickerRecord, key: string): boolean {
  const { metadata } = ticker;
  return canonicalExchange(metadata.exchange) === "HKEX" && metadata.currency === "CNY"
    && equityListingKey(metadata.ticker, metadata.exchange) === key
    && (!metadata.assetCategory || classifyInstrumentKind(metadata.assetCategory) === "equity")
    && !metadata.broker_contracts?.some((contract) =>
      (contract.primaryExchange && canonicalExchange(contract.primaryExchange) !== "HKEX")
      || (contract.currency && contract.currency !== "CNY"));
}

/** Some providers publish an explicit RMB name as an alias of the HKD counter.
 * Resolve only the directory's exact listing. Keep lookup writes private until membership is saved. */
export async function resolveCounterAdd(
  input: string, store: TickerSource, dataProvider: DataProvider, exchange?: string,
): Promise<CliTickerResolution> {
  const failure = {
    input,
    error: new Error(tf("Could not verify the HKEX RMB counter for {symbol}. Enter its code and exchange.", { symbol: input })),
  };
  if (exchange && canonicalExchange(exchange) !== "HKEX") return failure;
  try {
    const matches = await readListingNames(foldTypedText(input).replace(/\s+/g, ""));
    const line = matches?.listings[0];
    if (!matches?.exact || matches.listings.length !== 1 || line?.exchange !== "HKEX" || line.currency !== "CNY") return failure;
    const quote = await readListingQuote(dataProvider, line.code, line.exchange);
    if (!quote || canonicalExchange(quote.listingExchangeName || quote.exchangeName) !== line.exchange
      || equityListingKey(quote.symbol, line.exchange) !== line.key || quote.currency !== line.currency
      || !/^(STK|STOCK|EQUITY|COMMON STOCK)$/i.test(quote.instrumentType ?? "")
      || isQuoteStaleForCurrentSession(quote) || quote.delisting || !Number.isFinite(quote.price) || quote.price <= 0
      || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0) return failure;

    const tickers = await store.loadAllTickers();
    if (tickers.some(({ metadata }) => metadata.ticker === line.code && !metadata.exchange)) return failure;
    const saved = tickers.filter(({ metadata }) =>
      equityListingKey(metadata.ticker, metadata.exchange) === line.key);
    if (saved.length > 1 || (saved[0] && !matchesCounter(saved[0], line.key))) return failure;
    // A mismatched provider result must never reach the caller's pending writes.
    const staged = new StagedTickerRepository(store);
    const resolved = await resolveCliTicker(line.key, staged, dataProvider, undefined, { refreshName: false });
    if (!matchesCounter(resolved.ticker, line.key) || resolved.ended || resolved.noQuote || resolved.unchecked) return failure;
    return { ...resolved, input, ticker: saved[0] ?? resolved.ticker, readAs: input + " → " + line.key };
  } catch (error) {
    return { input, error: error instanceof Error ? error : failure.error };
  }
}
