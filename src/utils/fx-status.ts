import type { AppLanguage } from "../i18n";
import { scopedTemplate } from "../i18n/scoped-display";
import type { QueryEntry } from "../market-data/result-types";
import { formatReaderTime } from "./utc-time";

export interface FxRateStatus {
  loading: number;
  unavailable: number;
  stale: number;
  unknownTime: number;
  oldestAsOf: number | null;
  latestFetchedAt: number | null;
  /** The pairs counted as unavailable and as stale (`TRY/USD`), so a label names them. */
  unavailablePairs?: string[];
  stalePairs?: string[];
  /** The pair whose rate is the oldest (`oldestAsOf`). */
  oldestPair?: string | null;
}

/** A currency's rate as the pair it is read as: every rate is against the US dollar. */
const usdPair = (currency: string) => `${currency}/USD`;

/** Up to this many pairs are named; more are counted. */
const NAMED_PAIRS = 3;

/** A rate whose last load failed, or whose observation is past its stale time. */
export function isFxRateStale(entry: QueryEntry<number> | null | undefined, now = Date.now()): boolean {
  return Boolean(entry?.error || (entry?.staleAt != null && entry.staleAt <= now));
}

/** A fetched timestamp never stands in for a source observation timestamp. */
export function summarizeFxRates(
  currencies: readonly string[],
  rates: ReadonlyMap<string, number>,
  read: (currency: string) => QueryEntry<number> | null | undefined,
  now = Date.now(),
): FxRateStatus {
  const status: FxRateStatus = { loading: 0, unavailable: 0, stale: 0, unknownTime: 0, oldestAsOf: null, latestFetchedAt: null,
    unavailablePairs: [], stalePairs: [], oldestPair: null };
  for (const currency of new Set(currencies.map((value) => value.trim().toUpperCase()))) {
    if (currency === "USD") continue;
    const entry = read(currency);
    if (entry?.phase === "loading" || entry?.phase === "refreshing") status.loading++;
    const rate = rates.get(currency);
    if (rate == null || !Number.isFinite(rate) || rate <= 0) { status.unavailable++; status.unavailablePairs!.push(usdPair(currency)); continue; }
    // A legacy persisted numeric rate may be present without a dated query.
    if (!entry || entry.asOf == null || !Number.isFinite(entry.asOf)) status.unknownTime++;
    else if (status.oldestAsOf == null || entry.asOf < status.oldestAsOf) {
      status.oldestAsOf = entry.asOf;
      status.oldestPair = usdPair(currency);
    }
    if (isFxRateStale(entry, now)) { status.stale++; status.stalePairs!.push(usdPair(currency)); }
    if (entry?.fetchedAt != null) status.latestFetchedAt = Math.max(status.latestFetchedAt ?? 0, entry.fetchedAt);
  }
  return status;
}

/** Each pair is named when it fits, otherwise the status gives the count. */
export function fxStatusLabel(status: FxRateStatus, language: AppLanguage = "en"): string {
  const parts: string[] = [];
  const addPairs = (count: number, pairs: readonly string[] | undefined, state: "unavailable" | "stale") => {
    if (!count) return;
    if (pairs && pairs.length === count && count <= NAMED_PAIRS) {
      const template = state === "stale" ? "{pairs} stale" : "{pairs} unavailable";
      parts.push(scopedTemplate("portfolio:", template, { pairs: pairs.join(", ") }, language));
    } else {
      const template = state === "stale" ? "{count} stale" : "{count} unavailable";
      parts.push(scopedTemplate("portfolio:", template, { count }, language));
    }
  };
  addPairs(status.unavailable, status.unavailablePairs, "unavailable");
  addPairs(status.stale, status.stalePairs, "stale");
  if (status.unknownTime) {
    const template = status.unknownTime === 1 ? "{count} rate time unknown" : "{count} rate times unknown";
    parts.push(scopedTemplate("portfolio:", template, { count: status.unknownTime }, language));
  }
  if (status.oldestAsOf != null) {
    const rate = [status.oldestPair, formatReaderTime(status.oldestAsOf)].filter(Boolean).join(" ");
    parts.push(scopedTemplate("portfolio:", "oldest rate {rate}", { rate }, language));
  }
  return parts.join(" · ");
}
