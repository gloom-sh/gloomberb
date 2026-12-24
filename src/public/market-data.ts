/** Market-data request shapes and price formatting (`gloomberb/market-data`). */
// The names are listed rather than re-exported with `*` because this list is
// the public surface: a new export in these modules stays internal until it is
// added here.
export {
  instrumentFromTicker, quoteSubscriptionTargetFromTicker,
} from "../market-data/request-types";
export type {
  ChartRequest, InstrumentRef, OptionsRequest, SecFilingsRequest, TickerInstrumentOptions,
} from "../market-data/request-types";
export {
  currencyMinorDigits, formatCompactMarketPriceWithCurrency, formatMarketChangeWithCurrency,
  formatMarketCost, formatMarketCostWithCurrency, formatMarketPrice, formatMarketPriceWithCurrency,
  formatMarketQuantity, formatPriceObservation, formatSignedMarketPrice, liveQuoteFormatOptions,
  marketPriceFractionDigitCeiling, quoteFormatOptions, quoteReferencePrice, resolveAssetDisplayKind,
  stablePriceFractionDigits, withCurrencyMinorDigits, withStablePriceDigits,
} from "../market-data/market/format";
export type {
  AssetDisplayContext, AssetDisplayKind, MarketFormatOptions, StablePriceContext,
} from "../market-data/market/format";

// How a provider says it has nothing for a symbol, as built-in sources do: the
// router tries the next provider, does not log it as a failure, and shows the
// reason where the data would be.
export { createProviderMiss } from "../sources/provider-errors";

// The coordinator the app loads snapshots through, so a plugin pane that shows
// its own list of tickers warms the same cache the rest of the app reads.
// A report builds its own over the provider its context hands it.
export { getSharedMarketDataCoordinator, MarketDataCoordinator, resolveEntryValue } from "../market-data/coordinator";

// Values derived from a quote and its fundamentals that a pane must not
// recompute by hand: whether a quote's timestamp can be trusted, trailing
// returns, and the market capitalization with its currency and provenance.
export { hasValidQuoteObservationTime } from "../market-data/quotes/freshness";
export { quoteFeedDelayMinutes } from "../market-data/market/freshness";
export { regularSessionValuationPrice } from "../market-data/quotes/regular-session-valuation";
export { computeTickerPriceReturns } from "../market-data/ticker-price-returns";
export { selectMarketCapitalization } from "../utils/market-capitalization";
export type { MarketCapitalization } from "../utils/market-capitalization";

// What a study over daily bars has to agree with the app on: how many bars a
// year has, which newest bars are not final yet, a continuous future's rolls,
// a listing that no longer trades, and the unit its prices are in.
export { barsPerYear, barsPerYearLabel, currencyPairInstrument } from "../market-data/bars-per-year";
export type { BarsPerYear, BarsPerYearInstrument } from "../market-data/bars-per-year";
export { dailyBarQuoteKey } from "../time-series/daily-bar-state";
export type { DailyBarListing } from "../time-series/daily-bar-state";
export { formingBarsState, formingBarsStep, isFormingBar } from "../plugins/builtin/shared/forming-bars";
export { ROLLS_BACK_ADJUSTED, rollAdjustedHistory } from "../market-data/futures-roll-returns";
export { isFuturesInstrument, loadFuturesPriceUnit } from "../market-data/futures-contract";
export { futuresGenericCaption, futuresGenericListing } from "../utils/futures-generic";
export { currencyPairCode, fxRateDigits } from "../utils/currency-pair";
export { delistingLabel } from "../market-data/quotes/delisting";
export { historyExportUnit, historyUnit } from "../cli/history-rows";
export { cleanFloat32Price } from "../utils/float32-price";

// Published holiday and early-close exchange session calendars.
export { hasPublishedApacCalendar, isPublishedApacClosure, publishedApacEarlyClose } from "../market-data/published-apac-sessions";
export { getPublishedUsEquityCalendarYears, getPublishedUsEquitySession } from "../market-data/published-us-sessions";
