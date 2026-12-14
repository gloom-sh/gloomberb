import { logFailure } from "../../utils/log-failure";
import type { QuoteSubscriptionTarget } from "../../types/data-provider";
import { canonicalExchange, US_LISTING_EXCHANGES } from "../../utils/exchanges";
import { futuresListingVenue } from "../../utils/futures-generic";
import type { BrokerCandidate } from "./brokers";

/** US listings the cloud streams from the consolidated tape. OTC is not on it. */
const US_TAPE_LISTINGS = new Set([...US_LISTING_EXCHANGES, "IEX"]);
const EQUITY_SECURITY_TYPES = new Set(["", "STK", "ETF", "EQUITY", "ADR", "COMMONSTOCK", "DEPOSITARYRECEIPT"]);
/** The cloud identifies listed options by their compact OCC symbol only. */
const OCC_OPTION_SYMBOL = /^[A-Z][A-Z0-9.]{0,5}\d{6}[CP]\d{8}$/;
/** CME Group futures venues streamed in real time by Gloom Cloud. */
const CME_REALTIME_VENUES = new Set(["CME", "CBT", "NYM", "CMX"]);
/** US benchmark, volatility, and Treasury yield indices streamed in real time by Gloom Cloud. */
const CLOUD_REALTIME_INDEX_SYMBOLS = new Set([
  "^GSPC", "^SPX", "^NDX", "^NDXE", "^NDXT", "^QMI", "^XND", "^NBI", "^TRAN",
  "^IXIC", "^COMP", "^DJI", "^DJT", "^DJU", "^DJC", "^RUT", "^MRUT", "^RUI",
  "^OEX", "^XSP", "^SOX", "^XAU", "^BKX", "^OSX", "^HGX", "^UTY",
  "^VIX", "^VIX1D", "^VIX9D", "^VIX3M", "^VIX6M", "^VIX1Y", "^VIXEQ", "^VVIX",
  "^SKEW", "^VXN", "^VXD", "^RVX", "^OVX", "^GVZ", "^DSPX",
  "^COR1M", "^COR3M", "^COR6M", "^COR1Y",
  "^VXEEM", "^VXEFA", "^VXEWZ", "^VXFXI", "^VXSLV", "^VXGDX", "^VXTLT",
  "^VXAPL", "^VXAZN", "^VXGOG", "^VXGS", "^VXIBM",
  "^IRX", "^FVX", "^TNX", "^TYX",
]);
const US_INDEX_REALTIME_VENUES = new Set([
  "", "INDEX", "SNP", "SP", "NIM", "NASDAQ", "NASDAQ GIDS", "DJI", "WCB",
  "CBOE", "CBOE INDICES", "CHICAGO OPTIONS", "CXI", "CGI", "US", "NYSE",
]);

function normalizeCode(value?: string): string {
  return (value ?? "").trim().toUpperCase().replace(/[\s_-]/g, "");
}

/**
 * Whether the cloud streams this target in real time to an entitled account: a US-listed equity or
 * ETF, an OPRA option under its OCC symbol, a CME Group future, a live US index, or a crypto pair.
 */
export function isCloudRealtimeInstrument(target: QuoteSubscriptionTarget): boolean {
  const contract = target.context?.instrument;
  const symbol = target.symbol.trim().toUpperCase();
  const rawExchange = target.exchange || contract?.primaryExchange;
  const listing = canonicalExchange(rawExchange);
  const futures = futuresListingVenue(symbol, rawExchange);
  if (futures && CME_REALTIME_VENUES.has(futures.venue)) return true;
  const currency = normalizeCode(contract?.currency);
  if (symbol.startsWith("^") && CLOUD_REALTIME_INDEX_SYMBOLS.has(symbol)) {
    const rawVenue = (rawExchange ?? "").trim().toUpperCase();
    return (!currency || currency === "USD")
      && (US_INDEX_REALTIME_VENUES.has(listing) || US_INDEX_REALTIME_VENUES.has(rawVenue));
  }
  if (currency && currency !== "USD") return false;
  if (listing === "CCC") return true;
  const securityType = normalizeCode(contract?.secType);
  if (securityType === "OPT" || listing === "OPTIONS") {
    return OCC_OPTION_SYMBOL.test(symbol);
  }
  if (!EQUITY_SECURITY_TYPES.has(securityType)) return false;
  const primary = contract?.primaryExchange ? canonicalExchange(contract.primaryExchange) : "";
  return US_TAPE_LISTINGS.has(listing) && (!primary || US_TAPE_LISTINGS.has(primary));
}

/**
 * What a broker profile can stream right now: - "unsupported": no quote stream for this profile
 * (statement-only modes). - "offline": the broker reports it is not connected. - "delayed": connected, but the session serves delayed quotes. - "live": connected and not known to be delayed.
 */
export type BrokerQuoteStreamState = "live" | "delayed" | "offline" | "unsupported";

export function resolveBrokerQuoteStreamState(
  candidate: BrokerCandidate,
  observedDelayed: boolean,
): BrokerQuoteStreamState {
  const { broker, instance } = candidate;
  if (typeof broker.subscribeQuotes !== "function") return "unsupported";
  try {
    if (broker.canStreamQuotes?.(instance) === false) return "unsupported";
    const status = broker.getStatus?.(instance);
    if (status && status.state !== "connected") return "offline";
    return status?.quoteData === "delayed" || observedDelayed ? "delayed" : "live";
  } catch (error) {
    logFailure("sources.provider-router.quote-route", "Reading broker quote stream status failed")(error);
    return "unsupported";
  }
}

/** A live broker keeps the targets routed to it. */
export function canBrokerServeTarget(state: BrokerQuoteStreamState, cloudRealtime: boolean): boolean {
  return state === "live" || (state === "delayed" && !cloudRealtime);
}
