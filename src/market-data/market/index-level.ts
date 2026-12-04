import { classifyInstrumentType, isCryptoVenuePerpetual } from "../../tickers/instrument-kind";
import type { PriceBasis } from "../../types/instrument";
import type { MarketState, Quote } from "../../types/financials";
import { isRoundTheClockCoin } from "../../utils/crypto-pair";

/** The unit an index level is in, as a chart's axis and series name it. */
export const INDEX_POINTS_UNIT = "points";

/** What a chart calls an index's volume: the combined volume of its members, which no source gives a unit of its own. */
export const INDEX_MEMBERS_VOLUME_LABEL = "Members' volume";

/** How a report line names that unit: `history` heads an index's bars with it, `ticker` its quote. */
export const INDEX_POINTS_LABEL = "Index points";

/** How an export names it, in `currency_or_unit` and a `unit` field. */
export const INDEX_POINTS_EXPORT_UNIT = "index points";

/** How an export names a Cboe yield index's unit (^TNX at 4.859 is a yield in percent), in `quote` and `history` alike. */
export const YIELD_INDEX_EXPORT_UNIT = "pct";

/**
 * An index level is points, not money: ^GSPC at 7,805.45 or ^VIX at 19.99 has no currency to name,
 * wherever it is shown, though its quote names the currency its members trade in.
 */
export function isIndexLevel(instrumentType: string | null | undefined): boolean {
  return classifyInstrumentType(instrumentType) === "index";
}

/** A bar's volume as an index level reports it. */
export function indexBarVolume(volume: number | null | undefined, instrumentType: string | null | undefined): number | null {
  if (volume == null || !Number.isFinite(volume)) return null;
  return volume === 0 && isIndexLevel(instrumentType) ? null : volume;
}

/** The market state an index level's quote is read in. */
export function indexLevelMarketState(quote: Pick<Quote, "marketState" | "instrumentType" | "postMarketPrice" | "preMarketPrice">): MarketState | undefined {
  const state = quote.marketState;
  if ((state === "POST" || state === "POSTPOST") && isIndexLevel(quote.instrumentType) && !(quote.postMarketPrice != null && quote.postMarketPrice > 0)) {
    return "CLOSED";
  }
  if ((state === "PRE" || state === "PREPRE") && isIndexLevel(quote.instrumentType) && !(quote.preMarketPrice != null && quote.preMarketPrice > 0)) {
    return "CLOSED";
  }
  return state;
}

/** What a price chart reads in: the quote's price basis, points for an index level, otherwise its currency. */
export function priceSeriesUnit(currency: string, instrumentType: string | null | undefined, priceBasis?: PriceBasis): string {
  if (priceBasis === "thirty-seconds") return "32nds";
  return priceBasis === "points" || isIndexLevel(instrumentType) ? INDEX_POINTS_UNIT : currency;
}

/** A quote's volume where it counts one. */
export function reportedQuoteVolume(
  quote: { volume?: number | null; instrumentType?: string | null; name?: string | null } | null | undefined,
): number | null {
  const volume = quote?.volume;
  if (volume == null || !Number.isFinite(volume)) return null;
  if (classifyInstrumentType(quote!.instrumentType) === "currency") return null;
  if (volume === 0 && (isIndexLevel(quote!.instrumentType) || isCryptoVenuePerpetual(quote!.instrumentType, quote!.name))) return null;
  return volume;
}

/**
 * The currency a quote's volume is a value in, where it is one: a coin's is the value traded in its
 * quote currency (BTC-USD's in US dollars), whether it is the composite's or one exchange's day, as its bars' and the crypto board's are, never a count of coins.
 */
export function quoteVolumeCurrency(
  quote: { symbol?: string | null; exchangeName?: string | null; currency?: string | null } | null | undefined,
  symbol?: string,
  exchange?: string,
): string | null {
  const currency = quote?.currency?.trim();
  if (!currency) return null;
  return isRoundTheClockCoin(quote?.symbol || symbol, quote?.exchangeName || exchange) ? currency : null;
}
