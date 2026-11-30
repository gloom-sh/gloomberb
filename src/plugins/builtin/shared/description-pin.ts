import { TICKER_RESEARCH_PANE_ID } from "../../../types/config";
import type { PinTickerOptions } from "../../../types/plugin";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey, publicTickerKey } from "../../../utils/exchanges";

/**
 * What opens a listing's DES the way a ticker link does: the research pane already open for that listing comes
 * forward, and a new one floats only when there is none.
 *
 * The listing opens under the key DES gives it: a US listing under its bare symbol (the US venues share one
 * namespace), as does a listing abroad already saved under its bare symbol, which the venue passed along
 * opens as that row (`PinTickerOptions.exchange`), never the US listing a bare symbol typed means. A bare
 * symbol saved for another listing keeps the venue on, so the security asked for is the one that opens.
 * `savedExchange` is the venue of the ticker saved under a symbol, if one is.
 */
export function descriptionPin(
  ticker: string,
  exchange: string | undefined,
  savedExchange: (symbol: string) => string | undefined,
): { symbol: string; options: PinTickerOptions } {
  // A key keeps its own spelling (`ADYEN:AMS`): it may be the one a saved ticker has.
  const key = exchange ? publicTickerKey(ticker.trim(), exchange) : ticker.trim().toUpperCase();
  const { symbol, exchange: venue } = parsePublicTickerKey(key);
  const saved = venue ? savedExchange(symbol) : undefined;
  const bare = saved
    ? canonicalExchange(saved) === venue || (isUsListingExchange(saved) && isUsListingExchange(venue))
    : isUsListingExchange(venue);
  return {
    symbol: bare ? symbol : key,
    options: { floating: true, paneType: TICKER_RESEARCH_PANE_ID, ...(venue ? { exchange: venue } : {}) },
  };
}
