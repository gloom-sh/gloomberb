import { MISSING_VALUE } from "../../../../utils/format";
import { closeBasis } from "./metric-model";
import { moveBasisText, movePercentText } from "./move";
/** `gloom fn ALRT`: the Alerts pane's three tabs as reports. */
import type { HeadlessPaneColumn, HeadlessPaneContext, HeadlessPaneDefinition, HeadlessPaneRow, HeadlessRowsResult } from "../../../../types/headless";
import type { PaneLock } from "../../../../types/plugin";
import { refusedLock } from "../../shared/cloud-denied";
import { ALERT_TABS, ALERTS_PLUGIN_ID } from "./constants";
import { eventWhen, needsSignInNote, ruleState } from "./event-rows";
import { checkedOnlyWithPro, checksProRules, needsProNote } from "./pro-rules";
import { parseInstant, readerTimeZone } from "../../../../utils/utc-time";
import { eventAlertTarget, type EventAlertRule } from "./events";
import {
  alertBenchmarkListing,
  alertComparatorReadingText,
  alertDisplayPrice,
  alertListing,
  alertMinute,
  alertReadingCurrency,
  isoUtc,
  measureLabel,
  triggerLabel,
  formatAlertDistance,
  formatAlertHistoryValue,
  formatAlertTargetPrice,
  formatCurrentPrice,
  formatMetricReading,
  formatQuoteChecked,
  readingSessionWords,
  relativeTime,
} from "./format";
import { alertPriceText } from "./price-text";
import { firedLogStateKey, firedAlertTime, quoteSourceWords, readFiredAlerts } from "./fired-log";
import { alertKindLabel, validateAlertHistory, type AlertHistory, type AlertHistoryItem } from "./history";
import { ALERT_HISTORY_VIA, mergeAlertHistory, type AlertHistoryRow } from "./history-rows";
import { IV_LEVEL_CHECKS_KEY, ivLevelCheckText, readIvLevelChecks, type IvLevelCheck } from "./iv-level";
import { readScheduledRule, scheduledEventName } from "./scheduled";
import { readAlertStores } from "./storage";
import { MOVE_CHECKS_KEY, readMoveChecks, withMoveChecks } from "./move-checks";
import type { AlertRule } from "./types";
import { alertSessionLabel } from "./session";
import { controlledSpotRateNote, fxSymbolSpotRate } from "../../../../market-data/depositary-pair";
import { errorMessage } from "../../../../utils/errors";

type AlertsTab = "prices" | "events" | "history";

/** Pages of history one report reads; the pane reads more as it is scrolled. */
const HISTORY_PAGES = 5;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const asAlert = (row: HeadlessPaneRow) => row as unknown as AlertRule;
const text = (value: unknown) => (typeof value === "string" && value ? value : "");

const percent = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)}%` : "");
const instant = (value: unknown) => (typeof value === "number" ? firedAlertTime(value) ?? "" : "");

/**
 * The text report words each cell as the pane does: the quote's age and feed, the distance signed.
 * CSV and JSON keep the stored numbers, with Away in %, and the quote's own time and feed in Quote
 * and Quote source, apart from when the app last checked the alert.
 */
const PRICE_COLUMNS: HeadlessPaneColumn[] = [
  { key: "status", header: "State", format: (value) => (value === "triggered" ? "Triggered" : "Active") },
  // The listing as it was kept: 7203:JPX, never 7203:JPX:JPX for a rule an older version saved with its venue twice.
  { key: "symbol", header: "Symbol", format: (value, row) => alertListing({ symbol: text(value), exchange: text(row.exchange) || text(row.lastQuoteExchange) || undefined }) },
  { key: "metric", header: "Measure", format: (_value, row) => measureLabel(asAlert(row)) },
  { key: "lastCheckedPrice", header: "Current", align: "right", textFormat: (_value, row) => formatCurrentPrice(asAlert(row), 14) },
  { key: "targetPrice", header: "Target", align: "right", textFormat: (_value, row) => formatAlertTargetPrice(asAlert(row), 14) },
  { key: "awayPercent", header: "Away", align: "right", format: percent, textFormat: (_value, row) => formatAlertDistance(asAlert(row)) },
  { key: "condition", header: "Trigger", format: (value, row) => triggerLabel({ ...asAlert(row), condition: value as AlertRule["condition"] }) },
  // The quote's own time to the minute (◷ when delayed), or the close a daily rule read, as the pane's cell says it.
  { key: "quoteAt", header: "Quote", textFormat: (_value, row) => formatQuoteChecked(asAlert(row)) },
  { key: "quoteSource", header: "Quote source" },
  { key: "lastCheckedAt", header: "Checked", format: instant },
  { key: "triggeredAt", header: "Alerted", format: instant, textFormat: (value) => (typeof value === "number" ? relativeTime(value) : MISSING_VALUE) },
  // After the columns exports have always had: when the rule was made, and the currency of its listing.
  // To the second, as `alerts list` and the pane's detail write it: exports draw a stored millisecond time to the millisecond.
  { key: "created", header: "Created" },
  { key: "listing", header: "Listing" },
  { key: "currency", header: "Currency" },
  // A measure's last reading in words, last so the columns before it keep their places: an RRG quadrant with the strength and momentum that place it,
  // a move with its close, and a price or move read off a pre-market, after-hours or overnight print with that session, as `alerts list` says it.
  { key: "reading", header: "Reading" },
  { key: "session", header: "Session" },
  // What the reading is measured against, as `alerts list --csv` gives it: a crossover's slow average, a ratio's benchmark listing.
  { key: "comparatorReading", header: "Against" },
  { key: "benchmarkListing", header: "Benchmark" },
];
/** The terminal table keeps the pane's columns: the Quote cell already says the quote's age and feed, and Cur distinguishes lines on the same venue. */
const PRICE_TEXT_COLUMNS: HeadlessPaneColumn[] = [
  ...PRICE_COLUMNS.filter((column) => !["quoteSource", "lastCheckedAt", "created", "listing", "currency", "reading", "comparatorReading", "benchmarkListing"]
    .includes(column.key)).flatMap((column) => {
      if (column.key === "symbol") return [column, { key: "currency", header: "Cur", textFormat: (value: unknown) => text(value) || MISSING_VALUE }];
      if (column.key === "quoteAt") return [{ ...column, header: "Quote (UTC)", clockHeader: "Quote" }];
      return [column];
    }),
  // When it was made, to the minute, as the pane's Since says it.
  { key: "createdAt", header: "Since (UTC)", clockHeader: "Since", textFormat: (value) => (typeof value === "number" ? alertMinute(value) : "") },
];

const EVENT_COLUMNS: HeadlessPaneColumn[] = [
  { key: "event", header: "Event" },
  { key: "following", header: "Following" },
  { key: "eventDate", header: "Event date", textFormat: (value, row) => text(value) || (row.kind === "earnings_date" ? "waiting for next date" : row.leadDays == null ? "" : "not known yet") },
  // A results alert waits for the report instead of a lead time.
  { key: "leadDays", header: "Days before", align: "right", textFormat: (value, row) => (row.when === "results" ? "results" : value == null ? MISSING_VALUE : String(value)) },
  { key: "state", header: "State" },
  { key: "since", header: "Since" },
];

const minute = (value: unknown) => text(value).slice(0, 16).replace("T", " ");
/** `minute` on the reader's clock, for the text, whose header names the zone. */
const readerMinute = (value: unknown) => text(value) ? alertMinute(parseInstant(text(value))) : "";
const valueText = (value: unknown, row: HeadlessPaneRow) => formatAlertHistoryValue(
  typeof value === "number" ? value : null, text(row.kind), text(row.unit),
) ?? "";

/**
 * One line per alert, the app's and Gloom Cloud's together, newest first: when it went off, what
 * sent it, the rule, the figure in its unit, and the quote behind it with its own time and feed.
 */
const HISTORY_COLUMNS: HeadlessPaneColumn[] = [
  { key: "time", header: "Time (UTC)", clockHeader: "Time", format: minute, textFormat: readerMinute },
  { key: "via", header: "Via" },
  { key: "event", header: "Event" },
  { key: "alert", header: "Alert" },
  { key: "value", header: "Value", align: "right", unitKey: "unit", textFormat: valueText },
  { key: "quoteAt", header: "Quote time (UTC)", clockHeader: "Quote time", format: minute, textFormat: readerMinute },
  { key: "quoteSource", header: "Quote source" },
  { key: "detail", header: "Detail", shrink: true },
];
const HISTORY_TEXT_COLUMNS = HISTORY_COLUMNS.filter((column) => column.key !== "via");

/** A price alert as the Prices table lists it: the stored fields, without the quote's provider id, the distance to target, and its quote's own time and feed. */
function priceRow(alert: AlertRule): HeadlessPaneRow {
  const { lastQuoteProviderId: _provider, ...stored } = alert;
  const price = alert.lastCheckError ? null : alertDisplayPrice(alert);
  const away = price == null || !Number.isFinite(price) || price === 0 || alert.metric?.kind === "rrg" || alert.move ? null : (((alert.lastCheckedTarget ?? alert.targetPrice) - price) / price) * 100;
  const quoted = !alert.lastCheckError;
  const target = alert.lastCheckedTarget ?? alert.targetPrice;
  const session = readingSessionWords(alert);
  return {
    ...stored,
    session: alertSessionLabel(alert),
    awayPercent: away != null && Number.isFinite(away) ? Number(away.toFixed(2)) : null,
    quoteAt: quoted ? firedAlertTime(alert.lastQuoteUpdatedAt) : null,
    quoteSource: quoted ? alert.metric && closeBasis(alert.metric) || quoteSourceWords(alert.lastQuoteSource) : null,
    created: isoUtc(alert.createdAt) || null,
    listing: alertListing(alert),
    // The currency its readings are in: none for a ratio, RSI or a multiple.
    currency: alertReadingCurrency(alert),
    reading: alert.metric && price != null && Number.isFinite(price) && Number.isFinite(target) ? formatMetricReading(alert.metric, { value: price, target })
      // A move, with the session of the print it was read off and the close it is measured from, as `alerts list` words it.
      : alert.move && price != null && Number.isFinite(price) ? `${movePercentText(price)}${session} ${moveBasisText(alert.lastMoveBasis)}`
      // A price read off a pre-market, after-hours or overnight print says so, as `alerts list` does: 508.17 after hours.
      : session && price != null && Number.isFinite(price) ? `${alertPriceText(alert, price)}${session}` : null,
    comparatorReading: alertComparatorReadingText(alert) || null,
    benchmarkListing: alertBenchmarkListing(alert) || null,
  };
}

/** Active alerts first, then the ones that went off, latest first, as the pane orders them. */
function pricesResult(alerts: readonly AlertRule[], error: string | null, events: number): HeadlessRowsResult {
  const active = alerts.filter((alert) => alert.status === "active");
  const triggered = alerts.filter((alert) => alert.status === "triggered").sort((a, b) => (b.triggeredAt ?? 0) - (a.triggeredAt ?? 0));
  const fxControlNotes = [...new Set(alerts.flatMap((alert) => {
    const control = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
    const note = control ? controlledSpotRateNote([control.currency]) : null;
    return note ? [note] : [];
  }))];
  const notes = [
    ...fxControlNotes,
    ...events > 0 ? [`${plural(events, "event alert")} not listed here: gloom fn ALRT --tab events`] : [],
  ];
  return {
    columns: PRICE_COLUMNS,
    textColumns: PRICE_TEXT_COLUMNS,
    rows: [...active, ...triggered].map(priceRow),
    empty: "No level alerts. Add one with gloom alerts add AAPL above 400.",
    ...(error ? { errors: [error], complete: false } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/** An event alert as the Events table lists it: a scheduled one with its event date and lead time apart. */
function eventRow(rule: EventAlertRule, now: number, checks: Record<string, IvLevelCheck>, signedIn: boolean, pro: boolean, readerZone: string | null = null): HeadlessPaneRow {
  const scheduled = readScheduledRule(rule);
  return {
    id: rule.id,
    kind: rule.kind,
    event: alertKindLabel(rule.kind),
    following: scheduled ? scheduledEventName(scheduled.target) : eventAlertTarget(rule),
    // A release's day with its print time in UTC, and on the reader's clock when they set a zone.
    eventDate: scheduled && rule.eventDate ? eventWhen(rule, readerZone) : null,
    leadDays: scheduled?.leadDays ?? null,
    ...(scheduled?.trigger === "results" ? { when: "results" } : {}),
    state: ruleState(rule, now, signedIn, pro),
    since: new Date(rule.createdAt).toISOString().slice(0, 10),
    // An IV level's last reading, or why there was none, on its own row.
    ...rule.kind === "iv_level" ? { lastCheck: ivLevelCheckText(rule, checks[rule.id]) } : {},
  };
}

function eventsResult(
  rules: readonly EventAlertRule[], error: string | null, checks: Record<string, IvLevelCheck>, signedIn: boolean, pro: boolean,
  readerZone: string | null = null,
): HeadlessRowsResult {
  const now = Date.now();
  const checked = rules.some((rule) => rule.kind === "iv_level");
  const rows = [...rules].sort((a, b) => b.createdAt - a.createdAt).map((rule) => eventRow(rule, now, checks, signedIn, pro, readerZone));
  // Signed out, the rules only a signed-in account gets checked say so on their rows, and once what to do.
  const waiting = rows.filter((row) => row.state === "Needs sign-in").length;
  // Options flow and IV spikes are checked only with Pro, which their rows say without it; the list says it once either way.
  const proRules = rules.filter(checkedOnlyWithPro);
  const notes = [...waiting ? [needsSignInNote(waiting)] : [],
    ...proRules.length ? [needsProNote(proRules, rows.filter((row) => row.state === "Needs Pro").length)] : []];
  return {
    // A Last check column only when an IV level rule has a reading to show.
    columns: checked ? [...EVENT_COLUMNS.slice(0, -2), { key: "lastCheck", header: "Last check" }, ...EVENT_COLUMNS.slice(-2)] : EVENT_COLUMNS,
    rows,
    empty: "No event alerts. Add one with gloom alerts add CRWV earnings --days 3, gloom alerts add CPI --days 1 or gloom alerts add CN PMI.",
    ...(error ? { errors: [error], complete: false } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/** One alert that went off: fired by this app, delivered by Gloom Cloud, or both, on one line. */
function historyRow(row: AlertHistoryRow): HeadlessPaneRow {
  return {
    id: row.fired?.id ?? row.delivered?.id ?? row.id, time: row.time, via: ALERT_HISTORY_VIA[row.via], kind: row.kind,
    event: alertKindLabel(row.kind), alert: row.alert, value: row.value, unit: row.unit, quoteAt: row.quoteAt,
    quoteSource: row.source, detail: row.detail,
  };
}

/** What a signed-out read of History adds: only this device's own alerts are listed. */
export function alertHistoryLockNote({ verifyEmail }: PaneLock): string {
  const account = verifyEmail
    ? "verify your email (Ctrl+P, Resend Verification Email)"
    : "log in or sign up free from the command bar (Ctrl+P, Log In or Sign Up)";
  return [
    `Only the alerts this app fired are listed: the ones Gloom Cloud delivered to your phone or email over the last 90 days need a free Gloom sign-in${verifyEmail ? " with a verified email" : ""}.`,
    `To add them, open the app (gloom), ${account}; gloom fn ALRT --tab history then reads with that session.`,
  ].join("\n");
}

function headlessFiredLogKey(ctx: HeadlessPaneContext): string | null {
  const token = ctx.apiClient.getSessionToken?.() ?? null;
  if (!token) return firedLogStateKey(null);
  const current = ctx.apiClient.getCurrentUser?.() ?? null;
  if (current?.id) return firedLogStateKey(current.id);
  for (const key of ["resume:session", "session"] as const) {
    const saved = ctx.readSavedState?.<{ sessionToken?: unknown; user?: { id?: unknown } | null }>("gloomberb-cloud", key, 1)?.value;
    if (saved && saved.sessionToken === token && typeof saved.user?.id === "string" && saved.user.id) {
      return firedLogStateKey(saved.user.id);
    }
  }
  return null;
}

/** The app's own fired alerts, newest first, with Gloom Cloud's deliveries merged in when the session can read them. */
async function historyResult(ctx: HeadlessPaneContext): Promise<HeadlessRowsResult> {
  const logKey = headlessFiredLogKey(ctx);
  const fired = logKey ? readFiredAlerts(ctx.readDeviceState?.(ALERTS_PLUGIN_ID, logKey)) : [];
  const items: AlertHistoryItem[] = [];
  let first: AlertHistory | null = null;
  let more = false;
  let refused: string | null = null;
  let failed: string | null = null;
  try {
    for (let offset: number | null = 0, page = 0; offset != null; page += 1) {
      if (page === HISTORY_PAGES) {
        more = true;
        break;
      }
      const history: AlertHistory = validateAlertHistory(await ctx.apiClient.getMobileAlertHistory<unknown>(offset));
      first ??= history;
      if (history.status === "unavailable") break;
      items.push(...history.items);
      offset = history.hasMore ? history.nextOffset : null;
    }
  } catch (error) {
    // Signed out, the app's own log is the history; any other failure is said beside it.
    const lock = refusedLock(error);
    if (lock?.gate === "sign-in") refused = alertHistoryLockNote({ ...lock, symbol: null, token: "ALRT" });
    else failed = errorMessage(error);
  }
  const unavailable = first?.status === "unavailable";
  const rows = mergeAlertHistory(fired, items).map(historyRow);
  const errors = [...unavailable ? [first?.warning ?? "Delivered alerts are unavailable."] : [], ...failed ? [`Delivered alerts: ${failed}`] : []];
  const notes = [
    ...refused ? [refused] : [],
    ...more ? [`Showing the latest ${items.length} delivered alerts; the pane loads older ones as you scroll.`] : [],
  ];
  return {
    columns: HISTORY_COLUMNS,
    textColumns: HISTORY_TEXT_COLUMNS,
    rows,
    empty: refused ? "This app has fired no alerts yet." : "No alerts fired by this app or delivered in the last 90 days.",
    freshness: { source: first ? "This app and Gloom Cloud" : "This app", status: "not-a-feed", basis: "fired and delivered alerts", ...(first ? { asOf: first.asOf } : {}) },
    ...(errors.length ? { errors, complete: false } : {}),
    ...(notes.length ? { notes } : {}),
    metadata: { deviceEnabled: first?.deviceEnabled ?? null },
  };
}

export const alertsHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  description: "Your alerts: price, valuation and daily technical alerts with current price and distance to target, event alerts (earnings, CPI, FOMC and other economic calendar releases, filings, news, IV levels, market moves) or the alerts that went off, from this app and, signed in, Gloom Cloud.",
  freshness: { source: "Your alerts", status: "not-a-feed", basis: "your alert rules" },
  argument: { kind: "none" },
  shotDeviceState: [firedLogStateKey(null), MOVE_CHECKS_KEY, IV_LEVEL_CHECKS_KEY].map((key) => ({ pluginId: ALERTS_PLUGIN_ID, key })),
  options: [{
    key: "tab",
    description: "Alerts tab: prices, events or history (alerts that went off; Gloom Cloud's deliveries when signed in).",
    type: "enum",
    values: ALERT_TABS,
    defaultValue: "prices",
    example: "--tab events",
    pluginState: { pluginId: ALERTS_PLUGIN_ID, key: "tab" },
  }],
  discovery: {
    screenshotReadiness: "live-dom",
    dataRequirements: ["Your saved alerts and this device's log of fired alerts; History adds Gloom Cloud's deliveries when signed in"],
    limitations: ["Current price and quote time are what the app or `gloom alerts add` saved at the last check; an alert neither has read says not checked yet."],
  },
  describe: (args) => `Alerts | ${String(args.options.tab ?? "prices")}`,
  async load(args, ctx) {
    const tab = (args.options.tab ?? "prices") as AlertsTab;
    if (tab === "history") return historyResult(ctx);
    const { alerts, alertsError, events } = readAlertStores(ctx.config);
    return tab === "events"
      ? eventsResult(events.rules, events.error, readIvLevelChecks(ctx.readDeviceState?.(ALERTS_PLUGIN_ID, IV_LEVEL_CHECKS_KEY)), !!ctx.apiClient.getSessionToken?.(),
        checksProRules(!!ctx.apiClient.getSessionToken?.(), ctx.apiClient.getCurrentUser?.()), readerTimeZone(ctx.config.timezone))
      // A move rule with this device's last reading of it, and whether it went off this session.
      : pricesResult(withMoveChecks(alerts, readMoveChecks(ctx.readDeviceState?.(ALERTS_PLUGIN_ID, MOVE_CHECKS_KEY))), alertsError, events.rules.length);
  },
};
