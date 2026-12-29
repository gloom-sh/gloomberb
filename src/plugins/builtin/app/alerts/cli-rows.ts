import { metricDescription } from "./metric-model";
import {
  alertBenchmarkListing, alertComparatorReadingText, alertListing, alertReadingAt, alertReadingCurrency, alertReadingFeed, alertReadingText, isoUtc, 
  measureLabel, NOT_CHECKED_YET,
} from "./format";
import { eventAlertTarget, type EventAlertRule } from "./events";
import { isResearchAlertKind, readResearchRule } from "./research-rules";
import { resolvePersistedCloudSessionToken } from "../../../../cli/pane-functions/cloud-session";
import type { ConfigContext } from "../../../../cli/types";
import { checkedWhenSignedIn, NEEDS_SIGN_IN } from "./event-rows";
import { checkedOnlyWithPro, NEEDS_PRO } from "./pro-rules";
import { alertSessionLabel } from "./session";
import { resumeStateKey } from "../../../registry/plugin-state";
import {
  calendarEventLabel,
} from "./calendar-events";
import { alertPriceText } from "./price-text";
import { ALERTS_PLUGIN_ID } from "./constants";
import { alertKindLabel, fetchAlertHistory, ruleStateText, type AlertRuleState } from "./history";
import { apiClient } from "../../../../api-client";
import { ivLevelCheckText, type IvLevelCheck } from "./iv-level";
import { IV_LEVEL_DELIVERY } from "./research-builder";
import {
  followsRelease,
  readScheduledRule,
  scheduledAlertStatus,
  scheduledEventName,
  scheduledTargetKey,
  scheduledToday,
  scheduledTriggerText,
  type ScheduledDateLookup,
  type ScheduledEventTarget,
} from "./scheduled";
import {
  MAX_BULK_ALERTS, type MovePlan,
} from "./cli-move";
import { moveRuleWords } from "./move";
import { MOVE_CHECKS_KEY, readMoveChecks, type MoveCheck } from "./move-checks";
import type { AlertRule } from "./types";
import { errorMessage } from "../../../../utils/errors";

/** The lines under a bulk move add: what was set already, what quoted nothing, what was dropped, each named. */
export function moveSummaryLines(
  plan: Pick<MovePlan, "existing" | "sameListing" | "failed">,
  moves: { repeats: number; leftOut: number },
): string[] {
  const names = (inputs: string[]) => inputs.length > 12 ? `${inputs.slice(0, 12).join(", ")} and ${inputs.length - 12} more` : inputs.join(", ");
  // 7203.T beside `7203 JP` is the alert the command just made, not one set before: "Same listing as 7203:JPX in this command: 7203.T."
  const same = new Map<string, string[]>();
  for (const entry of plan.sameListing) {
    const listing = alertListing(entry.alert);
    same.set(listing, [...same.get(listing) ?? [], entry.input]);
  }
  return [
    ...plan.existing.length ? [`  Already set (${plan.existing.length}): ${names(plan.existing.map((entry) => entry.input))}.`] : [],
    ...[...same].slice(0, 12).map(([listing, inputs]) => `  Same listing as ${listing} in this command: ${names(inputs)}.`),
    ...same.size > 12 ? [`  And ${same.size - 12} more listings typed twice.`] : [],
    // Each with why, on its own line: `ZZZQQQ: Not a ticker: ZZZQQQ.`
    ...plan.failed.length ? [`  Not added (${plan.failed.length}):`, ...plan.failed.slice(0, 12).map((entry) => `    ${entry.input}: ${entry.error.split("\n")[0]}`),
      ...plan.failed.length > 12 ? [`    and ${plan.failed.length - 12} more: ${plan.failed.slice(12).map((entry) => entry.input).join(", ")}`] : []] : [],
    ...moves.repeats ? [`  Repeats skipped: ${moves.repeats}.`] : [],
    ...moves.leftOut ? [`  Left out: ${moves.leftOut}, past the ${MAX_BULK_ALERTS} one command adds.`] : [],
  ];
}

/** An event alert still waiting to go off, as `alerts list` says `active`: not paused, and not alerted for its coming event or level. */
export function eventRuleArmed(rule: EventAlertRule, now: number): boolean {
  if (rule.status !== "active") return false;
  const scheduled = readScheduledRule(rule);
  if (!scheduled) return !rule.triggeredAt;
  return scheduledAlertStatus(rule, scheduled.leadDays, scheduledToday(scheduled.target, now), scheduled.trigger) === "active";
}

/** One row of `alerts list`: a price alert as stored, or an event alert with its next date. */
export type AlertListRow = Record<string, unknown> & {
  id: string;
  kind: string;
  status: string;
};

export const AUDIT_COLUMNS = ["lastReadingFeed", "numeratorValue", "numeratorAsOf", "denominatorValue", "denominatorAsOf"] as const;

export function priceRow(alert: AlertRule): AlertListRow {
  const inputs = alert.metric?.kind === "rs_ratio" && !alert.lastCheckError ? alert.lastRatioInputs : undefined;
  return {
    ...alert, kind: alert.metric?.kind ?? (alert.move ? "move" : "price"), rule: alert.metric ? metricDescription(alert) : undefined,
    session: alertSessionLabel(alert),
    // A move's rule in the words it was added with: `up 3.00%`, `moves 0.50%`.
    ...alert.move ? { rule: `${moveRuleWords(alert)} from the previous close`, appOnly: true } : {},
    // The listing as it was kept: 7203:JPX, never 7203:JPX:JPX.
    target: alertListing({ symbol: alert.symbol, exchange: alert.exchange }),
    // The listing it is checked on, the currency its readings are in (none for a ratio, RSI or a multiple), and its
    // last reading in words with when it is from.
    listing: alertListing(alert), currency: alertReadingCurrency(alert),
    lastReading: alertReadingText(alert), lastReadingAt: isoUtc(alertReadingAt(alert)) || null,
    // What the reading is measured against: the slow average of a crossover, or the listing a ratio divides by.
    comparatorReading: alertComparatorReadingText(alert) || null,
    benchmarkListing: alertBenchmarkListing(alert) || null,
    lastReadingFeed: alertReadingFeed(alert),
    numeratorValue: inputs?.numerator ?? null,
    numeratorAsOf: isoUtc(inputs?.numeratorAt) || null,
    denominatorValue: inputs?.denominator ?? null,
    denominatorAsOf: isoUtc(inputs?.denominatorAt) || null,
  };
}

export function eventRow(
  rule: EventAlertRule, now: number, eventDate: string | null | undefined, check?: IvLevelCheck, cloud?: CloudRuleStates, signedIn = true,
  pro = signedIn,
): AlertListRow {
  const scheduled = readScheduledRule(rule);
  if (!scheduled) {
    const triggered = rule.status === "active" && rule.triggeredAt ? "triggered" : rule.status;
    // Without Pro, nothing checks options flow or an IV spike, signed in or not: it waits on Pro. Signed out,
    // nothing checks any other rule only a signed-in account gets checked: it waits on a sign-in, not on its event.
    const status = triggered !== "active" ? triggered
      : !pro && checkedOnlyWithPro(rule) ? NEEDS_PRO
      : !signedIn && checkedWhenSignedIn(rule) ? NEEDS_SIGN_IN : triggered;
    // An IV level is read by this app, so its last reading is this device's; Gloom Cloud reads the rest.
    const state = cloud?.states.get(rule.id);
    const reading = rule.kind === "iv_level" ? {
      lastReading: ivLevelCheckText(rule, check), delivery: IV_LEVEL_DELIVERY,
      lastReadingAt: check?.value != null ? isoUtc(check.quoteAt ? Date.parse(check.quoteAt) : check.checkedAt) || null : null,
      lastReadingFeed: check?.value != null ? check.source ?? "feed not recorded" : null,
    } : state ? {
      lastReading: ruleStateText(state),
      lastReadingAt: state.asOf ? isoUtc(Date.parse(state.asOf)) || null : null,
      lastReadingFeed: state.value != null && state.asOf ? "feed not recorded" : null,
    } : cloud?.failed ? {} : { lastReading: NOT_CHECKED_YET };
    return { id: rule.id, kind: rule.kind, target: eventAlertTarget(rule), status, createdAt: rule.createdAt,
      listing: eventRuleListing(rule), ...reading,
      ...check ? { lastCheck: check } : {}, ...rule.triggeredAt ? { triggeredAt: rule.triggeredAt } : {} };
  }
  const date = eventDate ?? null;
  return {
    id: rule.id,
    kind: rule.kind,
    target: scheduled.target.kind === "earnings" ? scheduled.target.symbol
      : scheduled.target.kind === "release" ? calendarEventLabel(scheduled.target) : scheduled.target.event.toUpperCase(),
    leadDays: scheduled.leadDays,
    when: scheduled.trigger === "results" ? "results" : "before",
    // CPI, FOMC and calendar releases also alert with their figures once they print.
    ...followsRelease(scheduled.target) ? { onRelease: true } : {},
    eventDate: date,
    status: scheduledAlertStatus({ ...rule, eventDate: date ?? undefined }, scheduled.leadDays, scheduledToday(scheduled.target, now), scheduled.trigger),
    createdAt: rule.createdAt,
    listing: scheduled.target.kind === "earnings" ? scheduled.target.exchange ? `${scheduled.target.symbol}:${scheduled.target.exchange}` : scheduled.target.symbol : "",
  };
}

/** Gloom Cloud's last reading of each rule it checks, as ALRT's Events tab shows them; `failed` when it could not be asked. */
export interface CloudRuleStates {
  states: Map<string, AlertRuleState>;
  failed: boolean;
  warning?: string;
}

/**
 * Gloom Cloud checks the event rules this app does not, for a signed-in account. With no session nothing has
 * read them, so they are not checked yet; with one (`session`, the app's saved one), their readings are Cloud's.
 * The command runs with that session from here on, as market commands do (`initMarketData`): it is set once and
 * never put back, so the earnings-date lookup running beside this never loses it midway.
 */
export async function cloudRuleStates(rules: readonly EventAlertRule[], session: string | null): Promise<CloudRuleStates> {
  const empty = { states: new Map<string, AlertRuleState>(), failed: false };
  if (!session || !rules.some(checkedWhenSignedIn)) return empty;
  apiClient.setSessionToken(session);
  try {
    const history = await fetchAlertHistory(0);
    return { states: new Map(history.states.map((state) => [state.ruleId, state])), failed: false };
  } catch (error) {
    return { ...empty, failed: true, warning: `Gloom Cloud's readings of event alerts could not be loaded: ${errorMessage(error)}` };
  }
}

/** The Gloom Cloud session the app saved after sign-in, as `fn` and market commands read with; null signed out. */
/** This device's readings of its move rules, as the app keeps them: never in the synced list. */
export function savedMoveChecks(config: Partial<Pick<ConfigContext, "persistence">>): Record<string, MoveCheck> {
  return readMoveChecks(config.persistence?.pluginState?.get(ALERTS_PLUGIN_ID, resumeStateKey(MOVE_CHECKS_KEY))?.value);
}

export function savedSession(config: Partial<Pick<ConfigContext, "persistence">>): string | null {
  const persistence = config.persistence;
  return apiClient.getSessionToken() ?? (persistence?.pluginState ? resolvePersistedCloudSessionToken({ persistence }) : null);
}

/** The listing a research rule follows (AAPL, ADYEN:AMS for a hiring rule); empty for one on no symbol. */
function eventRuleListing(rule: EventAlertRule): string {
  if (rule.target === "ticker") return rule.value;
  if (!isResearchAlertKind(rule.kind)) return "";
  const config = readResearchRule(rule.kind, rule.value);
  if (!config?.symbol) return "";
  return config.symbol.includes(":") || !config.exchange || config.exchange === "US" ? config.symbol : `${config.symbol}:${config.exchange}`;
}

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * One row as text and CSV give it. CSV keeps the columns it has always had in
 * their order, Triggered in ISO UTC, then Created (ISO UTC), the listing, its currency and the last
 * reading, in words and dated, the session it is read in, and what that
 * reading is measured against: the comparator's own reading and the
 * benchmark listing of a ratio or RRG rule.
 */
export function textRow(row: AlertListRow): Record<string, unknown> {
  const price = row.kind === "price";
  return {
    id: row.id,
    // A move says in its row that only the running app hears of it, as ALRT's Measure does.
    kind: price ? "Price" : row.kind === "move" ? measureLabel({ move: true }) : alertKindLabel(row.kind),
    target: row.target,
    // A level at the instrument's precision, in the unit its quote shows: below 1.3375, below 70.00p.
    trigger: row.rule ?? (price
      ? `${row.condition} ${alertPriceText(row as unknown as AlertRule, Number(row.targetPrice))}`
      : typeof row.leadDays === "number"
        ? scheduledTriggerText({ leadDays: row.leadDays, trigger: row.when === "results" ? "results" : "date", prints: row.onRelease === true })
        : ""),
    eventDate: typeof row.leadDays === "number" ? row.eventDate ?? (row.kind === "earnings_date" ? "waiting for next date" : "not known") : "",
    status: row.status,
    lastCheckedPrice: row.lastCheckedPrice,
    // ISO 8601 in UTC, as createdAt: a spreadsheet reads an epoch count as a number.
    triggeredAt: isoUtc(typeof row.triggeredAt === "number" ? row.triggeredAt : null),
    createdAt: isoUtc(typeof row.createdAt === "number" ? row.createdAt : null),
    listing: row.listing ?? "",
    currency: row.currency ?? "",
    lastReading: row.delivery ? `${row.delivery} · ${row.lastReading}` : row.lastReading ?? "",
    lastReadingAt: row.lastReadingAt ?? "",
    session: row.session ?? "",
    comparatorReading: row.comparatorReading ?? "",
    benchmarkListing: row.benchmarkListing ?? "",
    ...Object.fromEntries(AUDIT_COLUMNS.map((key) => [key, row[key] ?? ""])),
  };
}

/** The next event date of each scheduled rule: the saved one while it is still ahead, otherwise looked up. */
export async function listEventDates(
  rules: readonly EventAlertRule[],
  now: number,
  lookup: (targets: ScheduledEventTarget[]) => Promise<Map<string, ScheduledDateLookup>>,
): Promise<{ dates: Map<string, string | null>; warnings: string[] }> {
  const dates = new Map<string, string | null>();
  const stale: Array<{ rule: EventAlertRule; target: ScheduledEventTarget }> = [];
  for (const rule of rules) {
    const scheduled = readScheduledRule(rule);
    if (!scheduled) continue;
    if (rule.eventDate && rule.eventDate >= scheduledToday(scheduled.target, now)) dates.set(rule.id, rule.eventDate);
    else stale.push({ rule, target: scheduled.target });
  }
  if (stale.length === 0) return { dates, warnings: [] };
  const lookups = await lookup(stale.map((entry) => entry.target));
  const warnings = new Set<string>();
  for (const { rule, target } of stale) {
    const lookup = lookups.get(scheduledTargetKey(target));
    if (lookup && "date" in lookup) dates.set(rule.id, lookup.date);
    else if (lookup) warnings.add(`Next ${scheduledEventName(target)} date unavailable: ${lookup.error}`);
  }
  return { dates, warnings: [...warnings] };
}
