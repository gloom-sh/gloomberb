import type { TickerRecord } from "../../../../types/ticker";
import { canonicalTickerKey, displayTickerKey, parsePublicTickerKey } from "../../../../utils/exchanges";
import type { EventAlertAddResult, EventAlertWriter } from "../../app/alerts/event-alert-writer";
import { MAX_EVENT_ALERTS, type EventAlertRule } from "../../app/alerts/events";
import { earningsAlertExchange, earningsResultsAlertValues } from "../../app/alerts/research-builder";
import { readResearchRule } from "../../app/alerts/research-rules";
import { boardKey, boardRowOf, type BoardReport } from "./board-model";
import { getLanguage, t, tf } from "../../../../i18n";

/**
 * ERN on one of the person's portfolios or watchlists sets a results-out earnings alert on each of its
 * names with a report to come, in one go: what the confirm says before anything is saved, and what the toast says after.
 */

/** A name of the list with a report to come on the board, and the US listing an earnings alert on it follows. */
export interface ListAlertName {
  /** As the list keeps it, as the confirm names it. */
  name: string;
  /** Null for a listing abroad, which earnings alerts do not follow. */
  listing: { symbol: string; exchange: string } | null;
}

export interface ListAlertPlan {
  add: Array<{ name: string; symbol: string; exchange: string }>;
  /** Already followed by a results-out earnings alert. */
  already: string[];
  /** Listed abroad: earnings alerts follow US listings only. */
  abroad: string[];
  /** Past Add Event Alert's limit of event alerts. */
  overLimit: string[];
}

/** Names shown in a line of the confirm before the rest are counted, so a long list keeps it short on a narrow screen. */
const NAMES_SHOWN = 6;

/**
 * The listing an earnings alert on a saved row follows, read as every alert reads the row (its key
 * with its venue), with the exchange Add Event Alert takes for it: a US venue as its form names it (AAPL on NASDAQ, TCEHY over the counter on OTC), US for a bare symbol, which Add Event Alert then reads as any alert does, or null for a line abroad, which it refuses (BHP on ASX, SAP on XETRA, a vendor's 9988.HK).
 */
function earningsAlertListing(ticker: string, exchange: string | undefined): ListAlertName["listing"] {
  const key = canonicalTickerKey(ticker, exchange);
  const parsed = parsePublicTickerKey(key);
  if (parsed.exchange) {
    const venue = earningsAlertExchange(parsed.exchange);
    return venue ? { symbol: parsed.symbol, exchange: venue } : null;
  }
  return boardKey(key).includes(":") ? null : { symbol: parsed.symbol, exchange: "US" };
}

/** A line abroad as the board names it (0700.HK is 0700:HKEX), or by its saved venue (SAP on XETRA is SAP:XETRA). */
function abroadName(ticker: string, key: string): string {
  const typed = boardKey(ticker);
  return typed.includes(":") ? typed : displayTickerKey(key);
}

/**
 * The list's names with one of `reports` (the board's reports to come), once
 * each, the soonest report first and the largest company first on a day: the
 * order alerts are set in while the limit leaves room. A line abroad is named
 * with its venue, also when the board shows its report under the bare symbol.
 */
export function listAlertNames(records: Iterable<TickerRecord>, reports: readonly BoardReport[]): ListAlertName[] {
  const found = new Map<string, { entry: ListAlertName; report: BoardReport }>();
  const bare = (key: string) => parsePublicTickerKey(key).symbol.toUpperCase();
  for (const { metadata } of records) {
    const ticker = metadata.ticker.trim().toUpperCase();
    if (!ticker || found.has(ticker)) continue;
    const key = canonicalTickerKey(ticker, metadata.exchange);
    const listing = earningsAlertListing(ticker, metadata.exchange);
    const report = reports.find((candidate) => candidate.symbol.toUpperCase() === ticker || boardRowOf(candidate, ticker) || boardRowOf(candidate, key))
      ?? (listing ? undefined : reports.find((candidate) => bare(candidate.symbol) === bare(boardKey(key))));
    if (report) found.set(ticker, { entry: { name: listing ? ticker : abroadName(ticker, key), listing }, report });
  }
  return [...found.values()]
    .sort((left, right) => left.report.date.localeCompare(right.report.date)
      || (right.report.marketCap ?? 0) - (left.report.marketCap ?? 0) || left.entry.name.localeCompare(right.entry.name))
    .map(({ entry }) => entry);
}

/**
 * What a confirm adds of `names` beside the event alerts saved (`rules`): a
 * name whose listing a results-out earnings alert already follows is left
 * out, whatever venue that rule names (AAPL on US or NASDAQ is one listing),
 * as is a line abroad and, once Add Event Alert's limit is reached, the rest.
 */
export function planListAlerts(names: readonly ListAlertName[], rules: readonly EventAlertRule[], limit = MAX_EVENT_ALERTS): ListAlertPlan {
  const followed = new Set(rules.flatMap((rule) => {
    if (rule.kind !== "earnings_date") return [];
    const config = readResearchRule("earnings_date", rule.value);
    return config?.when === "results" && config.symbol ? [config.symbol.toUpperCase()] : [];
  }));
  const plan: ListAlertPlan = { add: [], already: [], abroad: [], overLimit: [] };
  const seen = new Set<string>();
  let room = Math.max(0, limit - rules.length);
  for (const { name, listing } of names) {
    if (!listing) {
      plan.abroad.push(name);
      continue;
    }
    const symbol = listing.symbol.toUpperCase();
    // Two rows of one listing (AAPL and AAPL:NASDAQ) are one alert.
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    if (followed.has(symbol)) plan.already.push(name);
    else if (room === 0) plan.overLimit.push(name);
    else {
      room -= 1;
      plan.add.push({ name, symbol, exchange: listing.exchange });
    }
  }
  return plan;
}

/** Add Event Alert's values for each alert the plan adds, as its form would send them. */
function listAlertValues(plan: ListAlertPlan): Array<Record<string, string>> {
  return plan.add.map(({ symbol, exchange }) => earningsResultsAlertValues(symbol, exchange));
}

/** AAPL, MSFT, NVDA, and past six names, how many more. */
function listAlertNamesText(names: readonly string[], shown = NAMES_SHOWN): string {
  return names.length <= shown
    ? names.join(", ")
    : tf("{names} +{count} more", { names: names.slice(0, shown).join(", "), count: names.length - shown });
}

/** One line for each reason a name is left out. */
function skippedLines(plan: ListAlertPlan, limit: number): string[] {
  return [
    plan.already.length ? tf("Already alerted: {names}", { names: listAlertNamesText(plan.already) }) : null,
    plan.abroad.length
      ? tf(plan.abroad.length === 1 ? "Not a US listing: {names}" : "Not US listings: {names}", { names: listAlertNamesText(plan.abroad) })
      : null,
    plan.overLimit.length ? tf("Past the {limit} event alert limit: {names}", { limit, names: listAlertNamesText(plan.overLimit) }) : null,
  ].filter((line): line is string => line !== null);
}

/** What Add Event Alert says of an alert it did not save, translated when it is one of its own refusals and verbatim otherwise. */
export function localizedListAlertRefusal(reason: string): string {
  if (["This event is already followed.", "Saved event alerts could not be read.", `Keep at most ${MAX_EVENT_ALERTS} event alerts.`].includes(reason)) return t(reason);
  const abroad = /^Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ\. (.+) is not one\.$/.exec(reason);
  return abroad
    ? tf("Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ. {listing} is not one.", { listing: abroad[1]! })
    : reason;
}

/** The confirm before anything is saved; null when the plan adds nothing, which `nothingToAddText` says instead. */
export function listAlertsConfirm(plan: ListAlertPlan, limit = MAX_EVENT_ALERTS): { title: string; body: string[]; confirmLabel: string } | null {
  const count = plan.add.length;
  if (count === 0) return null;
  return {
    title: tf(count === 1 ? "Set {count} earnings alert?" : "Set {count} earnings alerts?", { count }),
    body: [tf("When results are out: {names}", { names: listAlertNamesText(plan.add.map(({ name }) => name)) }), ...skippedLines(plan, limit)],
    confirmLabel: count === 1 ? t("Set alert") : tf("Set {count} alerts", { count }),
  };
}

/** Why nothing was offered: every name with a report to come is left out. */
export function nothingToAddText(plan: ListAlertPlan, limit = MAX_EVENT_ALERTS): string {
  const lines = skippedLines(plan, limit);
  if (lines.length === 0) return t("No reports to come from this list.");
  return tf("No earnings alerts to set. {lines}", { lines: getLanguage() === "zh-CN" ? `${lines.join("；")}。` : `${lines.join(". ")}.` });
}

/** The names Add Event Alert refused, by what it said of them. A Chinese line runs its clauses together under one full stop. */
function refusedText(refused: ReadonlyMap<string, readonly string[]>): string {
  const reasons = [...refused].map(([reason, names]) => ({ names: listAlertNamesText(names), said: localizedListAlertRefusal(reason) }));
  if (getLanguage() !== "zh-CN") return reasons.map(({ names, said }) => `${names}: ${said}`).join(" ");
  const text = reasons.map(({ names, said }) => `${names}：${said.replace(/。$/, "")}`).join("；");
  return !text || /[.!?]$/.test(text) ? text : `${text}。`;
}

/**
 * The toast once the confirmed alerts are saved, the names Add Event Alert
 * refused with what it said of them. Throws when none was saved, so the
 * confirm says why and stays open.
 */
function listAlertsResult(plan: ListAlertPlan, results: readonly EventAlertAddResult[]): { body: string; type: "success" | "info" } {
  const saved = results.filter((result) => "rule" in result).length;
  const refused = new Map<string, string[]>();
  results.forEach((result, index) => {
    if (!("error" in result)) return;
    const name = plan.add[index]?.name ?? "";
    refused.set(result.error, [...refused.get(result.error) ?? [], name]);
  });
  const reasons = refusedText(refused);
  if (saved === 0) {
    const none = t("No earnings alerts were saved.");
    throw new Error(getLanguage() === "zh-CN" ? `${none}${reasons}` : reasons || none);
  }
  return reasons
    ? { body: tf(saved === 1 ? "{saved} earnings alert saved. Not saved: {reasons}" : "{saved} earnings alerts saved. Not saved: {reasons}", { saved, reasons }), type: "info" }
    : { body: tf(saved === 1 ? "{saved} earnings alert saved." : "{saved} earnings alerts saved.", { saved }), type: "success" };
}

/**
 * Saves a confirmed list's alerts through `writer` (Add Event Alert's checks
 * and save), planned again from the alerts as they are now: one added or
 * synced while the confirm was open is left out and counts toward the limit.
 * Throws, so the confirm says why and stays open, when the alerts are off or
 * nothing is left to save or saved.
 */
export async function saveListAlerts(names: readonly ListAlertName[], writer: EventAlertWriter | null): Promise<{ body: string; type: "success" | "info" }> {
  const current = writer?.read();
  if (!writer || !current) throw new Error(t("Alerts are off."));
  if (current.error) throw new Error(localizedListAlertRefusal(current.error));
  const plan = planListAlerts(names, current.rules);
  if (plan.add.length === 0) throw new Error(nothingToAddText(plan));
  return listAlertsResult(plan, await writer.add(listAlertValues(plan)));
}
