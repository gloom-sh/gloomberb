import { isPenceQuotedLine } from "../../../../market-data/market/format";
import { getActiveQuoteDisplay } from "../../../../market-data/market/status";
import { alertCurrencyUnit, alertQuoteError, alertVenue, conflictingAlertReading, quoteVenue, sharedAlertExchange } from "../../../../market-data/quotes/alert-listing";
import { originalTickListing } from "../../../../market-data/quotes/tick-range";
import type { Quote } from "../../../../types/financials";
import { createAlert, deserializeAlerts, readAlertsStoreError, sameLevelListing, serializeAlerts } from "./alert-engine";
import { ALERTS_KEY } from "./constants";
import { isCurrentAlertQuote } from "./quotes";
import type { AlertCondition, AlertRule } from "./types";

/** Where price alerts are stored: the alerts plugin's synced config, which the server also evaluates. */
export const PRICE_ALERTS_STORE = { pluginId: "alerts", key: ALERTS_KEY } as const;

/** The listing a chart draws, as a price alert names it. */
export interface AlertTarget {
  symbol: string;
  exchange?: string;
  listingCurrency?: string;
}

export function chartAlertCurrency(unit: string): string | undefined {
  return /^(?:[A-Z]{3}|GBp)$/.test(unit) ? unit : undefined;
}

/** Active price alerts on a listing, read from the alerts store: the levels its charts draw. */
export function activePriceAlertsFor(alertsJson: unknown, target: AlertTarget): AlertRule[] {
  if (typeof alertsJson !== "string") return [];
  return deserializeAlerts(alertsJson).filter((alert) => (
    alert.status === "active" && Number.isFinite(alert.targetPrice) && sameLevelListing(alert, target)
  ));
}

/**
 * The condition that fires when the price reaches `level` from where it trades now: above for a level
 * overhead, below for one underneath, and crosses when the price sits on it or is unknown.
 */
function levelAlertCondition(level: number, currentPrice: number | null): AlertCondition {
  if (currentPrice === null || !Number.isFinite(currentPrice) || level === currentPrice) return "crosses";
  return level > currentPrice ? "above" : "below";
}

/** Prefer a current quote to the last close in a chart window that may end in the past. */
export function addChartLevelAlert(
  storeJson: unknown,
  listing: { target: AlertTarget; unit: string; lastPrice: number | null },
  level: number,
  cached: readonly (Quote | null | undefined)[],
  now = Date.now(),
) {
  const listingCurrency = chartAlertCurrency(listing.unit) ?? listing.target.listingCurrency;
  const target = { ...listing.target, listingCurrency };
  const quote = cached.map(candidate => candidate && originalTickListing(candidate)).find(candidate => candidate
    && (!listingCurrency || alertCurrencyUnit(candidate.currency) === alertCurrencyUnit(listingCurrency))
    && !alertQuoteError(target, candidate) && isCurrentAlertQuote(candidate, now));
  const currency = quote?.currency || listingCurrency;
  return addLevelAlert(
    storeJson,
    { ...target, exchange: alertVenue(target) || (quote ? quoteVenue(quote) : undefined) || sharedAlertExchange(target) },
    level,
    getActiveQuoteDisplay(quote)?.price ?? listing.lastPrice,
    currency ? { currency, pence: isPenceQuotedLine(quote) } : undefined,
  );
}

/** The alerts store with a price alert at a chart level added. */
export function addLevelAlert(
  storeJson: unknown,
  target: AlertTarget,
  level: number,
  currentPrice: number | null,
  unit?: { currency: string; pence: boolean },
): { json: string; alert: AlertRule; created: boolean } | { error: string } {
  const error = readAlertsStoreError(storeJson);
  if (error) return { error };
  const json = typeof storeJson === "string" ? storeJson : "[]";
  const alerts = deserializeAlerts(json);
  const listingCurrency = unit?.currency ?? target.listingCurrency;
  const listing = { ...target, listingCurrency };
  if (listingCurrency && conflictingAlertReading(listing)) return { error: `Wrong currency: ${listingCurrency}` };
  const existing = alerts.find((alert) => (
    alert.status === "active" && alert.targetPrice === level && sameLevelListing(alert, listing)
  ));
  if (existing) return { json, alert: existing, created: false };
  const alert = { ...createAlert(target.symbol, levelAlertCondition(level, currentPrice), level, alertVenue(target) || sharedAlertExchange(target)),
    ...(listingCurrency ? { listingCurrency, lastQuoteCurrency: listingCurrency, lastQuotePence: unit?.pence || undefined } : {}) };
  return { json: serializeAlerts([...alerts, alert]), alert, created: true };
}
