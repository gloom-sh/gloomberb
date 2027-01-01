import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { changeBasisLabel, EXTENDED_PRINT_WORDS } from "../../../../market-data/market/change-basis";
import { EXTENDED_SESSION_MARKS } from "../../../../market-data/market/status";
import { formatDay } from "../../../../utils/day-format";
import { formatReaderClockLabel, parseInstant, readerDate } from "../../../../utils/utc-time";
import { localizedUiErrorInLanguage } from "../../../../utils/ui-error-text";
import { formatAlertDescription, levelAlreadyMet } from "./alert-engine";
import { alertPriceWithCurrency, alertQuoteTime } from "./price-text";
import { ALERT_TABS } from "./constants";
import { eventAlertTarget, type EventAlertRule } from "./events";
import { eventWhen, ruleTarget } from "./event-rows";
import {
  alertListing,
  conditionLabel,
  formatAlertTargetPrice,
  formatCurrentPrice,
  formatQuoteChecked,
  measureLabel,
  quoteAsOfText,
  readingSessionWords,
  relativeTime,
  triggerLabel,
} from "./format";
import { alertKindLabel, ruleStateText, type AlertRuleState } from "./history";
import { ivLevelCheckText, type IvLevelCheck } from "./iv-level";
import { closeBasis, type AlertMetric } from "./metric-model";
import { moveBasisText } from "./move";
import { formatIvLevel, formatPremium, IV_LEVEL_NAMES, MACRO_EVENT_NAMES } from "./research-builder";
import { isResearchAlertKind, readResearchRule, type IvLevelMetric, type MacroAlertEvent, type ResearchAlertConfig } from "./research-rules";
import { readScheduledRule } from "./scheduled";
import { alertSessionLabel } from "./session";
import type { AlertRule } from "./types";
import { alertsTemplate, alertsText } from "./words";

/**
 * What the Alerts pane draws, in Simplified Chinese; every other language keeps the English that lists, reports,
 * CSV and notifications share. The words are in the dictionary under `alerts:`; what a rule does is put together
 * here from its fields, never read back from the English.
 */
export function displayAlertTabs(language: AppLanguage = getLanguage()) {
  return ALERT_TABS.map((tab) => ({ ...tab, label: alertsText(tab.label, language) }));
}

/** Alerts as they look once set, under the empty list. */
export function displayAlertExample(language: AppLanguage = getLanguage()) {
  return {
    columns: [
      { label: alertsText("Symbol", language), width: 8 },
      { label: alertsText("Alert", language), width: 26 },
      { label: alertsText("Status", language), width: 14 },
    ],
    rows: [
      ["NVDA", alertsTemplate("Price above {price}", { price: "$150.00" }, language), alertsText("Watching", language)],
      ["AAPL", alertsTemplate("Moves {percent} in a day", { percent: "5%" }, language), alertsText("Watching", language)],
      ["EURUSD", alertsTemplate("Price below {price}", { price: "1.0500" }, language), alertsText("Triggered", language)],
    ],
  };
}

/** Chinese words run on; a figure, a ticker or a Latin word beside them takes a space. */
function phrase(...parts: string[]): string {
  return parts.reduce((text, part) => (
    /[\x21-\x7e]$/.test(text) || /^[\x21-\x7e±≥]/.test(part) ? `${text} ${part}` : text + part
  ));
}

const capitalized = (word: string) => `${word[0]!.toUpperCase()}${word.slice(1)}`;

export function displayRelativeTime(ts: number, language: AppLanguage = getLanguage()): string {
  const age = relativeTime(ts);
  const [, count, unit] = /^(\d+)([smhd]) ago$/.exec(age) ?? [];
  if (language !== "zh-CN" || !count || !unit) return age;
  return formatTemplate(tcInLanguage(language, "", "{count}{unit} ago"), { count, unit: tcInLanguage(language, "age-unit", unit) });
}

function metricNameText(metric: AlertMetric, language: AppLanguage): string {
  switch (metric.kind) {
    case "rs_ratio": return alertsTemplate("Ratio to {benchmark}", { benchmark: metric.benchmark }, language);
    case "rrg": return alertsTemplate("RRG vs {benchmark}", { benchmark: metric.benchmark }, language);
    case "ma_cross": return alertsTemplate("{period}-day MA", { period: metric.period }, language);
    default: return alertsText(measureLabel({ metric }), language);
  }
}

/** The Measure cell: Price, Move, or the measure's name. */
export function displayMeasureLabel(alert: Pick<AlertRule, "move" | "metric">, language: AppLanguage = getLanguage()): string {
  if (language === "zh-CN" && alert.metric) return metricNameText(alert.metric, language);
  return alertsText(measureLabel(alert), language);
}

/** Only the form notice uses these words; the rule, log and export keep their canonical values. */
export function priceAlertNotice(
  alert: AlertRule,
  current: number | undefined,
  perShare: boolean,
  eligible: boolean,
  language: AppLanguage = getLanguage(),
): string | undefined {
  if (language !== "zh-CN" || alert.move || alert.metric) return;
  const target = alertPriceWithCurrency(alert, alert.targetPrice);
  const rule = alertsTemplate(perShare
    ? "Alert set. {listing} {condition} {target} per share."
    : "Alert set. {listing} {condition} {target}.", {
    listing: alertListing(alert), condition: displayTriggerLabel(alert, language), target,
  }, language);
  const session = readingSessionWords(alert).trim();
  const reading = current === undefined
    ? alertsText("Waiting for a regular-hours quote.", language)
    : alertsTemplate("Current price {price} · {time}.", {
      price: [alertPriceWithCurrency(alert, current), session && alertsText(session, language)].filter(Boolean).join(" "),
      time: alertsText(alertQuoteTime(alert.lastQuoteUpdatedAt), language),
    }, language);
  const met = current !== undefined && levelAlreadyMet(alert.condition, current, alert.targetPrice)
    ? alertsText(eligible ? "Already met. Alerts at the next check." : "Already met. Alerts next regular session.", language) : "";
  return [rule, reading, met, alertsText("Price alert delivery", language)].join("");
}

export function duplicateAlertNotice(alert: AlertRule, id: string, language: AppLanguage = getLanguage()): string {
  if (language === "zh-CN" && !alert.metric && !alert.move) {
    return alertsTemplate("{listing} already has this alert ({id}). Nothing was added.", { listing: alertListing(alert), id }, language);
  }
  return `${formatAlertDescription(alert)} already exists (alert ${id}). Nothing was added.`;
}

/** The Trigger cell: Above, Below, Cross; Moves, Up or Down; Cross above or below; Enters. */
export function displayTriggerLabel(alert: Pick<AlertRule, "condition" | "move" | "metric">, language: AppLanguage = getLanguage()): string {
  return alertsText(triggerLabel(alert), language);
}

/** The Target cell: a price, a percent, a multiple, the average a close is held to, or the quadrant entered. */
export function displayAlertTargetPrice(alert: AlertRule, maxWidth = 9, language: AppLanguage = getLanguage()): string {
  const target = formatAlertTargetPrice(alert, maxWidth);
  const metric = alert.metric;
  if (metric?.kind === "rrg") return alertsText(target, language);
  if (metric?.kind === "ma_cross") return alertsTemplate("{period}-day MA", { period: metric.slowPeriod }, language);
  if (metric?.kind === "close_ma") return alertsTemplate("{period}-day MA", { period: metric.period }, language);
  return target;
}

/**
 * The rule in words, as its confirmations write it. A price keeps its sign (`AAPL > 200.00`); a move says it is
 * measured from the previous close, and a daily or weekly rule which close it is checked on.
 */
export function displayAlertDescription(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || (!alert.metric && !alert.move)) return formatAlertDescription(alert);
  if (alert.move) {
    const template = alert.condition === "crosses" ? "{listing} moves {percent} from the previous close"
      : alert.condition === "above" ? "{listing} up {percent} from the previous close" : "{listing} down {percent} from the previous close";
    const listing = alertListing(alert);
    return alertsTemplate(template, { listing, percent: `${Number(alert.targetPrice.toFixed(2)).toFixed(2)}%` }, language);
  }
  const metric = alert.metric!;
  const basis = closeBasis(metric);
  const trigger = metric.kind === "ma_cross" || metric.kind === "rrg" ? triggerLabel(alert) : conditionLabel(alert.condition);
  const target = metric.kind === "rrg" ? alertsTemplate("the {quadrant} quadrant", { quadrant: alertsText(capitalized(metric.quadrant), language) }, language)
    : metric.kind === "ma_cross" || metric.kind === "close_ma" ? displayAlertTargetPrice(alert, 24, language) : String(alert.targetPrice);
  return `${phrase(alert.symbol, metricNameText(metric, language), alertsText(trigger, language), target)}${basis ? ` · ${alertsText(`on ${basis}`, language)}` : ""}`;
}

/** "AAPL above 400.00", "GBPUSD=X moves 0.50% from the previous close": the rule, which titles its detail. */
export function displayAlertTitle(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (alert.metric || alert.move) return displayAlertDescription(alert, language);
  const listing = alertListing(alert);
  const condition = conditionLabel(alert.condition);
  return `${listing} ${language === "zh-CN" ? alertsText(condition, language) : condition.toLowerCase()} ${formatAlertTargetPrice(alert, 24)}`;
}

export function displayCurrentPrice(
  alert: AlertRule,
  maxWidth = 9,
  options: { words?: boolean } = {},
  language: AppLanguage = getLanguage(),
): string {
  const current = formatCurrentPrice(alert, maxWidth, options);
  const session = options.words && !alert.metric ? alert.lastQuoteSession : undefined;
  const words = session ? EXTENDED_PRINT_WORDS[session] : null;
  if (language === "zh-CN" && words && current.endsWith(` ${words}`)) return current.slice(0, -words.length) + alertsText(words, language);
  // No quote, US only, Bar gap, No data and the quadrants; a figure is no key.
  return alertsText(current, language);
}

export function displayAlertSessionLabel(
  alert: Pick<AlertRule, "symbol" | "exchange" | "regularHoursOnly" | "metric">,
  short = false,
  language: AppLanguage = getLanguage(),
): string {
  return alertsText(alertSessionLabel(alert, short), language);
}

/** The Quote cell: the quote's time and session, a daily rule's settled close, or why there is none. */
export function displayQuoteChecked(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  const text = formatQuoteChecked(alert);
  if (language !== "zh-CN") return text;
  if (alert.metric && closeBasis(alert.metric)) {
    // `10月26日收盘`, `10月23日周收盘`, or `按日收盘` before a first check.
    return alertsText(text, language).replace(/ (close|weekly)$/, (_match, word: string) => alertsText(word === "weekly" ? "weekly close" : "close", language));
  }
  if (!alert.lastCheckError && alert.lastQuoteUpdatedAt) {
    const session = alert.lastQuoteSession;
    if (session) return text.replace(new RegExp(` ${EXTENDED_SESSION_MARKS[session]}$`), ` ${alertsText(EXTENDED_PRINT_WORDS[session], language)}`);
    return text.replace(/ close$/, ` ${alertsText("close", language)}`);
  }
  if (!alert.lastCheckError && alert.lastCheckedAt) return alertsTemplate("Checked {age}", { age: displayRelativeTime(alert.lastCheckedAt, language) }, language);
  return alertsText(text, language);
}

/** The detail's Quote line: `2026-11-20T23:20:59Z · 盘后 · 延迟`, or the close a daily rule read. */
export function displayQuoteAsOfText(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return quoteAsOfText(alert);
  const basis = alert.metric ? closeBasis(alert.metric) : null;
  if (!alert.lastCheckError && basis && alert.lastDailyClose) return `${alert.lastDailyClose} ${alertsText(basis === "weekly close" ? basis : "close", language)}`;
  if (alert.lastCheckError || basis || !alert.lastQuoteUpdatedAt) return displayQuoteChecked(alert, language);
  return quoteAsOfText(alert).split(" · ").map((part, index) => index === 0 ? part : alertsText(part, language)).join(" · ");
}

/** What a move is measured from, after a label that says From: `Thu 5 Nov close`. */
export function displayMoveBasisText(basis: AlertRule["lastMoveBasis"], now = Date.now(), language: AppLanguage = getLanguage()): string {
  return language === "zh-CN"
    ? changeBasisLabel(basis ?? { kind: "previous close" }, now, language)
    : moveBasisText(basis, now).replace(/^vs /, "");
}

export function displayAlertAwaitingText(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  const basis = alert.metric ? closeBasis(alert.metric) : null;
  return basis ? alertsText(`Awaiting ${basis}`, language) : "";
}

/** The catalyst poll's status copy; an error it met is shown as it came. */
export function displayCatalystStatus(status: string, language: AppLanguage = getLanguage()): string {
  const [, time] = /^Catalysts checked (.+)$/.exec(status) ?? [];
  return time ? alertsTemplate("Catalysts checked {time}", { time }, language) : alertsText(status, language);
}

/** The State cell: a valuation or daily rule its last check could not judge is Blocked. */
export function alertRowStatus(alert: Pick<AlertRule, "status" | "lastCheckError" | "metric">): string {
  return alert.status === "triggered" ? "Triggered" : alert.lastCheckError && alert.metric ? "Blocked" : "Active";
}

export function displayPriceAlertError(error: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return error;
  const provider = /^No quote provider available for ([^\s]+)$/.exec(error);
  if (provider) return alertsTemplate("No quote provider available for {symbol}", { symbol: provider[1]! }, language);
  const service = /^Gloom's data service did not answer for ([^\s]+)\. (Try again in a moment\.|Its source timed out; try again in a moment\.)$/.exec(error);
  if (service) return alertsTemplate(service[2]!.startsWith("Its source")
    ? "Quote source timed out for {symbol}." : "Quote service did not answer for {symbol}.", { symbol: service[1]! }, language);
  return displayAlertError(error, language);
}

/** Fixed client errors from an alert check or form, with the symbol the detail puts before one; other text as it came. */
export function displayAlertError(error: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return error;
  const shown = alertsText(error, language);
  if (shown !== error) return shown;
  const known = localizedUiErrorInLanguage(error, language);
  if (known !== error) return known;
  const [, symbol, reason] = /^([^\s:]+(?::[A-Z]+)?): (.+)$/.exec(error) ?? [];
  const text = reason ? displayAlertError(reason, language) : reason;
  return symbol && text !== reason ? `${symbol}：${text}` : error;
}

export function displayAlertKindLabel(kind: string, language: AppLanguage = getLanguage()): string {
  return alertsText(alertKindLabel(kind), language);
}

/** A research rule's latest source observation: the figure with its unit, its percentile and its day. */
export function displayRuleStateText(state: AlertRuleState | undefined, language: AppLanguage = getLanguage()): string {
  const text = ruleStateText(state);
  if (language !== "zh-CN" || !state) return text;
  if (state.value == null || !state.asOf) return alertsText(text, language);
  // Options flow keeps its latest matching print: premium and when it traded, in New York.
  if (state.unit === "USD") return alertsTemplate("last {premium} print · {time}", { premium: formatPremium(state.value), time: text.split(" · ").at(-1)! }, language);
  const [figure = "", ...rest] = text.split(" · ");
  const value = state.unit ? figure.slice(0, -state.unit.length - 1) : figure;
  return [
    state.unit ? alertsTemplate(`{value} ${state.unit}`, { value }, language) : figure,
    ...rest.map((part) => part.endsWith(" pctl") ? alertsTemplate("{rank} pctl", { rank: part.slice(0, -5) }, language) : part),
  ].join(" · ");
}

const ivLevelText = (metric: IvLevelMetric, value: number, language: AppLanguage) =>
  metric === "rr" ? alertsTemplate("{value} pts", { value: formatIvLevel(metric, value).replace(/ pts$/, "") }, language) : formatIvLevel(metric, value);

/** How current a quote was, as the log and a check store it: `real-time`, `15 min delayed`. */
export function displayQuoteSource(source: string, language: AppLanguage = getLanguage()): string {
  const [, minutes] = /^(\d+) min delayed$/.exec(source) ?? [];
  return minutes ? alertsTemplate("{minutes} min delayed", { minutes }, language) : alertsText(source, language);
}

/** An IV level rule's last check: `52.31% · 报价 10月23日 04:14 SGT，延迟 15 分钟`. */
export function displayIvLevelCheckText(
  rule: Pick<EventAlertRule, "value">,
  check: IvLevelCheck | undefined,
  language: AppLanguage = getLanguage(),
): string {
  const text = ivLevelCheckText(rule, check);
  if (language !== "zh-CN") return text;
  const metric = readResearchRule("iv_level", rule.value)?.metric as IvLevelMetric | undefined;
  if (check?.value == null || !metric) {
    return check?.error ? alertsTemplate("No usable reading: {error}", { error: displayAlertError(check.error, language) }, language) : alertsText(text, language);
  }
  const quoted = check.quoteAt ? parseInstant(check.quoteAt) : Number.NaN;
  const detail = [
    Number.isFinite(quoted) ? alertsTemplate("quotes {time}", { time: `${formatDay(readerDate(quoted), "no-year")} ${formatReaderClockLabel(quoted)}` }, language) : null,
    check.source ? displayQuoteSource(check.source, language) : null,
  ].filter(Boolean).join("，");
  return [ivLevelText(metric, check.value, language), detail].filter(Boolean).join(" · ");
}

const PERPS_METRICS = { funding8h: "Funding / 8h", oiChange24h: "OI change / 24h", premium: "Premium vs oracle", closedMarketPremium: "Closed-market premium" } as const;

/** The words of a research rule after what it follows; what its form's choices mean, spelled out. */
const DIRECTION_WORDS: Partial<Record<string, Record<string, string>>> = {
  analyst_change: { any: "any rating change", upgrade: "upgrades", downgrade: "downgrades" },
  insider_trade: { either: "insiders buy or sell", buy: "insiders buy", sell: "insiders sell" },
  hiring_move: { either: "hiring accelerating or slowing", accelerating: "hiring accelerating", slowing: "hiring slowing" },
  buyback: { either: "starts or stops buying back", started: "starts buying back", stopped: "stops buying back" },
  fifty_two_week: { high: "52-week high", low: "52-week low" },
  short_interest_change: {
    either: "short interest moves {percent} or more from the last settlement",
    increase: "short interest up {percent} or more from the last settlement",
    decrease: "short interest down {percent} or more from the last settlement",
  },
  options_flow: { calls: "calls only", puts: "puts only" },
};

function researchRuleText(kind: string, config: ResearchAlertConfig, language: AppLanguage): string {
  const say = (template: string, params: Record<string, string | number> = {}) => alertsTemplate(template, params, language);
  const symbol = config.symbol ?? say("All symbols");
  const direction = DIRECTION_WORDS[kind]?.[config.direction ?? ""];
  const before = config.leadDays === 0 ? say("on the day") : say("{days}d before", { days: config.leadDays ?? 1 });
  switch (kind) {
    case "perps_threshold": {
      const metric = say(PERPS_METRICS[config.metric as keyof typeof PERPS_METRICS]);
      const cross = say(config.direction === "above" ? "Cross above" : "Cross below");
      return `${config.marketId} · ${phrase(metric, cross, `${((config.threshold ?? 0) * 100).toFixed(3)}%`)}`;
    }
    case "earnings_date": return `${symbol} · ${config.when === "results" ? say("once results are out") : before}`;
    case "macro_event": return `${say(MACRO_EVENT_NAMES[config.event as MacroAlertEvent] ?? config.event!)} · ${before}`;
    case "calendar_event": return `${config.event} (${config.country}) · ${before}`;
    case "filing_type": return `${symbol} · ${config.form}`;
    case "news_keyword": return `${symbol} · ${config.keyword}`;
    case "ipo": return config.keyword ?? "";
    case "unusual_volume": return `${symbol} · ${say("volume at least {times}x the prior 20-session average", { times: config.threshold! })}`;
    case "iv_spike": return `${config.contract} · ${say("IV up {points} points or more", { points: config.threshold! })}`;
    case "iv_level": {
      const metric = config.metric as IvLevelMetric;
      const condition = say(config.direction === "above" ? "Above" : "Below");
      return `${symbol} · ${phrase(say(IV_LEVEL_NAMES[metric]), condition, ivLevelText(metric, config.threshold ?? 0, language))}`;
    }
    case "options_flow": return [
      config.symbol ?? say("Portfolio and watchlists"),
      `≥${formatPremium(config.threshold ?? 0)}`,
      direction ? say(direction) : null,
      config.print === "sweep" ? say("sweeps only") : config.print === "block" ? say("blocks only") : null,
    ].filter(Boolean).join(" · ");
    default: return `${symbol} · ${say(direction ?? config.direction ?? "", { percent: `${config.threshold}%` })}`;
  }
}

/** What an event rule follows, as its delete dialog names it. */
export function displayEventAlertTarget(rule: EventAlertRule, language: AppLanguage = getLanguage()): string {
  const target = eventAlertTarget(rule);
  if (language !== "zh-CN" || rule.target === "fund" || (rule.target !== "rule" && rule.target !== "watched")) return target;
  const config = rule.target === "rule" && isResearchAlertKind(rule.kind) ? readResearchRule(rule.kind, rule.value) : null;
  return config ? researchRuleText(rule.kind, config, language) : alertsText(target, language);
}

/** The Following cell: the target, and for a dated event the day it waits for with its print time. */
export function displayRuleTarget(rule: EventAlertRule, zone: string | null = null, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return ruleTarget(rule, zone);
  const target = displayEventAlertTarget(rule, language);
  if (!readScheduledRule(rule)) return target;
  const when = rule.eventDate ? eventWhen(rule, zone) : alertsText(rule.kind === "earnings_date" ? "waiting for next date" : "date not known yet", language);
  return `${target} · ${when}`;
}
