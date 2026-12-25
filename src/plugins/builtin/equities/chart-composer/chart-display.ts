import { formatTemplate, getLanguage, tcStrictInLanguage, type AppLanguage } from "../../../../i18n";
import { getTimeSeriesField } from "../../../../time-series/field-catalog";
import {
  timeSeriesFieldByDisplayName,
  timeSeriesFieldDisplayLabel,
} from "../../../../time-series/field-display";
import type { TimeSeriesFieldDefinition } from "../../../../time-series/types";
import type { ChartSeriesSpec } from "../../../../time-series/types";
import { displayWidth } from "../../../../utils/format";
import { chartSeriesLabel } from "./series-expression";
import { seriesDisplayName } from "./series-display";
import type { SeriesCatalogSuggestion } from "./series-catalog";
import type { DataTableColumn } from "../../../../components";

/**
 * Chart Composer display text. Context keys never fall back to a global word:
 * "Spread", "Open", "Line" and "Daily" all mean something else in other panes
 * or in their raw chart-formula values.
 */
export function chartText(text: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return text;
  return tcStrictInLanguage(language, "chart:", text);
}

export function chartTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(chartText(template, language), params);
}

export function chartHint(action: string, englishSuffix: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return englishSuffix;
  const translated = chartText(action, language);
  return translated === action ? englishSuffix : ` ${translated}`;
}

/** Time-series field labels keep field ids and aliases untouched; only the drawn text changes. */
export function chartFieldLabel(
  field: Pick<TimeSeriesFieldDefinition, "id" | "label" | "shortLabel">,
  language: AppLanguage = getLanguage(),
  short = false,
): string {
  return timeSeriesFieldDisplayLabel(field, language, short);
}

function chartFieldFromSuffix(suffix: string): TimeSeriesFieldDefinition | undefined {
  return timeSeriesFieldByDisplayName(suffix);
}

/**
 * A catalog/legend label with its ticker or registered-series prefix kept.
 * Only known field labels and registered chart series names translate; custom
 * user labels and ticker symbols stay as written.
 */
export function chartSeriesDisplayLabel(label: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !label) return label;
  const registered = seriesDisplayName(label, language);
  if (registered !== label) return registered;
  const directField = chartFieldFromSuffix(label);
  if (directField) {
    const translated = chartFieldLabel(directField, language, directField.shortLabel === label);
    if (translated !== label) return translated;
  }
  for (const separator of [" · ", " "]) {
    const index = label.lastIndexOf(separator);
    if (index <= 0) continue;
    const prefix = label.slice(0, index + separator.length);
    const suffix = label.slice(index + separator.length);
    const field = chartFieldFromSuffix(suffix);
    if (!field) continue;
    const translated = chartFieldLabel(field, language, field.shortLabel === suffix);
    if (translated !== suffix) return `${prefix}${translated}`;
  }
  // A legend can append a company after the series (`AAPL Price · Apple`).
  // Translate the shorter series prefix and leave the source company name alone.
  const parts = label.split(" · ");
  for (let end = parts.length - 1; end >= 1; end -= 1) {
    const prefix = parts.slice(0, end).join(" · ");
    const translated = chartSeriesDisplayLabel(prefix, language);
    if (translated !== prefix) return `${translated} · ${parts.slice(end).join(" · ")}`;
  }
  return label;
}

/** A chart series as its legend, editor row and settings title show it. */
export function chartSeriesSpecDisplayLabel(series: ChartSeriesSpec, language: AppLanguage = getLanguage()): string {
  const explicit = series.label?.trim();
  if (explicit) return chartSeriesDisplayLabel(explicit, language);
  const raw = chartSeriesLabel(series);
  if (language !== "zh-CN") return raw;
  if (series.source.kind === "security") {
    const field = getTimeSeriesField(series.source.fieldId);
    if (field) {
      const suffix = field.seriesLabel ?? field.shortLabel ?? series.source.fieldId.split(".").at(-1) ?? "Series";
      if (raw.endsWith(` ${suffix}`)) {
        return `${raw.slice(0, -suffix.length)}${chartFieldLabel(field, language, !field.seriesLabel)}`;
      }
    }
  }
  return chartSeriesDisplayLabel(raw, language);
}

/** Table cell that keeps the English name/value in CSV and reports. */
export function chartSeriesNameCell(name: string, language: AppLanguage = getLanguage()) {
  const text = chartSeriesDisplayLabel(name, language);
  return text === name ? { text } : { text, value: name, reportText: name };
}

export function chartCatalogGroupLabel(group: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return group;
  return tcStrictInLanguage(language, "chart:group:", group) || group;
}

export function chartCatalogFrequencyLabel(frequency: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return frequency;
  return tcStrictInLanguage(language, "chart:frequency:", frequency) || frequency;
}

function chartCatalogColumnLabel(label: string, language: AppLanguage = getLanguage()): string {
  return chartText(label, language);
}

export function localizeChartCatalogColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => {
    if (column.displayLabel) return column;
    const displayLabel = chartCatalogColumnLabel(column.label, language);
    return displayLabel === column.label ? column : {
      ...column,
      displayLabel,
      width: Math.max(column.width, displayWidth(displayLabel)),
    };
  });
}

/** Localizes the fixed empty/loading copy around `catalogEmptyCopy`, preserving the query. */
export function chartCatalogEmptyCopy(
  copy: { title: string; hint?: string },
  language: AppLanguage = getLanguage(),
): { title: string; hint?: string } {
  if (language !== "zh-CN") return copy;
  const title = copy.title === "Loading catalog…"
    ? chartText(copy.title, language)
    : copy.title === "No series"
      ? chartText(copy.title, language)
      : /^No series matching "(.*)"$/.exec(copy.title)?.[1] !== undefined
        ? `没有与“${/^No series matching "(.*)"$/.exec(copy.title)![1]}”匹配的序列`
        : copy.title;
  const hint = !copy.hint ? undefined
    : copy.hint === "Press / to search." ? chartText(copy.hint, language)
      : copy.hint;
  return { title, ...(hint ? { hint } : {}) };
}

/**
 * A catalog suggestion's display strings. The suggestion object keeps its
 * English search/ranking/description values, while the desktop menu and TUI
 * list draw the same localized text.
 */
export function chartSuggestionDisplay(suggestion: SeriesCatalogSuggestion, language: AppLanguage = getLanguage()): {
  label: string;
  description: string;
  detail: string;
} {
  if (language !== "zh-CN") return {
    label: chartSeriesDisplayLabel(suggestion.label, language),
    description: suggestion.description,
    detail: suggestion.detail,
  };
  const label = chartSeriesDisplayLabel(suggestion.label, language);
  const field = fieldFromSuggestion(suggestion);
  let description = suggestion.description;
  if (suggestion.description === "Economic series from FRED") {
    description = chartText("Economic series from FRED", language);
  } else if (suggestion.description.startsWith("Plugin series from ")) {
    const capabilityId = suggestion.description.slice("Plugin series from ".length);
    description = chartTemplate("Plugin series from {capabilityId}", { capabilityId }, language);
  } else if (suggestion.description === "Security series") {
    description = chartText("Security series", language);
  } else if (field && suggestion.description === suggestion.detail) {
    description = chartFieldCategoryLabel(field, language);
  } else {
    description = localizeSuggestionDescriptionTokens(suggestion.description, language);
  }
  const detail = chartSuggestionDetail(suggestion.detail, language);
  return { label, description, detail };
}

function fieldFromSuggestion(suggestion: SeriesCatalogSuggestion): TimeSeriesFieldDefinition | undefined {
  if (suggestion.expression?.kind === "security") return getTimeSeriesField(suggestion.expression.fieldId);
  const prefix = suggestion.label.includes(" · ") ? suggestion.label.slice(suggestion.label.lastIndexOf(" · ") + 3) : suggestion.label;
  return chartFieldFromSuffix(prefix);
}

function chartFieldCategoryLabel(field: TimeSeriesFieldDefinition, language: AppLanguage): string {
  const category = field.id.startsWith("market.") ? "Market" : field.id.startsWith("valuation.") ? "Valuation" : "Fundamentals";
  return chartText(category, language);
}

function localizeSuggestionDescriptionTokens(description: string, language: AppLanguage): string {
  return description
    .split(" · ")
    .map((token) => {
      if (token === "Economic series from FRED" || token === "Security series" || token === "FRED"
        || token === "Plugin" || token === "Security" || token === "Market" || token === "Fundamentals"
        || token === "Valuation" || token === "Chart bars" || token === "Automatic") {
        return chartText(token, language);
      }
      const frequency = chartCatalogFrequencyLabel(token, language);
      if (frequency !== token) return frequency;
      const group = chartCatalogGroupLabel(token, language);
      return group;
    })
    .join(" · ");
}

function chartSuggestionDetail(detail: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return detail;
  if (/^Plugin series from /.test(detail)) return detail;
  const translated = localizeSuggestionDescriptionTokens(detail, language);
  return translated === detail && detail === "Series" ? chartText("Series", language) : translated;
}

export function chartFormulaLabel(value: "ratio" | "spread" | "correlation", language: AppLanguage = getLanguage()): string {
  return chartText(value === "ratio" ? "Ratio" : value === "spread" ? "Spread" : "Correlation 20", language);
}

export function chartFormulaDescription(value: "ratio" | "spread" | "correlation", language: AppLanguage = getLanguage()): string {
  return chartText(
    value === "ratio" ? "First series divided by the second series."
      : value === "spread" ? "First series minus the second series."
        : "20-observation rolling return correlation on shared observation times.",
    language,
  );
}

export function chartStyleLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    const titled = value === "index100" ? "Index 100" : value.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const styles: Record<string, string> = {
      candles: "Candles", hollow: "Hollow", "heikin-ashi": "Heikin Ashi", ohlc: "Ohlc", hlc: "Hlc",
      line: "Line", area: "Area", columns: "Columns", step: "Step", points: "Points",
    };
    return styles[value] ?? titled;
  }
  const styles: Record<string, string> = {
    candles: "K 线", hollow: "空心 K 线", "heikin-ashi": "Heikin-Ashi", ohlc: "OHLC", hlc: "HLC",
    line: "折线", area: "面积图", columns: "柱状图", step: "阶梯线", points: "散点",
  };
  return styles[value] ?? chartText(value, language);
}

export function chartTransformLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "index100" ? "Index 100" : value.toUpperCase();
  const transforms: Record<string, string> = {
    raw: "原始", percent: "百分比", index100: "指数化 100", yoy: "同比", qoq: "环比", log: "对数",
  };
  return transforms[value] ?? value.toUpperCase();
}

export function chartAxisLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "auto" ? "Auto" : value === "left" ? "Left" : "Right";
  return value === "auto" ? "自动" : value === "left" ? "左轴" : "右轴";
}

export function chartPeriodLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "ttm" ? "TTM" : value[0]!.toUpperCase() + value.slice(1);
  const labels: Record<string, string> = {
    auto: "自动", daily: "日", weekly: "周", monthly: "月", quarterly: "季", annual: "年", ttm: "TTM",
  };
  return labels[value] ?? value;
}

export function chartPeriodNoun(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value;
  const labels: Record<string, string> = {
    auto: "自动", daily: "每日", weekly: "每周", monthly: "每月", quarterly: "季度", annual: "年度", ttm: "TTM",
  };
  return labels[value] ?? value;
}

export function chartScaleLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "log" ? "Log" : "Linear";
  return value === "log" ? "对数" : "线性";
}

export function chartVisibilityLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "hidden" ? "Hidden" : "Shown";
  return value === "hidden" ? "隐藏" : "显示";
}

export function chartTimingLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return value === "available-at" ? "Available Date" : "Period End";
  return value === "available-at" ? "发布日期" : "报告期末";
}

export function chartPanelLabel(panel: { id: string; label?: string }, language: AppLanguage = getLanguage()): string {
  const raw = panel.label ?? panel.id;
  if (language !== "zh-CN") return raw === "main" ? "main" : raw;
  if (panel.id === "main") return "主图";
  if (panel.id === "volume") return "成交量";
  if (raw === "Formula") return chartText("Formula", language);
  if (raw === "Correlation") return chartText("Correlation", language);
  if (raw === "Decay") return "衰减";
  if (raw === "Realized Volatility") return "已实现波动率";
  if (raw === "Fundamentals") return "基本面";
  const panelNumber = /^Panel (\d+)$/.exec(raw);
  if (panelNumber) return `面板 ${panelNumber[1]}`;
  const fundamentalsNumber = /^Fundamentals (\d+)$/.exec(raw);
  if (fundamentalsNumber) return `基本面 ${fundamentalsNumber[1]}`;
  return raw;
}

export function chartPaletteDisplayName(rawName: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return rawName;
  return tcStrictInLanguage(language, "chart-palette:", rawName) || rawName;
}

export function chartCandleColourLabel(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    return value === "series" ? "Series colour" : value === "change" ? "Gains & losses" : "Automatic";
  }
  return value === "series" ? "按序列着色" : value === "change" ? "按涨跌着色" : "自动";
}

function localizeSeriesHint(hint: string, language: AppLanguage): string {
  if (language !== "zh-CN") return hint;
  const exact: Record<string, string> = {
    "Use SYMBOL, SYMBOL:field, FUT:code, UST:maturity, FRED:series, GEO:series, CAP:capability-id:series-id, a catalog series' id or name (gloom catalog lists them), or a formula of series such as \"42*HO=F - CL=F\".":
      "请使用 SYMBOL、SYMBOL:field、FUT:code、UST:maturity、FRED:series、GEO:series、CAP:capability-id:series-id、目录序列的 ID 或名称（可用 gloom catalog 查看），或由序列组成的公式，例如“42*HO=F - CL=F”。",
    "Use SYMBOL, SYMBOL:field, FRED:series, or CAP:capability-id:series-id.":
      "请使用 SYMBOL、SYMBOL:field、FRED:series 或 CAP:capability-id:series-id。",
    "That is a Bloomberg security: write the ticker alone (AAPL), or with its exchange (AAPL:NASDAQ).":
      "这是 Bloomberg 证券：仅写股票代码（AAPL），或带交易所（AAPL:NASDAQ）。",
  };
  let next = hint;
  for (const [source, target] of Object.entries(exact)) next = next.replaceAll(source, target);
  next = next.replace(/That is a Bloomberg code: write it ([^.]+)\./g, "这是 Bloomberg 代码：请写为 $1。");
  next = next.replace(
    /([A-Z]{3}) ([A-Z]{3}) reads as a currency pair: write it ([A-Z]{3}\/[A-Z]{3}), or separate tickers with commas\./g,
    "$1 $2 会被识别为货币对：请写为 $3，或用逗号分隔各股票代码。",
  );
  next = next.replace(/Separate series with commas: ([^.]+)\./g, "请用逗号分隔各序列：$1。");
  return next;
}

function localizeSeriesHintSuffix(suffix: string, language: AppLanguage): string {
  const trimmed = suffix.trim();
  if (!trimmed) return "";
  return localizeSeriesHint(trimmed, language).replace(/。\s+/g, "。");
}

const CHART_STYLE_VALUES = new Set(["candles", "hollow", "heikin-ashi", "ohlc", "hlc", "line", "area", "columns", "step", "points"]);
const CHART_TRANSFORM_VALUES = new Set(["raw", "percent", "index100", "yoy", "qoq", "log"]);

function chartValidationValue(value: string, language: AppLanguage): string {
  if (CHART_STYLE_VALUES.has(value)) return chartStyleLabel(value, language);
  if (CHART_TRANSFORM_VALUES.has(value)) return chartTransformLabel(value, language);
  return chartSeriesDisplayLabel(value, language);
}

function chartStudyKindDisplay(kind: string, language: AppLanguage): string {
  const labels: Record<string, string> = {
    volume: "Volume",
    sma: "Simple moving average",
    ema: "Exponential moving average",
    bollinger: "Bollinger Bands",
    rsi: "Relative strength index",
    macd: "MACD",
    "realized-vol": "Realized volatility",
    vwap: "VWAP",
    "anchored-vwap": "Anchored VWAP",
    "volume-profile": "Volume profile",
    atr: "Average true range",
    ratio: "Ratio",
    spread: "Spread",
    correlation: "Correlation 20",
    formula: "Formula",
  };
  return labels[kind] ? chartText(labels[kind]!, language) : kind;
}

/** Known parser/validator messages localized only at the UI boundary. */
export function chartErrorMessage(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !message) return message;
  const seriesSplit = /^Invalid chart series "([^"]+)": no series between its separators\.(.*)$/.exec(message);
  if (seriesSplit) {
    return `图表序列“${seriesSplit[1]}”无效：分隔符之间没有序列。${localizeSeriesHintSuffix(seriesSplit[2] ?? "", language)}`;
  }
  const invalidSeries = /^Invalid chart series "([^"]+)"\.(.*)$/.exec(message);
  if (invalidSeries) {
    return `图表序列“${invalidSeries[1]}”无效。${localizeSeriesHintSuffix(invalidSeries[2] ?? "", language)}`;
  }
  const specialized: Array<[RegExp, (...groups: string[]) => string]> = [
    [/^(.+) must be text\.$/,
      (label) => `${chartText(label, language)}必须是文本。`],
    [/^Choose valid (.+) options\.$/,
      (label) => `请选择有效的${chartText(label, language)}选项。`],
    [/^Use a date as (.+), such as (.+)\.$/,
      (formats, example) => `请使用日期格式为 ${formats}，例如 ${example}。`],
    [/^Use a date as (.+): (.+)$/,
      (formats, hint) => `请使用日期格式为 ${formats}：${hint}`],
    [/^"(.+)" divides inside the formula\. Divide the whole formula in brackets by a number or a series, as in (.+); chart a ratio of two series as A \/ B on its own\.$/,
      (series, example) => `“${series}”在公式内进行了除法。请用括号括住整个公式再除以数字或序列，例如 ${example}；两条序列的比率请单独写为 A / B。`],
    [/^"(.+)" is not a series\. Use .+$/,
      (series) => `“${series}”不是序列。请使用 SYMBOL、SYMBOL:field、FUT:code、UST:maturity、FRED:series、GEO:series 或 CAP:capability-id:series-id。`],
    [/^A formula charts on its own, not in a list: chart (.+) by itself\.$/,
      (formula) => `公式不能放在列表中：请单独绘制 ${formula}。`],
    [/^Divide the whole formula in brackets by a number or a series, as in (.+)$/,
      (example) => `请用括号括住整个公式再除以数字或序列，例如 ${example.replace(/\.$/, "")}。`],
    [/^Brackets go around the whole formula only, then divide or multiply it: (.+)$/,
      (examples) => `括号只能包住整个公式，再对其除法或乘法，例如 ${examples.replace(/\.$/, "")}。`],
    [/^"(.+)" has no series to chart\.$/,
      (value) => `“${value}”没有可绘制的序列。`],
    [/^Divide the whole formula by a number or a series, such as (.+)$/,
      (example) => `请将整个公式除以数字或序列，例如 ${example.replace(/\s+or\s+/g, " 或 ").replace(/\.$/, "")}。`],
    [/^Multiply the whole formula by a number or a series, such as (.+)$/,
      (example) => `请将整个公式乘以数字或序列，例如 ${example.replace(/\s+or\s+/g, " 或 ").replace(/\.$/, "")}。`],
    [/^Divide or multiply the whole formula in brackets, as in (.+)$/,
      (examples) => `请用括号包住整个公式再除或乘，例如 ${examples.replace(/\s+or\s+/g, " 或 ").replace(/\.$/, "")}。`],
    [/^Expected a number or a series after "(.+)", not "(.+)"\.$/,
      (after, value) => `“${after}”后应为数字或序列，而不是“${value}”。`],
    [/^Volume unit unknown: (.+)\.$/,
      (label) => `成交量单位未知：${label}。`],
    [/^(.+) is not on the board right now\.$/,
      (label) => `${chartSeriesDisplayLabel(label, language)} 当前不在该面板中。`],
    [/^(.+) has no spread equivalent from this server yet\.$/,
      (label) => `${chartSeriesDisplayLabel(label, language)} 暂无可用的等值利差数据。`],
    [/^(.+): no observations in the selected date range\.$/,
      (label) => `${chartSeriesDisplayLabel(label, language)}：所选日期范围内无观测数据。`],
    [/^(.+): ratio inputs use different currencies \((.+)\); raw values are not FX-converted\.$/,
      (study, currencies) => `${chartText(study, language)}：比率输入使用不同货币（${currencies.replace(/\s+and\s+/g, " 和 ")}）；原始数值未做汇率换算。`],
    [/^(.+): correlation mixes (.+) observations; only matching observation times contribute\.$/,
      (study, frequencies) => `${chartText(study, language)}：相关性混合了${frequencies}观测；仅共同观测时点参与计算。`],
    [/^(.+): not enough valid history to calculate (.+)\.$/,
      (study, kind) => `${chartText(study, language)}：有效历史数据不足，无法计算${chartText(kind.charAt(0).toUpperCase() + kind.slice(1), language)}。`],
    [/^(.+): choose a nonzero leverage factor of at most 5\.$/,
      (study) => `${chartText(study, language)}：请选择不超过 5 的非零杠杆倍数。`],
    [/^(.+): choose a supported volatility estimator and a whole window of at least two sessions\.$/,
      (study) => `${chartText(study, language)}：请选择受支持的波动率估计量及至少两个交易日的整数窗口。`],
    [/^(.+): realized volatility requires daily prices\. Choose Auto or 1D resolution and a daily price source\.$/,
      (study) => `${chartText(study, language)}：已实现波动率需要日频价格。请选择自动或 1D 粒度及日频价格来源。`],
    [/^(.+): not enough shared daily closes to measure (.+)\.$/,
      (study, target) => `${chartText(study, language)}：共同日线收盘价不足，无法计算 ${target}。`],
    [/^(.+) shares the (left|right) axis with a different unit; choose an explicit panel for independent scaling\.$/,
      (label, axis) => `${chartSeriesDisplayLabel(label, language)} 与不同单位的序列共用${axis === "left" ? "左轴" : "右轴"}；请为独立缩放选择明确的面板。`],
    [/^(.+): (.+) bars, not the chart's (.+) bars\.$/,
      (label, served, chart) => `${chartSeriesDisplayLabel(label, language)}：实际为 ${served} 柱线，并非图表的 ${chart} 柱线。`],
    [/^([A-Za-z]+) market series cannot use the coarser (.+) viewport interval\. Choose Auto or (.+) \(or finer\)\.$/,
      (period, coarser, finer) =>
        `${chartPeriodLabel(period.toLowerCase(), language)}频市场序列不能使用较粗的 ${coarser} 时间粒度。请选择“自动”或 ${finer}（或更细粒度）。`],
    [/^(.+) is not valid for an economic scalar series\.$/,
      (value) => `${chartValidationValue(value, language)}不适用于经济标量序列。`],
    [/^(.+) is not valid for this source\.$/,
      (value) => `${chartSeriesDisplayLabel(value, language)}不适用于该来源。`],
    [/^(.+) is not valid for (.+)\.$/,
      (value, target) => `${chartValidationValue(value, language)}不适用于${chartSeriesDisplayLabel(target, language)}。`],
    [/^Panel (.+) may contain only one candle or OHLC series\.$/,
      (panel) => `${chartPanelLabel({ id: panel, label: panel }, language)}只能包含一条 K 线或 OHLC 序列。`],
    [/^(.+) already uses a candle or OHLC style on (.+)\. Give it another style first\.$/,
      (holder, panel) =>
        `${chartSeriesDisplayLabel(holder, language)} 已在${chartPanelLabel({ id: panel, label: panel }, language)}使用 K 线或 OHLC 样式，请先改用其他样式。`],
    [/^(.+) requires (\d+) input series\.$/,
      (kind, count) => `${chartStudyKindDisplay(kind, language)}需要 ${count} 条输入序列。`],
    [/^(.+) has nothing to draw\.$/,
      (name) => `${chartSeriesDisplayLabel(name, language)} 没有可绘制的数据。`],
    [/^Charts support up to (\d+) base series; (.+) draws (\d+)\.$/,
      (max, name, count) => `最多支持 ${max} 条基础序列；${chartSeriesDisplayLabel(name, language)} 需要绘制 ${count} 条。`],
    [/^That chart style is not compatible with (.+)\.$/,
      (series) => `该图表样式与 ${chartSeriesDisplayLabel(series, language)} 不兼容。`],
  ];
  for (const [pattern, render] of specialized) {
    const match = pattern.exec(message);
    if (match) return render(...match.slice(1).map((value) => value ?? ""));
  }
  const exact: Record<string, string> = {
    "Use a valid YYYY-MM-DD date": "请使用有效的 YYYY-MM-DD 日期",
    "Use two dates as YYYY-MM-DD to YYYY-MM-DD, or leave blank for the preset range.":
      "输入两个 YYYY-MM-DD 日期（YYYY-MM-DD 至 YYYY-MM-DD），或留空以使用预设区间。",
    "The start date must be before the end date.": "开始日期必须早于结束日期。",
    "Choose a whole volatility window of at least two sessions.": "请选择至少为 2 个交易日的整数波动率窗口。",
    "Choose a supported volatility estimator.": "请选择受支持的波动率估计量。",
    "Choose a valid chart range.": "请选择有效的图表区间。",
    "Choose a valid chart resolution.": "请选择有效的时间粒度。",
    "Choose either a log transform or a logarithmic panel scale, not both.":
      "请只选择对数变换或对数面板刻度之一，不要同时使用。",
    "Add a series before choosing a chart style.": "请先添加序列，再选择图表样式。",
    "Use the Series editor to style a multi-series chart.": "请使用序列编辑器设置多序列图表样式。",
    "An hour range needs the 1D range without a date window or period count.":
      "小时级区间需要使用 1D 范围，且不能设置日期区间或周期数量。",
    "Latest-observation count must be an integer from 1 to 10000.":
      "最新观测数量必须是 1 至 10000 的整数。",
    "Choose a supported realized volatility estimator.": "请选择受支持的已实现波动率估计量。",
    "A formula's name is text.": "公式名称必须是文本。",
    "Numeric study parameters must be finite.": "指标数值参数必须是有限数值。",
    "Study periods must be positive.": "指标周期必须为正数。",
    "Realized volatility needs a whole window of at least two sessions.":
      "已实现波动率需要至少两个交易日的整数窗口。",
    "MACD fast period must be shorter than slow period.": "MACD 快线周期必须短于慢线周期。",
    "A leverage factor is a nonzero multiple of at most 5, such as 3 or -3.":
      "杠杆倍数必须是不超过 5 的非零倍数，例如 3 或 -3。",
    "Chart has no data series.": "图表没有数据序列。",
    "The full history did not load; showing the last year.": "完整历史未能加载，现显示最近一年。",
    "A multiplier of 0 removes its series; leave the term out instead.": "乘数为 0 会移除该序列；请直接省略该项。",
    "A formula cannot be divided by 0.": "公式不能除以 0。",
    "A multiplier of 0 removes the formula; leave it out instead.": "乘数为 0 会移除公式；请直接省略该项。",
    "Series catalog unavailable.": "序列目录不可用。",
    "Invalid series catalog response": "序列目录响应无效",
    "Series search failed.": "序列搜索失败。",
    "Use SYMBOL, SYMBOL:field, FRED:series, or CAP:capability-id:series-id.":
      "请使用 SYMBOL、SYMBOL:field、FRED:series 或 CAP:capability-id:series-id。",
    "Unsupported chart spec version": "不支持的图表规格版本",
    "Invalid date range.": "日期范围无效。",
    "Invalid chart resolution.": "时间粒度无效。",
    "Custom date window must contain valid ordered dates.": "自定义日期区间必须包含有效的有序日期。",
    "At least one chart panel is required.": "至少需要一个图表面板。",
    "Panel ID is required.": "面板 ID 为必填项。",
    "Panel height must be positive.": "面板高度必须为正数。",
    "Series ID is required.": "序列 ID 为必填项。",
    "Security symbol is required.": "证券代码为必填项。",
    "Quarter-over-quarter change requires quarterly or finer data.": "环比变化需要季度或更高频率的数据。",
    "TTM is not a valid market-price aggregation period.": "TTM 不是有效的市场价格聚合周期。",
    "Financial fields support automatic, quarterly, annual, or TTM periods.":
      "财务字段支持自动、季度、年度或 TTM 周期。",
    "Economic series ID is required.": "经济序列 ID 为必填项。",
    "Chart series capability ID is invalid.": "图表序列能力 ID 无效。",
    "Provider series ID is invalid.": "提供方序列 ID 无效。",
    "OHLC styles require raw values.": "OHLC 样式要求原始值。",
    "Study ID is required.": "指标 ID 为必填项。",
  };
  if (exact[message]) return exact[message]!;
  const patterns: Array<[RegExp, string]> = [
    [/^Charts support up to (\d+) base series\.$/, "最多支持 $1 条基础序列。"],
    [/^"(.+)" is not a formula\.$/, "“$1”不是公式。"],
    [/^"(.+)" is not a chart series\.$/, "“$1”不是图表序列。"],
    [/^Unsupported chart spec version (.+)\.$/, "图表规格版本 $1 不受支持。"],
    [/^Duplicate panel ID (.+)\.$/, "面板 ID $1 重复。"],
    [/^Duplicate series ID (.+)\.$/, "序列 ID $1 重复。"],
    [/^Duplicate study ID (.+)\.$/, "指标 ID $1 重复。"],
    [/^Panel (.+) does not exist\.$/, "面板 $1 不存在。"],
    [/^Unknown field (.+)\.$/, "未知字段 $1。"],
    [/^Panel (.+) has more than two unit groups; normalize a series or use another panel\.$/, "面板 $1 包含两种以上单位，请对序列进行归一化或使用其他面板。"],
    [/^formula requires 1 to (\d+) input series\.$/, "公式需要 1 至 $1 条输入序列。"],
    [/^Input series (.+) does not exist\.$/, "输入序列 $1 不存在。"],
    [/^A chart supports at most (\d+) base series\.$/, "图表最多支持 $1 条基础序列。"],
    [/^(.+) is a number with no series: each term multiplies one series, such as 42\*HO=F\.$/, "$1 是未关联序列的数字：每一项须乘以一条序列，例如 42*HO=F。"],
    [/^(.+) multiplies two series\. Each term is one series times numbers, such as 42\*HO=F\.$/, "$1 将两条序列相乘。每一项应为一条序列乘以数字，例如 42*HO=F。"],
    [/^(.+) appears twice\. Write it once with its combined multiplier, such as 2\*(.+)\.$/, "$1 出现两次。请合并系数并只写一次，例如 2*$2。"],
    [/^(.+) appears twice in the formula\. Use each series once\.$/, "$1 在公式中出现两次。每条序列只能使用一次。"],
    [/^A formula takes up to (\d+) series\.$/, "公式最多支持 $1 条序列。"],
    [/^The brackets in "(.+)" do not pair up\.$/, "“$1”中的括号不配对。"],
    [/^The formula ends with "(.+)"; add the series it applies to\.$/, "公式以“$1”结尾；请补充它作用的序列。"],
    [/^Expected a number or a series, not "(.+)"\.$/, "应为数字或序列，而不是“$1”。"],
    [/^Expected \+ or - after (.+), not "(.+)"\.$/, "$1 后应为 + 或 -，而不是“$2”。"],
    [/^Unexpected "(.+)" after the formula\.$/, "公式后出现意外内容“$1”。"],
  ];
  for (const [pattern, replacement] of patterns) {
    if (pattern.test(message)) return message.replace(pattern, replacement);
  }
  return message;
}

/** A readable label for a chart resolution in the UI (`Auto (1h)` / `1m`, etc.). */
export function chartAutoResolutionLabel(interval: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `自动（${interval}）` : `Auto (${interval})`;
}

export function chartRvEstimatorLabel(estimator: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return estimator.split("-").map((word) => word[0]!.toUpperCase() + word.slice(1)).join("-");
  if (estimator === "close-to-close") return "收盘至收盘（Close-to-close）";
  if (estimator === "parkinson") return "Parkinson";
  if (estimator === "garman-klass") return "Garman-Klass";
  if (estimator === "rogers-satchell") return "Rogers-Satchell";
  if (estimator === "yang-zhang") return "Yang-Zhang";
  return estimator;
}
