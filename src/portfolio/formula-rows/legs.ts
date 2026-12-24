import { resolvedListingKey } from "../../sources/listing-symbols";
import { kindFromListingSyntax } from "../../tickers/instrument-kind";
import type { PricePoint, TickerFinancials } from "../../types/financials";
import type { TickerRecord, WatchlistFormula, WatchlistFormulaLeg } from "../../types/ticker";
import { canonicalExchange, isUsListingExchange } from "../../utils/exchanges";
import { legKey } from "./spec";
import type { FormulaLegData } from "./value";

/** A record a leg's quote is read by when nothing saved is its listing. It is never saved, nor a row of any list. */
function transientRecord(symbol: string, exchange: string): TickerRecord {
  return { metadata: { ticker: symbol, exchange, currency: "", name: "", portfolios: [], watchlists: [], positions: [], broker_contracts: [], custom: {}, tags: [] } };
}

/**
 * The record each leg's quote and history are read by, by the leg's key: the saved row of the same listing, so a leg that
 * is on the list too shares that row's subscription, else one of its own.
 */
export function formulaLegRecords(formulas: Iterable<WatchlistFormula>, saved: ReadonlyMap<string, TickerRecord>): Map<string, TickerRecord> {
  const records = new Map<string, TickerRecord>();
  for (const leg of [...formulas].flatMap(({ legs }) => legs)) {
    const key = legKey(leg);
    if (records.has(key)) continue;
    const listing = resolvedListingKey(leg.symbol, leg.exchange);
    const isListing = (ticker: TickerRecord | undefined) => !!ticker && resolvedListingKey(ticker.metadata.ticker, ticker.metadata.exchange) === listing;
    const row = [leg.symbol, key, listing].map((symbol) => saved.get(symbol)).find(isListing);
    // As the listing would be saved: a US one, a coin or a future bare, any other with its venue, as is one whose symbol another listing has.
    const bare = !leg.exchange || (!saved.has(leg.symbol) && (isUsListingExchange(leg.exchange) || !!kindFromListingSyntax(leg.symbol, leg.exchange)));
    records.set(key, row ?? transientRecord(bare ? leg.symbol : `${leg.symbol}:${canonicalExchange(leg.exchange)}`, leg.exchange));
  }
  return records;
}

/** What a formula's legs have loaded, in their order. */
export function formulaLegData(
  legs: readonly WatchlistFormulaLeg[],
  records: ReadonlyMap<string, TickerRecord>,
  financials: { get(symbol: string): TickerFinancials | undefined },
  priceUnits: ReadonlyMap<string, string | null>,
  /** Daily bars by the record's symbol, for the legs that need them (`legsNeedingCloses`). */
  closes?: ReadonlyMap<string, readonly PricePoint[]>,
): FormulaLegData[] {
  return legs.map((leg) => {
    const symbol = records.get(legKey(leg))?.metadata.ticker;
    return { financials: symbol ? financials.get(symbol) : undefined, priceUnit: priceUnits.get(legKey(leg)) ?? null, closes: symbol ? closes?.get(symbol) : undefined };
  });
}
