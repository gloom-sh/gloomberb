import { alertListingCurrency, alertVenue, alertVenueConstraint, conflictingAlertReading, sameAlertListing, sharedAlertExchange } from "../../../../market-data/quotes/alert-listing";
import { verifiedAlertReading } from "../../../../sync/alert-rules";
import { metricDescription, readAlertMetric, validMetricRule } from "./metric-model";
import type { AlertCondition, AlertRule } from "./types";
import { alertListing } from "./format";
import { alertPriceWithCurrency } from "./price-text";
import { moveRuleWords } from "./move";
import { nextArming } from "./arming";
import { logFailure } from "../../../../utils/log-failure";
import type { StreamTickRange, StreamTickReading } from "../../../../market-data/quotes/tick-range";

export type { AlertRule };

export function createAlert(
  symbol: string,
  condition: AlertCondition,
  targetPrice: number,
  exchange?: string,
): AlertRule {
  return {
    id: `alert-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    symbol: symbol.toUpperCase(),
    exchange: exchange?.trim() || undefined,
    condition,
    targetPrice,
    createdAt: Date.now(),
    status: "active",
  };
}

/**
 * Rebuilt from a whitelist rather than spread so every trigger/quote lifecycle
 * field is dropped: a re-armed `crosses` alert must start from a fresh baseline.
 * armedAt marks a new arming, so the cloud can email this rule's trigger again.
 */
export function editAlert(
  alert: AlertRule,
  symbol: string,
  condition: AlertCondition,
  targetPrice: number,
): AlertRule {
  const nextSymbol = symbol.trim().toUpperCase();
  const sameListing = sameAlertListing(alert, { symbol: nextSymbol });
  const previousVenue = sameListing && alertVenue(alert);
  return {
    id: alert.id,
    symbol: nextSymbol,
    exchange: previousVenue || alertVenue({ symbol: nextSymbol }) || (sameListing ? sharedAlertExchange(alert) : undefined),
    ...(sameListing && alert.listingCurrency ? { listingCurrency: alert.listingCurrency } : {}),
    // The listing's currency and venue stay with it; a new symbol learns its own at its first check.
    ...(previousVenue && alert.lastQuoteCurrency ? { lastQuoteCurrency: alert.lastQuoteCurrency } : {}),
    ...(previousVenue && alert.lastQuoteExchange ? { lastQuoteExchange: alert.lastQuoteExchange } : {}),
    ...(previousVenue && alert.lastQuotePence ? { lastQuotePence: alert.lastQuotePence } : {}),
    condition,
    targetPrice,
    createdAt: alert.createdAt,
    armedAt: nextArming(alert),
    status: "active",
    message: alert.message,
    ...(alert.metric ? { metric: alert.metric } : {}),
    ...(alert.regularHoursOnly ? { regularHoursOnly: true } : {}),
    // A move rule stays one; the session it went off in is dropped, so it can go off again.
    ...(alert.move ? { move: true } : {}),
  };
}

export function rearmAlert(alert: AlertRule): AlertRule {
  return editAlert(alert, alert.symbol, alert.condition, alert.targetPrice);
}

type LevelListing = Pick<AlertRule, "symbol" | "exchange" | "listingCurrency" | "lastQuoteCurrency" | "lastQuoteExchange">;

/** Either side can be a chart level with only a unit or a listing with a known venue. */
export function sameLevelListing(a: LevelListing, b: LevelListing): boolean {
  const left = alertVenue(a), right = alertVenue(b);
  // Compatibility alone lets an unchecked bare rule hide a venue-specific add.
  // Keep matching older unit-only levels to readings in the same unit.
  if (!left || !right) {
    const first = alertVenueConstraint({ symbol: a.symbol, exchange: a.exchange });
    const second = alertVenueConstraint({ symbol: b.symbol, exchange: b.exchange });
    if (first !== second) return false;
  }
  return sameAlertListing(a, b)
    && !conflictingAlertReading(a, right, b.listingCurrency || alertListingCurrency(b))
    && !conflictingAlertReading(b, left, a.listingCurrency || alertListingCurrency(a));
}

/**
 * Whether two level alerts are one rule: the same measure, condition and
 * target on the same listing, whether it was named with its exchange or read
 * from the symbol alone. A second add of one names the first and adds nothing.
 */
export function sameLevelRule(a: AlertRule, b: AlertRule): boolean {
  // One key per listing: 7203.T, `7203 JP` and 7203:JPX are one listing, as is AAPL read on NASDAQ.
  return !!a.move === !!b.move
    && !!a.regularHoursOnly === !!b.regularHoursOnly
    && a.condition === b.condition && a.targetPrice === b.targetPrice
    && sameLevelListing(a, b)
    && JSON.stringify(readAlertMetric(a.metric)) === JSON.stringify(readAlertMetric(b.metric));
}

export function evaluateAlert(alert: AlertRule, currentPrice: number): boolean {
  // A move from the previous close is judged on the quote's move (`judgeMove`), never on its price.
  if (alert.metric || alert.move || alert.status !== "active") return false;

  switch (alert.condition) {
    case "above":
      return currentPrice > alert.targetPrice;
    case "below":
      return currentPrice < alert.targetPrice;
    case "crosses": {
      if (alert.lastCheckedPrice == null) return false;
      const wasBelowOrAt = alert.lastCheckedPrice <= alert.targetPrice;
      const wasAboveOrAt = alert.lastCheckedPrice >= alert.targetPrice;
      const isAbove = currentPrice > alert.targetPrice;
      const isBelow = currentPrice < alert.targetPrice;
      return (wasBelowOrAt && isAbove) || (wasAboveOrAt && isBelow);
    }
  }
}

/**
 * The tick that sets a price alert off among the ticks a frame folded into
 * one quote, judged as evaluateAlert judges each of them in turn from the
 * alert's last checked price: the highest for above or a rise through the
 * level, the lowest for below or a fall through it. Null when none does.
 */
export function tickTrigger(
  alert: AlertRule,
  ticks: StreamTickRange,
  acceptTouch: (tick: StreamTickReading) => boolean = () => true,
): StreamTickReading | null {
  if (alert.metric || alert.move || alert.status !== "active") return null;
  const { low, high } = ticks;
  const level = alert.targetPrice;
  switch (alert.condition) {
    case "above":
      return high.price > level ? high : null;
    case "below":
      return low.price < level ? low : null;
    case "crosses": {
      const from = alert.lastCheckedPrice;
      if (from == null) return null;
      if (from <= level && high.price > level) return high;
      if (from >= level && low.price < level) return low;
      // A price at the level counts as either side of it: a tick there and a later one past it crossed.
      // Both the touch and the departure must be eligible for replay.
      if (low.price === level && ticks.roseFromLow && acceptTouch(low)) return high;
      if (high.price === level && ticks.fellFromHigh && acceptTouch(high)) return low;
      return null;
    }
  }
}

/**
 * Whether an above or below rule already holds at a reading. Such a rule is a
 * state, not a crossing (`evaluateAlert`, `metricTrigger`), so one that holds
 * when it is added goes off at its first check. `crosses`, a moving-average
 * cross and an RRG quadrant wait for the next move through their level.
 */
export function levelAlreadyMet(
  condition: AlertCondition,
  value: number | null | undefined,
  level: number | null | undefined,
): boolean {
  if (value == null || level == null || !Number.isFinite(value) || !Number.isFinite(level)) return false;
  return condition === "above" ? value > level : condition === "below" ? value < level : false;
}

export function formatAlertDescription(alert: AlertRule): string {
  if (alert.metric) return metricDescription(alert);
  if (alert.move) return `${alertListing(alert)} ${moveRuleWords(alert)} from the previous close`;
  const prefix = alert.condition === "above" ? ">"
    : alert.condition === "below" ? "<" : "↕";
  // The listing as it was kept (7203:JPX, AAPL), its target at the instrument's precision (1.33750, 70.00p).
  return `${alertListing(alert)} ${prefix} ${alertPriceWithCurrency(alert, alert.targetPrice)}`;
}

export function serializeAlerts(alerts: AlertRule[]): string {
  return JSON.stringify(alerts);
}

/** Keep readable rows for display, but never let a write discard an unreadable member. */
function readAlerts(json: unknown): { alerts: AlertRule[]; error: string | null } {
  if (json == null || (typeof json === "string" && !json.trim())) return { alerts: [], error: null };
  const failed = (detail: string) => ({ alerts: [], error: `Saved price alerts could not be read: ${detail}` });
  if (typeof json !== "string") return failed("expected saved JSON text.");
  try {
    const parsed: unknown = JSON.parse(json, (_key, value: unknown) => {
      // JSON numbers can overflow while parsing; serializing Infinity would silently replace it with null.
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("a saved number is not finite.");
      return value;
    });
    if (!Array.isArray(parsed)) return failed("expected a list.");
    const alerts = parsed.filter((a): a is AlertRule => (
      a != null && typeof a.id === "string" && !!a.id && typeof a.symbol === "string" && !!a.symbol
      && typeof a.condition === "string" && !!a.condition && typeof a.targetPrice === "number"
      && (a.exchange == null || typeof a.exchange === "string")
      && (a.metric == null || (readAlertMetric(a.metric) != null && validMetricRule(a)))
    ));
    return {
      alerts,
      error: alerts.length === parsed.length ? null : "Saved price alerts contain an unreadable entry. Original data has been kept.",
    };
  } catch (error) {
    return failed(error instanceof Error ? error.message : "invalid JSON.");
  }
}

export function readAlertsStoreError(json: unknown): string | null {
  return readAlerts(json).error;
}

export function deserializeAlerts(json: unknown): AlertRule[] {
  const { alerts, error } = readAlerts(json);
  if (error) logFailure("alerts.alert-engine", "Read saved price alerts failed")(new Error(error));
  return alerts.map(verifiedAlertReading);
}
