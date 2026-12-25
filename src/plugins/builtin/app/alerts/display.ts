import { getLanguage, type AppLanguage } from "../../../../i18n";
import {
  localizeScopedColumns,
  scopedHint,
  scopedTemplate,
  scopedText,
} from "../../../../i18n/scoped-display";
import { MISSING_VALUE } from "../../../../utils/format";
import { ALERT_TABS } from "./constants";
import {
  formatAlertDistance,
  formatAlertTargetPrice,
  formatCurrentPrice,
  formatQuoteChecked,
  measureLabel,
  quoteAsOfText,
  relativeTime,
  triggerLabel,
} from "./format";
import { alertKindLabel, ruleStateText, type AlertRuleState } from "./history";
import { ALERT_HISTORY_VIA, type AlertHistoryVia } from "./history-rows";
import { formatIvLevel, formatPremium, IV_LEVEL_DELIVERY } from "./research-builder";
import { readResearchRule } from "./research-rules";
import { alertSessionLabel } from "./session";
import { eventAlertTarget, type EventAlertRule } from "./events";
import { readScheduledRule, scheduledTriggerText } from "./scheduled";
import { eventWhen, ruleTarget, type RuleState } from "./event-rows";
import { closeBasis } from "./metric-model";
import { ivLevelCheckText, type IvLevelCheck } from "./iv-level";
import { metricDescription, metricName, type AlertMetric, type MetricRule } from "./metric-model";
import { alertListing } from "./format";
import { alertPriceWithCurrency } from "./price-text";
import type { QuoteChangeBasis } from "../../../../market-data/market/change-basis";
import { changeBasisLabel } from "../../../../market-data/market/change-basis";
import type { AlertRule } from "./types";
import type { DataTableColumn } from "../../../../components";
import { localizedUiErrorInLanguage } from "../../../../utils/ui-error-text";
import { proAlertFree } from "../../shared/options-pro-copy";

const ALERTS_CONTEXT = "alerts:";

/** Alerts fixed UI copy. Every other language keeps the source text. */
export function alertsText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(ALERTS_CONTEXT, text, language);
}

export function alertsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(ALERTS_CONTEXT, template, params, language);
}

export function alertsHint(
  action: string,
  englishSuffix: string,
  language: AppLanguage = getLanguage(),
): string {
  return scopedHint(ALERTS_CONTEXT, action, englishSuffix, language);
}

/** Localize alert headers while keeping raw labels and ids for reports and CSV. */
export function localizeAlertColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  return localizeScopedColumns(ALERTS_CONTEXT, columns, language);
}

export function displayAlertTabs(language: AppLanguage = getLanguage()) {
  return ALERT_TABS.map((tab) => ({ ...tab, label: alertsText(tab.label, language) }));
}

/**
 * The empty-list example is made-up UI copy, not market data: tickers and
 * figures stay as written while the surrounding words follow zh-CN.
 */
export function displayAlertExample(language: AppLanguage = getLanguage()) {
  if (language !== "zh-CN") {
    return {
      columns: [{ label: "Symbol", width: 8 }, { label: "Alert", width: 26 }, { label: "Status", width: 14 }],
      rows: [
        ["NVDA", "Price above $150.00", "Watching"],
        ["AAPL", "Moves 5% in a day", "Watching"],
        ["EURUSD", "Price below 1.0500", "Triggered"],
      ],
    };
  }
  return {
    columns: [
      { label: alertsText("Symbol", language), width: 8 },
      { label: alertsText("Alert", language), width: 26 },
      { label: alertsText("State", language), width: 14 },
    ],
    rows: [
      ["NVDA", alertsTemplate("Price above {price}", { price: "$150.00" }, language), alertsText("Watching", language)],
      ["AAPL", alertsTemplate("Moves {percent} in a day", { percent: "5%" }, language), alertsText("Watching", language)],
      ["EURUSD", alertsTemplate("Price below {price}", { price: "1.0500" }, language), alertsText("Triggered", language)],
    ],
  };
}

function zhCountUnits(text: string, language: AppLanguage): string {
  if (language !== "zh-CN") return text;
  return text.replace(/\b(\d+)\s*s ago\b/, "$1 秒前")
    .replace(/\b(\d+)\s*m ago\b/, "$1 分钟前")
    .replace(/\b(\d+)\s*h ago\b/, "$1 小时前")
    .replace(/\b(\d+)\s*d ago\b/, "$1 天前");
}

export function displayRelativeTime(ts: number, language: AppLanguage = getLanguage()): string {
  return zhCountUnits(relativeTime(ts), language);
}

function translatedConditionText(condition: "above" | "below" | "crosses", language: AppLanguage): string {
  if (language !== "zh-CN") return condition;
  return condition === "above" ? "高于" : condition === "below" ? "低于" : "穿越";
}

export function displayConditionLabel(
  condition: "above" | "below" | "crosses",
  language: AppLanguage = getLanguage(),
): string {
  return language === "zh-CN" ? translatedConditionText(condition, language) : conditionLabelCore(condition);
}

function conditionLabelCore(condition: "above" | "below" | "crosses"): string {
  return condition === "above" ? "Above" : condition === "below" ? "Below" : "Cross";
}

export function displayMetricName(metric: AlertMetric, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return metricName(metric);
  switch (metric.kind) {
    case "pe":
      return "市盈率（TTM）";
    case "ps":
      return "市销率（TTM）";
    case "rsi":
      return `RSI(${metric.period})`;
    case "rs_ratio":
      return `相对 ${metric.benchmark} 比率`;
    case "rrg":
      return `相对 ${metric.benchmark} RRG`;
    case "ma_cross":
      return `${metric.period} 日均线`;
    case "close_ma":
      return "收盘价";
  }
}

export function displayMeasureLabel(
  alert: Pick<AlertRule, "move" | "metric">,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return measureLabel(alert);
  return alert.metric ? displayMetricName(alert.metric, language) : alert.move ? "变动" : "价格";
}

function displayMoveRuleWords(
  alert: Pick<AlertRule, "condition" | "targetPrice">,
  language: AppLanguage = getLanguage(),
): string {
  const percent = `${Number(alert.targetPrice.toFixed(2)).toFixed(2)}%`;
  if (language !== "zh-CN") {
    const word = alert.condition === "crosses" ? "moves" : alert.condition === "above" ? "up" : "down";
    return `${word} ${percent}`;
  }
  const word = alert.condition === "crosses" ? "变动" : alert.condition === "above" ? "上涨" : "下跌";
  return `${word} ${percent}`;
}

export function displayTriggerLabel(
  alert: Pick<AlertRule, "condition" | "move" | "metric">,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return triggerLabel(alert);
  if (alert.move) {
    return alert.condition === "crosses" ? "变动" : alert.condition === "above" ? "上涨" : "下跌";
  }
  if (alert.metric?.kind === "ma_cross") return alert.metric.direction === "above" ? "上穿" : "下穿";
  if (alert.metric?.kind === "rrg") return "进入";
  return displayConditionLabel(alert.condition, language);
}

function quadrantText(quadrant: string): string {
  switch (quadrant) {
    case "Leading":
      return "领先";
    case "Weakening":
      return "走弱";
    case "Lagging":
      return "落后";
    case "Improving":
      return "改善";
    case "Neutral":
      return "中性";
    default:
      return quadrant;
  }
}

function displayMetricDescription(
  rule: MetricRule & { symbol: string },
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return metricDescription(rule);
  const metric = rule.metric!;
  const basis = metric.kind === "rrg" ? "周收盘" : metric.kind === "pe" || metric.kind === "ps" ? null : "日收盘";
  const suffix = basis ? ` · 基于${basis}` : "";
  const condition = translatedConditionText(rule.condition, language);
  if (metric.kind === "rs_ratio") {
    return `${rule.symbol} 相对 ${metric.benchmark} 比率 ${condition} ${rule.targetPrice}${suffix}`;
  }
  if (metric.kind === "rrg") {
    return `${rule.symbol} ${displayMetricName(metric, language)} 进入 ${quadrantText(metric.quadrant[0]!.toUpperCase() + metric.quadrant.slice(1))}${suffix}`;
  }
  const target = metric.kind === "ma_cross" ? `${metric.slowPeriod} 日均线`
    : metric.kind === "close_ma" ? `${metric.period} 日均线` : String(rule.targetPrice);
  if (metric.kind === "ma_cross") {
    return `${rule.symbol} ${displayMetricName(metric, language)} ${metric.direction === "above" ? "上穿" : "下穿"} ${target}${suffix}`;
  }
  return `${rule.symbol} ${displayMetricName(metric, language)} ${condition} ${target}${suffix}`;
}

export function displayAlertDescription(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    if (alert.metric) return metricDescription(alert);
    if (alert.move) return `${alertListing(alert)} ${moveRuleEnglish(alert)} from the previous close`;
    const prefix = alert.condition === "above" ? ">" : alert.condition === "below" ? "<" : "↕";
    return `${alertListing(alert)} ${prefix} ${alertPriceWithCurrency(alert, alert.targetPrice)}`;
  }
  if (alert.metric) return displayMetricDescription(alert, language);
  if (alert.move) return `${alertListing(alert)} ${displayMoveRuleWords(alert, language)}（相对前收盘）`;
  const prefix = alert.condition === "above" ? ">" : alert.condition === "below" ? "<" : "↕";
  return `${alertListing(alert)} ${prefix} ${alertPriceWithCurrency(alert, alert.targetPrice)}`;
}

/**
 * Detail heading for a saved alert. Price levels keep the baseline lowercase
 * condition in English and the other shipped languages, while zh-CN reads the
 * condition in its own words.
 */
export function displayAlertTitle(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (alert.metric || alert.move) return displayAlertDescription(alert, language);
  const condition = displayConditionLabel(alert.condition, language);
  return `${alertListing({ symbol: alert.symbol, exchange: alert.exchange })} ${
    language === "zh-CN" ? condition : condition.toLowerCase()
  } ${displayAlertTargetPrice(alert, 24, language)}`;
}

function moveRuleEnglish(alert: Pick<AlertRule, "condition" | "targetPrice">): string {
  const word = alert.condition === "crosses" ? "moves" : alert.condition === "above" ? "up" : "down";
  return `${word} ${Number(alert.targetPrice.toFixed(2)).toFixed(2)}%`;
}

export function displayAlertTargetPrice(
  alert: AlertRule,
  maxWidth = 9,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return formatAlertTargetPrice(alert, maxWidth);
  if (alert.metric?.kind === "ma_cross") return `${alert.metric.slowPeriod} 日均线`;
  if (alert.metric?.kind === "close_ma") return `${alert.metric.period} 日均线`;
  if (alert.metric?.kind === "rrg") return quadrantText(alert.metric.quadrant[0]!.toUpperCase() + alert.metric.quadrant.slice(1));
  return formatAlertTargetPrice(alert, maxWidth);
}

export function displayCurrentPrice(
  alert: AlertRule,
  maxWidth = 9,
  options: { words?: boolean } = {},
  language: AppLanguage = getLanguage(),
): string {
  const raw = formatCurrentPrice(alert, maxWidth, options);
  if (language !== "zh-CN") return raw;
  if (raw === MISSING_VALUE) return raw;
  if (raw === "No quote" || raw === "US only" || raw === "Bar gap" || raw === "No data") return alertsText(raw, language);
  if (raw === "No quadrant") return alertsText(raw, language);
  if (raw === "Leading" || raw === "Weakening" || raw === "Lagging" || raw === "Improving" || raw === "Neutral") {
    return alertsText(raw, language);
  }
  let shown = raw;
  for (const [english, chinese] of [["after hours", "盘后"], ["pre-market", "盘前"], ["overnight", "夜盘"]] as const) {
    if (shown.endsWith(` ${english}`)) {
      shown = `${shown.slice(0, -english.length - 1)} ${chinese}`;
      break;
    }
  }
  return shown.replace(/ \(closed\)$/, "（已收盘）");
}

export function displayAlertSessionLabel(
  alert: Pick<AlertRule, "symbol" | "exchange" | "regularHoursOnly" | "metric">,
  short = false,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return alertSessionLabel(alert, short);
  const isFx = alertSessionLabel(alert, short) === (short ? "FX regular" : "FX trading week (includes untagged prints)")
    || alertSessionLabel(alert, short) === (short ? "FX week" : "FX regular prints only");
  if (isFx && !alert.metric) {
    if (alert.regularHoursOnly) return short ? "外汇常规" : "仅外汇常规成交";
    return short ? "外汇周" : "外汇交易周（含未标注成交）";
  }
  const regular = !!alert.regularHoursOnly || !!alert.metric;
  if (short) return regular ? "仅常规" : "常规+延长";
  return regular ? "仅常规时段" : "常规及延长时段";
}

export function displayQuoteChecked(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  const raw = formatQuoteChecked(alert);
  if (language !== "zh-CN") return raw;
  const basis = alert.metric ? closeBasis(alert.metric) : null;
  if (basis && alert.lastDailyClose && !alert.lastCheckError) {
    const [, month, day] = alert.lastDailyClose.split("-");
    if (month && day) {
      return `${Number(month)}月${Number(day)}日 ${basis === "weekly close" ? "周收盘" : "收盘"}`;
    }
  }
  if (raw === "Stale") return "行情过期";
  if (raw === "No quote") return "无报价";
  if (raw === "not checked yet") return "尚未检查";
  if (raw === "on daily close") return "按日收盘";
  if (raw === "on weekly close") return "按周收盘";
  let shown = raw;
  shown = shown.replace(/^Checked (.+)$/, (_, age: string) => `已检查 ${zhCountUnits(age, language)}`);
  shown = shown.replace(/ weekly$/, " 周收盘").replace(/ close$/, " 收盘");
  shown = shown.replace(/ PM$/, " 盘前").replace(/ AH$/, " 盘后").replace(/ ON$/, " 夜盘");
  return shown;
}

export function displayQuoteAsOfText(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return quoteAsOfText(alert);
  if (alert.lastCheckError) return displayQuoteChecked(alert, language);
  const basis = alert.metric ? (alert.metric.kind === "rrg" ? "weekly close" : alert.metric.kind === "pe" || alert.metric.kind === "ps" ? null : "daily close") : null;
  if (basis && alert.lastDailyClose) {
    return `${alert.lastDailyClose} ${basis === "weekly close" ? "周收盘" : "日收盘"}`;
  }
  if (!basis && alert.lastQuoteUpdatedAt) {
    const source = alert.lastQuoteSource === "live" ? "实时" : alert.lastQuoteSource === "delayed" ? "延迟" : alert.lastQuoteSource === "snapshot" ? "快照" : "";
    const session = alert.lastQuoteSession === "POST" ? " · 盘后" : alert.lastQuoteSession === "PRE" ? " · 盘前" : alert.lastQuoteSession === "OVERNIGHT" ? " · 夜盘" : alert.lastQuoteClosed ? " · 已收盘" : "";
    const stamp = new Date(alert.lastQuoteUpdatedAt).toISOString().replace(/\.\d{3}Z$/, "Z");
    return `${stamp}${session}${source ? ` · ${source}` : ""}`;
  }
  return displayQuoteChecked(alert, language);
}

/** The moved-from basis in the detail row, keeping the quote's date and market wording raw. */
export function displayMoveBasisText(
  basis: QuoteChangeBasis | null | undefined,
  now = Date.now(),
  language: AppLanguage = getLanguage(),
): string {
  if (!basis) return language === "zh-CN" ? "较前收盘" : "vs prev close";
  return changeBasisLabel(basis, now, language);
}

/** Close basis shown after a daily/weekly alert's last close. */
function displayAlertCloseBasis(
  basis: "daily close" | "weekly close",
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return basis;
  return basis === "weekly close" ? alertsText("weekly close", language) : alertsText("daily close", language);
}

export function displayAlertAwaitingText(
  alert: AlertRule,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    const basis = alert.metric ? closeBasis(alert.metric) : null;
    return basis ? `Awaiting ${basis}` : "";
  }
  const basis = alert.metric ? closeBasis(alert.metric) : null;
  return basis ? `等待${displayAlertCloseBasis(basis, language)}` : "";
}

/** A controlled FX rate's fixed basis, e.g. ARS official wholesale. */
export function displayFxRateBasis(
  control: { currency: string; kind: string },
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    return `${control.kind[0]!.toUpperCase()}${control.kind.slice(1)} rate`;
  }
  return alertsText(control.kind, language);
}

/** The catalyst poll's fixed status copy, while leaving unknown provider errors raw. */
export function displayCatalystStatus(status: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return status;
  const direct = alertsText(status, language);
  if (direct !== status) return direct;
  const checked = /^Catalysts checked (.+)$/.exec(status);
  if (checked) return alertsTemplate("Catalysts checked {time}", { time: checked[1]! }, language);
  return status;
}

/** One of the fixed alert-row state words. */
export function displayAlertRowStatus(
  alert: Pick<AlertRule, "status" | "lastCheckError" | "metric">,
  language: AppLanguage = getLanguage(),
): string {
  const raw = alert.status === "triggered" ? "Triggered" : alert.lastCheckError && alert.metric ? "Blocked" : "Active";
  return alertsText(raw, language);
}

/** Fixed client errors from an alert check or form; unknown provider text remains verbatim. */
export function displayAlertError(error: string, language: AppLanguage = getLanguage()): string {
  if (language === "zh-CN") {
    const prefixed = /^([^:]+): (.+)$/.exec(error);
    if (prefixed) {
      const localizedTail = localizedUiErrorInLanguage(prefixed[2]!, language);
      if (localizedTail !== prefixed[2]) return `${prefixed[1]}: ${localizedTail}`;
    }
  }
  return localizedUiErrorInLanguage(error, language);
}

export function displayAlertKindLabel(kind: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return alertKindLabel(kind);
  return alertsText(alertKindLabel(kind), language);
}

export function displayViaLabel(via: AlertHistoryVia, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? alertsText(ALERT_HISTORY_VIA[via], language) : viacore(via);
}

function viacore(via: AlertHistoryVia): string {
  return via === "app" ? "This app" : via === "cloud" ? "Gloom Cloud" : "This app and Gloom Cloud";
}

export function displayRuleState(state: RuleState, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return state;
  return alertsText(state, language);
}

export function displayRuleStateText(state: AlertRuleState | undefined, language: AppLanguage = getLanguage()): string {
  const raw = ruleStateText(state);
  if (language !== "zh-CN" || raw === MISSING_VALUE) return raw;
  if (raw === "Waiting for a source observation") return "正在等待来源观测值";
  const print = /^last (\$[^ ]+) print \u00b7 (.+)$/.exec(raw);
  if (print) return `最近一笔 ${print[1]} 成交 · ${print[2]}`;
  const parts = raw.split(" \u00b7 ");
  if (parts.length >= 2) {
    const value = parts[0]!
      .replace(/^(.+) x prior 20-session volume$/, "$1 倍前 20 个交易日均量")
      .replace(/^(.+) x prior 20-session average$/, "$1 倍前 20 个交易日均量")
      .replace(/^(.+) vol pts$/, "$1 波动率点")
      .replace(/^(.+) vol points$/, "$1 波动率点")
      .replace(/^(.+) percentage points$/, "$1 百分点")
      .replace(/^(.+) x$/, "$1 倍");
    return [value, ...parts.slice(1).map((part) => {
      const pctl = /^(\d+) pctl$/.exec(part);
      return pctl ? `${pctl[1]} 百分位` : alertsText(part, language);
    })].join(" · ");
  }
  return raw;
}

export function displayIvLevelDelivery(language: AppLanguage = getLanguage()): string {
  return alertsText(IV_LEVEL_DELIVERY, language);
}

export function displayIvLevelCheckText(
  rule: Pick<EventAlertRule, "value">,
  check: IvLevelCheck | undefined,
  language: AppLanguage = getLanguage(),
): string {
  const raw = ivLevelCheckText(rule, check);
  if (language !== "zh-CN") return raw;
  if (raw === "Not checked yet") return "尚未检查";
  if (raw === "No usable reading") return "没有可用读数";
  if (raw.startsWith("No usable reading: ")) {
    const error = raw.slice("No usable reading: ".length);
    const noQuotes = /^No (clean option|25-delta|ATM) quotes near 30 days$/.exec(error);
    if (noQuotes) {
      return `没有可用读数：近 30 天没有可用的${noQuotes[1] === "ATM" ? " ATM" : noQuotes[1] === "25-delta" ? " 25Delta" : "期权"}报价`;
    }
    const noPrice = /^No current price for (.+)$/.exec(error);
    if (noPrice) return `没有可用读数：无法获取 ${noPrice[1]} 的当前价格`;
    return `没有可用读数：${error}`;
  }
  if (raw.includes(" · ")) {
    const [figure, detail] = raw.split(" · ", 2);
    if (detail) {
      const shownFigure = figure?.replace(/ pts$/, " 波动率点") ?? figure;
      return `${shownFigure} · ${detail
        .replace(/^quotes /, "报价 ")
        .replace(/, /g, "，")
        .replace(/(\d+)\s*min delayed\b/g, "$1 分钟延迟")
        .replace(/\bdelayed\b/g, "延迟")
        .replace(/\breal-time\b/g, "实时")
        .replace(/\blive\b/g, "实时")}`;
    }
  }
  return raw;
}

function displayMacroEventName(event: "cpi" | "fomc", language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return event === "cpi" ? "CPI release" : "FOMC decision";
  return event === "cpi" ? "CPI 发布" : "FOMC 利率决议";
}

export function displayScheduledTriggerText(
  rule: { leadDays: number; trigger: "date" | "results"; prints?: boolean },
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return scheduledTriggerText(rule);
  if (rule.trigger === "results") return "财报发布时";
  return `提前 ${rule.leadDays} 天${rule.prints ? "，并在数据发布时" : ""}`;
}

function displayEventAlertTarget(rule: EventAlertRule, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return eventAlertTarget(rule);
  if (rule.target === "rule") return displayResearchAlertDescription(rule, language);
  if (rule.target === "watched") return "投资组合与自选列表";
  if (rule.target === "fund") return `CIK ${rule.value}`;
  return rule.value;
}

export function displayRuleTarget(rule: EventAlertRule, zone: string | null = null, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return ruleTarget(rule, zone);
  const target = displayEventAlertTarget(rule, language);
  if (!readScheduledRule(rule)) return target;
  const suffix = rule.eventDate
    ? eventWhen(rule, zone)
    : rule.kind === "earnings_date" ? "等待下一日期" : "日期未知";
  return `${target} · ${suffix}`;
}

function displayResearchAlertDescription(rule: EventAlertRule, language: AppLanguage): string {
  if (language !== "zh-CN" || !isResearchKind(rule.kind)) return eventAlertTargetFallback(rule);
  const config = readResearchRule(rule.kind, rule.value);
  if (!config) return "无效规则";
  const symbol = config.symbol ?? "全部代码";
  switch (rule.kind) {
    case "perps_threshold": {
      const metric = config.metric === "funding8h" ? "资金费率 / 8 小时"
        : config.metric === "oiChange24h" ? "未平仓量变化 / 24 小时"
          : config.metric === "premium" ? "相对预言机溢价" : "闭市溢价";
      const direction = config.direction === "above" ? "上穿" : "下穿";
      return `${config.marketId} · ${metric} ${direction} ${(((config.threshold ?? 0) * 100)).toFixed(3)}%`;
    }
    case "earnings_date": return `${symbol} · ${config.when === "results" ? "财报发布时" : `提前 ${config.leadDays ?? 1} 天`}`;
    case "macro_event": return `${displayMacroEventName((config.event === "cpi" ? "cpi" : "fomc"), language)} · 提前 ${config.leadDays ?? 1} 天`;
    case "calendar_event": return `${config.event}（${config.country}） · 提前 ${config.leadDays ?? 1} 天`;
    case "filing_type": return `${symbol} · ${config.form}`;
    case "news_keyword": return `${symbol} · ${config.keyword}`;
    case "analyst_change": return `${symbol} · ${config.direction === "upgrade" ? "上调" : config.direction === "downgrade" ? "下调" : "任意"}`;
    case "insider_trade": return `${symbol} · ${config.direction === "buy" ? "买入" : config.direction === "sell" ? "卖出" : "任意"}`;
    case "hiring_move": return `${symbol} · ${config.direction === "accelerating" ? "加速" : config.direction === "slowing" ? "放缓" : "任意"}`;
    case "ipo": return config.keyword ?? "";
    case "buyback": return `${symbol} · ${config.direction === "started" ? "开始回购" : config.direction === "stopped" ? "停止回购" : "回购变动"}`;
    case "fifty_two_week": return `${symbol} · 52 周 ${config.direction === "high" ? "高点" : "低点"}`;
    case "unusual_volume": return `${symbol} · ≥${config.threshold} 倍 20 日均量`;
    case "short_interest_change": return `${symbol} · ${config.direction === "increase" ? "增加" : config.direction === "decrease" ? "减少" : "变动"} ≥${config.threshold}%`;
    case "iv_spike": return `${config.contract} · +${config.threshold} 波动率点`;
    case "iv_level": {
      const metric = config.metric === "rr" ? "30 天 25Delta 风险逆转" : "30 天 ATM 隐含波动率";
      return `${symbol} · ${metric} ${config.direction === "above" ? "高于" : "低于"} ${displayIvLevelValue(
        config.metric === "rr" ? "rr" : "atm",
        config.threshold ?? 0,
        language,
      )}`;
    }
    case "options_flow": return [
      config.symbol ?? "投资组合与自选列表",
      `≥${formatPremium(config.threshold ?? 0)}`,
      config.direction === "calls" ? "看涨期权" : config.direction === "puts" ? "看跌期权" : null,
      config.print === "sweep" ? "仅扫单" : config.print === "block" ? "仅大宗" : null,
    ].filter(Boolean).join(" · ");
  }
}

function eventAlertTargetFallback(rule: EventAlertRule): string {
  return eventAlertTarget(rule);
}

function displayIvLevelValue(metric: "atm" | "rr", value: number, language: AppLanguage): string {
  const raw = formatIvLevel(metric, value);
  return language === "zh-CN" && metric === "rr" ? raw.replace(/ pts$/, " 波动率点") : raw;
}

function isResearchKind(kind: string): kind is import("./research-rules").ResearchAlertKind {
  return [
    "perps_threshold", "earnings_date", "macro_event", "calendar_event", "ipo", "filing_type",
    "news_keyword", "analyst_change", "fifty_two_week", "unusual_volume", "short_interest_change",
    "insider_trade", "iv_spike", "iv_level", "options_flow", "hiring_move", "buyback",
  ].includes(kind);
}

export function displayAlertDistance(alert: AlertRule, language: AppLanguage = getLanguage()): string {
  return formatAlertDistance(alert);
}

export function displayProRuleStatus(rule: { kind: string }, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return proAlertFree(rule.kind);
  if (rule.kind === "iv_spike") return "免费版：IV 水平提醒、OMON 期权链、价格和涨跌幅提醒。";
  return "免费版：OMON 期权链、价格和涨跌幅提醒。";
}

