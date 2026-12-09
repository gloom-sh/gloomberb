import { latestRegularSessionOpen } from "../../../../market-data/market/freshness";
import type { OptionsChain } from "../../../../types/financials";
import { daysToExpiry, expiryIsoDate, isLiveOptionExpiry } from "../../../../utils/option-expiry";
import { EXTENDED_US_OPTIONS_CLOSE_MS, hasExtendedUsOptionsClose, isUsOptionsClosed, type OptionsSessionInstrument } from "./live-session";
import { optionQuoteSession } from "./quote-session";

export function optionExpiryFacts(expiration: number, now: number, venue?: string) {
  return {
    date: expiryIsoDate(expiration),
    daysToExpiry: daysToExpiry(expiration, now),
    expired: !isLiveOptionExpiry(expiration, now, venue),
  };
}

export function optionSnapshotFreshness(chain: OptionsChain, now: number, venue?: string, saved = false) {
  const observed = chain.asOf ? Date.parse(chain.asOf) : NaN;
  const delayMinutes = chain.delayMinutes ?? 0;
  const feedTime = now - delayMinutes * 60_000;
  const calendar = venue || "NYSE";
  const open = latestRegularSessionOpen(calendar, feedTime);
  const stale = saved || (!chain.venue && Number.isFinite(observed) && (open != null ? observed < open
    : optionQuoteSession(chain, calendar) !== optionQuoteSession({ asOf: new Date(feedTime).toISOString() }, calendar)));
  const asOf = Number.isFinite(observed) ? chain.asOf! : null;
  return {
    asOf,
    status: stale ? "stale" as const : asOf == null ? "unreported" as const
      : chain.dataSource ?? (delayMinutes > 0 ? "delayed" as const : undefined),
    ...(delayMinutes > 0 && !stale && asOf != null ? { delayMinutes } : {}),
    ...(asOf == null ? { note: "Option snapshot time not reported" } : {}),
  };
}

/**
 * Whether a cached options-chain query entry is genuinely stale at `now`.
 * Outside the US options session, a cached chain from the latest completed
 * session is NOT stale merely because the 5-minute in-session cache TTL elapsed.
 */
export function isOptionsChainEntryStale(
  entry: { error?: unknown; staleAt?: number | null } | null | undefined,
  chain: OptionsChain | null | undefined,
  now: number,
  venue?: string,
  instrument?: OptionsSessionInstrument | null,
): boolean {
  if (entry?.error) return true;
  if (!chain) return entry?.staleAt != null && entry.staleAt <= now;
  if (entry?.staleAt == null || entry.staleAt > now) return false;
  if (isUsOptionsClosed(now, venue, chain.venue, instrument)) {
    return optionSnapshotFreshness(chain, now, venue).status === "stale";
  }
  return true;
}

/**
 * Session-exchange observation for CLI freshness lines (`markets closed · regular session opens ...`).
 * Omitted for always-open crypto option venues (e.g. Deribit).
 */
export function optionSessionExchange(chain: Pick<OptionsChain, "venue"> | null | undefined, exchange?: string): string | undefined {
  if (chain?.venue) return undefined;
  return exchange?.trim() || "NYSE";
}

export function optionReportSession(instrument: OptionsSessionInstrument) {
  return {
    sessionExchange: "OPTIONS",
    ...(hasExtendedUsOptionsClose(instrument) ? { optionsCloseOffsetMs: EXTENDED_US_OPTIONS_CLOSE_MS } : {}),
  };
}
