// What this device read of each move rule, kept apart from the rules.
import { alertListingCurrency, alertVenue, alertVenueConstraint, conflictingAlertReading, sharedAlertExchange } from "../../../../market-data/quotes/alert-listing";
import { sessionCalendarTimeZone } from "../../../../market-data/market/freshness";
import { zonedDateKey } from "../../../../utils/zoned-date-time";
import type { QuoteChangeBasis } from "../../../../market-data/market/change-basis";
import type { ExtendedSession } from "../../../../market-data/market/status";
import type { QuoteDataSource } from "../../../../types/financials";
import type { AlertRule } from "./types";

/** The device's last reading of each move rule, by rule id, in plugin resume state: never synced. */
export const MOVE_CHECKS_KEY = "moveChecks";

/** One device's last reading of a move rule, and the session it last went off in. */
export interface MoveCheck {
  /** The arming the reading is of (the rule's `armedAt`, else `createdAt`): an edit starts afresh. */
  armedAt: number;
  checkedAt: number;
  /** The move read, in percent. */
  percent?: number;
  basis?: QuoteChangeBasis;
  quoteAt?: number;
  source?: QuoteDataSource;
  currency?: string;
  exchange?: string;
  pence?: true;
  /** The extended session the move's price is a print of (`AlertRule.lastQuoteSession`). */
  print?: ExtendedSession;
  closed?: true;
  /** Why the last check had no quote. */
  error?: string;
  /** It went off, and waits for a later session to arm it again. */
  fired?: true;
  firedAt?: number;
  /** The session (a date) it last went off in. */
  session?: string;
  /** The local fire's trading day. Null for an undated fire, absent on older checks. */
  day?: string | null;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 300;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const BASIS_KINDS = new Set(["close", "settle", "previous close", "session reference", "ex-dividend reference", "utc day", "24h"]);
const SOURCES = new Set<QuoteDataSource>(["live", "delayed", "snapshot"]);
const PRINTS = new Set<ExtendedSession>(["PRE", "POST", "OVERNIGHT"]);

function readBasis(value: unknown): QuoteChangeBasis | undefined {
  if (!value || typeof value !== "object") return undefined;
  const basis = value as Record<string, unknown>;
  if (!BASIS_KINDS.has(String(basis.kind))) return undefined;
  if ((basis.kind === "close" || basis.kind === "settle") && !isText(basis.date)) return undefined;
  if ((basis.kind === "session reference" || basis.kind === "ex-dividend reference") && basis.date !== null && !isText(basis.date)) return undefined;
  return value as QuoteChangeBasis;
}

/** The saved readings that read; anything else is dropped, and the next check writes it again. */
export function readMoveChecks(value: unknown): Record<string, MoveCheck> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const checks: Record<string, MoveCheck> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const check = raw as Record<string, unknown>;
    if (!isNumber(check.armedAt) || !isNumber(check.checkedAt)) continue;
    const basis = readBasis(check.basis);
    checks[id] = {
      armedAt: check.armedAt,
      checkedAt: check.checkedAt,
      ...isNumber(check.percent) ? { percent: check.percent } : {},
      ...basis ? { basis } : {},
      ...isNumber(check.quoteAt) ? { quoteAt: check.quoteAt } : {},
      ...SOURCES.has(check.source as QuoteDataSource) ? { source: check.source as QuoteDataSource } : {},
      ...isText(check.currency) ? { currency: check.currency } : {},
      ...isText(check.exchange) ? { exchange: check.exchange } : {},
      ...check.pence === true ? { pence: true as const } : {},
      ...PRINTS.has(check.print as ExtendedSession) ? { print: check.print as ExtendedSession } : {},
      ...check.closed === true ? { closed: true as const } : {},
      ...isText(check.error) ? { error: check.error } : {},
      ...check.fired === true ? { fired: true as const } : {},
      ...isNumber(check.firedAt) ? { firedAt: check.firedAt } : {},
      ...isText(check.session) ? { session: check.session } : {},
      ...check.day === null || isText(check.day) ? { day: check.day } : {},
    };
  }
  return checks;
}

const armingOf = (alert: Pick<AlertRule, "armedAt" | "createdAt">) => alert.armedAt ?? alert.createdAt;

/** A judged move rule's reading, as this device keeps it; null before its first check. */
function moveCheckOf(alert: AlertRule): MoveCheck | null {
  if (!alert.move || alert.lastCheckedAt == null) return null;
  return {
    armedAt: armingOf(alert),
    checkedAt: alert.lastCheckedAt,
    ...alert.lastCheckedPrice != null && Number.isFinite(alert.lastCheckedPrice) ? { percent: alert.lastCheckedPrice } : {},
    ...alert.lastMoveBasis ? { basis: alert.lastMoveBasis } : {},
    ...alert.lastQuoteUpdatedAt != null && Number.isFinite(alert.lastQuoteUpdatedAt) ? { quoteAt: alert.lastQuoteUpdatedAt } : {},
    ...alert.lastQuoteSource ? { source: alert.lastQuoteSource } : {},
    ...alert.lastQuoteCurrency ? { currency: alert.lastQuoteCurrency } : {},
    ...alert.lastQuoteExchange ? { exchange: alert.lastQuoteExchange } : {},
    ...alert.lastQuotePence ? { pence: true as const } : {},
    ...alert.lastQuoteSession ? { print: alert.lastQuoteSession } : {},
    ...alert.lastQuoteClosed ? { closed: true as const } : {},
    ...alert.lastCheckError ? { error: alert.lastCheckError } : {},
    ...alert.status === "triggered" ? { fired: true as const, ...alert.triggeredAt ? { firedAt: alert.triggeredAt } : {} } : {},
    ...alert.moveSession ? { session: alert.moveSession } : {},
    ...alert.lastMoveFireDay !== undefined ? { day: alert.lastMoveFireDay } : {},
  };
}

/** Older checks kept only the basis date. Their trading day can be later
 * (including across a weekend), up to the day of the fire in the quote's venue. */
function couldHaveWrittenDay(check: MoveCheck, day: string, exchange?: string): boolean {
  if (check.day !== undefined) return check.day === day;
  if (!check.fired || (check.session && day < check.session)) return false;
  const at = check.firedAt ?? check.checkedAt;
  const zone = sessionCalendarTimeZone(check.exchange || exchange);
  // With no known venue clock, allow the furthest time zone ahead of UTC.
  const latest = zone ? at : at + 14 * 3_600_000;
  return !Number.isFinite(new Date(latest).getTime()) || day <= zonedDateKey(latest, zone ?? "UTC");
}

/** A move rule as this device reads it: the rule with its last reading, and triggered while it waits for the next session. */
function withMoveCheck(alert: AlertRule, check: MoveCheck | undefined): AlertRule {
  if (!alert.move) return alert;
  const rule = moveRuleOnly(alert);
  if (!check || check.armedAt !== armingOf(alert)) return rule;
  const unresolved = !alertVenue(rule) && alertVenueConstraint(rule);
  const listing = unresolved ? { ...rule, lastQuoteExchange: check.exchange, lastQuoteCurrency: check.currency } : rule;
  const market = alertVenue(listing);
  if ((unresolved && !market) || conflictingAlertReading(listing, check.exchange, check.currency)) {
    if (rule.moveDay && couldHaveWrittenDay(check, rule.moveDay, rule.exchange)) delete rule.moveDay;
    return rule;
  }
  if (unresolved) rule.exchange = market;
  return {
    ...rule,
    lastCheckedAt: check.checkedAt,
    ...check.percent != null ? { lastCheckedPrice: check.percent } : {},
    ...check.basis ? { lastMoveBasis: check.basis } : {},
    ...check.quoteAt != null ? { lastQuoteUpdatedAt: check.quoteAt } : {},
    ...check.source ? { lastQuoteSource: check.source } : {},
    ...check.currency ? { lastQuoteCurrency: check.currency } : {},
    ...check.exchange ? { lastQuoteExchange: check.exchange } : {},
    ...check.pence ? { lastQuotePence: true } : {},
    ...check.print ? { lastQuoteSession: check.print } : {},
    ...check.closed ? { lastQuoteClosed: true } : {},
    ...check.error ? { lastCheckError: check.error } : {},
    ...check.fired ? { status: "triggered" as const, ...check.firedAt ? { triggeredAt: check.firedAt } : {} } : {},
    ...check.session ? { moveSession: check.session } : {},
    ...check.day !== undefined ? { lastMoveFireDay: check.day } : {},
  };
}

/** The rules with this device's readings of the move rules among them (`withMoveCheck`). */
export function withMoveChecks(alerts: AlertRule[], checks: Record<string, MoveCheck>): AlertRule[] {
  return alerts.map((alert) => alert.move ? withMoveCheck(alert, checks[alert.id]) : alert);
}

/** The readings to keep for the rules: each move rule's, as judged; a deleted rule's goes. */
export function moveChecksOf(alerts: readonly AlertRule[]): Record<string, MoveCheck> {
  const checks: Record<string, MoveCheck> = {};
  for (const alert of alerts) {
    const check = moveCheckOf(alert);
    if (check) checks[alert.id] = check;
  }
  return checks;
}

/** A move rule as the synced list keeps it: the rule, never a reading, so no check writes the list another device pulls. */
export function moveRuleOnly(alert: AlertRule): AlertRule {
  const market = alertVenue(alert);
  const exchange = market || sharedAlertExchange(alert);
  const listingCurrency = alertListingCurrency(alert, market);
  return {
    id: alert.id,
    symbol: alert.symbol,
    ...exchange ? { exchange } : {},
    ...listingCurrency ? { listingCurrency } : {},
    condition: alert.condition,
    targetPrice: alert.targetPrice,
    ...alert.regularHoursOnly ? { regularHoursOnly: true } : {},
    createdAt: alert.createdAt,
    ...alert.armedAt != null ? { armedAt: alert.armedAt } : {},
    status: "active",
    ...alert.message ? { message: alert.message } : {},
    ...alert.moveDay ? { moveDay: alert.moveDay } : {},
    move: true,
    syncsMoveDay: true,
  };
}
