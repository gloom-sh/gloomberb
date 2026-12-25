import type { ChartResolution } from "../../../../components/chart/core/types";
import { CHART_RESOLUTIONS, TIME_RANGES as CHART_RANGES } from "../../../../time-series/range";
import { formatChartResolution } from "./viewport-labels";
import { CHART_BAR_SIZE_PRESETS, parseChartResolution, sortChartBarSizes, type ChartBarSize } from "../../../../time-series/resolution";

export { CHART_BAR_SIZE_PRESETS };
import type {
  PaneSettingField,
  PaneSettingOption,
  PaneSettingsContext,
  PaneSettingsDef,
} from "../../../../types/plugin";
import type {
  ChartPanelSpec,
  ChartSeriesSpec,
  ChartSpec,
  ChartStudySpec,
  SeriesStyle,
} from "../../../../time-series/types";
import { isOhlcSeriesStyle } from "../../../../time-series/spec";
import { isMarketFieldId } from "../../../../time-series/field-catalog";
import { priceComparisonSeriesIds } from "../../../../time-series/price-comparison";
import { chartRangeChoice, chartRangeChoices, withChartRange, type ChartRangeChoice } from "./chart-range";
import { REALIZED_VOLATILITY_ESTIMATORS, isRealizedVolatilityEstimator } from "../../../../market-data/realized-volatility";
import { chartSeriesLabel, formatSeriesExpression } from "./series-expression";
import { applySeriesStyle, getCompatibleSeriesStyles } from "./chart-spec-edit";
import {
  builtinStudyPeriod,
  builtinStudySetting,
  builtinVwapAnchors,
  defaultStudyPeriod,
  getSelectedBuiltinStudies,
  isNumberSettingStudy,
  isPeriodStudy,
  getSelectedPairStudies,
  setBuiltinStudies,
  setPairStudies,
  type BuiltinStudySelection,
  type PairStudySelection,
} from "./studies";
import { dateOptionError, readCalendarDate } from "../../../../utils/calendar-date";
import { buildCustomChartPreset, buildEmptyChartPreset, buildPriceChartPreset } from "./presets";
import {
  CHART_SPEC_SETTING_KEY,
  parseChartSpecOr,
} from "./chart-spec";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import {
  chartCandleColourLabel,
  chartErrorMessage,
  chartFormulaDescription,
  chartFormulaLabel,
  chartRvEstimatorLabel,
  chartSeriesSpecDisplayLabel,
  chartStyleLabel,
  chartTemplate,
  chartText,
} from "./chart-display";
import { errorMessage } from "../../../../utils/errors";

export { CHART_RANGES, CHART_RESOLUTIONS };

/** The ranges the settings offer: the hours of a session too on a chart of a market series' own prices, as its range bar does. */
function chartSettingsRanges(spec: ChartSpec) {
  return chartRangeChoices(!priceComparisonSeriesIds(spec) && spec.series.some((entry) => (
    entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId)
  )));
}

/** `sizes` with `current` among them in order of length, when the chart is set to one they lack. */
export function withChartBarSize<T extends ChartBarSize>(sizes: readonly T[], current: ChartResolution): Array<T | ChartBarSize> {
  return current === "auto" || sizes.includes(current as T) ? [...sizes] : sortChartBarSizes([...sizes, current]);
}

/** Full name and short form for each builtin indicator; the label adds its period. */
const CHART_STUDY_NAMES: Record<BuiltinStudySelection, { name: string; short?: string; description: string }> = {
  volume: { name: "Volume", description: "Volume columns in a lower panel." },
  sma20: { name: "Simple moving average", short: "SMA", description: "Simple moving average on the primary price series." },
  sma50: { name: "Simple moving average", short: "SMA", description: "Simple moving average on the primary price series." },
  sma200: { name: "Simple moving average", short: "SMA", description: "Simple moving average on the primary price series." },
  ema20: { name: "Exponential moving average", short: "EMA", description: "Exponential moving average on the primary price series." },
  bollinger20: { name: "Bollinger Bands", short: "BB", description: "Bollinger Bands at two standard deviations." },
  vwap: { name: "VWAP", description: "Volume-weighted average price from each regular open, on intraday bars." },
  "anchored-vwap": { name: "Anchored VWAP", description: "Volume-weighted average price from bars you pick." },
  "volume-profile": { name: "Volume profile", description: "Volume at each price over the bars in view, with its point of control and 70% value area." },
  rsi14: { name: "Relative strength index", short: "RSI", description: "Relative Strength Index in a lower panel." },
  macd: { name: "MACD", short: "12, 26, 9", description: "12/26/9 MACD in a lower panel." },
  atr14: { name: "Average true range", short: "ATR", description: "Average true range in a lower panel." },
  "realized-vol": { name: "Realized volatility", description: "Annualized daily volatility in a lower panel." },
};

/** Title of the prompt that edits a study's period: `SMA period`. */
export function chartStudyPeriodTitle(selection: BuiltinStudySelection, language: AppLanguage = getLanguage()): string {
  const info = CHART_STUDY_NAMES[selection];
  return language === "zh-CN"
    ? `${chartText(info.name, language)}周期`
    : `${info.short ?? info.name} period`;
}

/** `Simple moving average (SMA 50)`: the name, the acronym and the period it runs with. */
function chartStudyLabel(selection: BuiltinStudySelection, period: number | null, language: AppLanguage): string {
  const { name, short } = CHART_STUDY_NAMES[selection];
  const displayName = chartText(name, language);
  if (!short) return displayName;
  const inside = isPeriodStudy(selection) && period != null ? `${short} ${period}` : short;
  return language === "zh-CN" ? `${displayName}（${inside}）` : `${displayName} (${inside})`;
}

/**
 * The row label with the setting the study runs with on this chart:
 * `Simple moving average (SMA 50)`, `VWAP (±2σ bands)`, `Anchored VWAP (2 anchors)`.
 */
export function chartStudySettingLabel(selection: BuiltinStudySelection, spec: ChartSpec | null, language: AppLanguage = getLanguage()): string {
  const { name } = CHART_STUDY_NAMES[selection];
  const displayName = chartText(name, language);
  if (selection === "anchored-vwap") {
    const count = spec ? builtinVwapAnchors(spec).length : 0;
    return count <= 0 ? displayName
      : language === "zh-CN" ? `${displayName}（${count} 个锚点）`
        : `${displayName} (${count} anchor${count === 1 ? "" : "s"})`;
  }
  if (isNumberSettingStudy(selection)) {
    const value = spec ? builtinStudySetting(spec, selection) : null;
    if (!value) return displayName;
    if (selection === "vwap") return language === "zh-CN" ? `${displayName}（±${value}σ 带宽）` : `${displayName} (±${value}σ bands)`;
    return language === "zh-CN" ? `${displayName}（${value} 行）` : `${displayName} (${value} rows)`;
  }
  return chartStudyLabel(selection, spec ? builtinStudyPeriod(spec, selection) : defaultStudyPeriod(selection), language);
}

function chartStudyOptions(spec: ChartSpec | null, language: AppLanguage = getLanguage()) {
  return (Object.keys(CHART_STUDY_NAMES) as BuiltinStudySelection[]).map((value) => ({
    value,
    label: chartStudySettingLabel(value, spec, language),
    description: chartText(CHART_STUDY_NAMES[value].description, language),
  }));
}

const BUILTIN_STUDY_SELECTIONS = Object.keys(CHART_STUDY_NAMES) as BuiltinStudySelection[];

/** The indicator options with the settings this chart actually uses. */
export function chartStudyOptionsFor(
  spec: ChartSpec,
  language: AppLanguage = getLanguage(),
): Array<PaneSettingOption & { value: BuiltinStudySelection }> {
  return chartStudyOptions(spec, language);
}

const CHART_FORMULA_OPTIONS: Array<PaneSettingOption & { value: PairStudySelection }> = [
  { value: "ratio", label: "Ratio", description: "First series divided by the second series." },
  { value: "spread", label: "Spread", description: "First series minus the second series." },
  { value: "correlation", label: "Correlation 20", description: "20-observation rolling return correlation on shared observation times." },
];

export function chartFormulaOptions(language: AppLanguage = getLanguage()): Array<PaneSettingOption & { value: PairStudySelection }> {
  return CHART_FORMULA_OPTIONS.map((option) => ({
    ...option,
    label: chartFormulaLabel(option.value, language),
    description: chartFormulaDescription(option.value, language),
  }));
}

const CHART_SETTING_KEYS = {
  series: "chartSeries",
  indicators: "chartIndicators",
  formulas: "chartFormulas",
  dateWindow: "chartDateWindow",
  range: "chartRange",
  resolution: "chartResolution",
  mode: "chartMode",
  realizedVolWindow: "chartRealizedVolWindow",
  realizedVolEstimator: "chartRealizedVolEstimator",
} as const;

/**
 * Whether rising candles take their series' colour or the theme's gain colour.
 * Kept beside the spec in the pane's settings, so a build without it opens the
 * chart unchanged; it is not one of CHART_SETTING_KEYS, which a spec edit
 * clears as derived from the spec.
 */
export const CHART_CANDLE_COLOURS_SETTING_KEY = "chartCandleColours";

/** `auto` draws one instrument in the theme's gain and loss colours and compared ones in their own (chartSeriesColours). */
export type ChartCandleColours = "auto" | "series" | "change";

export function chartCandleColours(value: unknown): ChartCandleColours {
  return value === "change" || value === "series" ? value : "auto";
}

function fallbackSpec(symbol: string | null | undefined): ChartSpec {
  return symbol ? buildPriceChartPreset(symbol) : buildEmptyChartPreset();
}

function sourceKey(series: ChartSeriesSpec): string {
  return formatSeriesExpression(series).toLowerCase();
}

/**
 * The compact style picker is intentionally scoped to a chart with exactly one
 * authored series. Multi-series styling belongs in the Series editor where the
 * target is explicit, even when all but one series are currently hidden.
 */
function getChartInlineStyleTarget(spec: ChartSpec): ChartSeriesSpec | null {
  return spec.series.length === 1 ? spec.series[0] ?? null : null;
}

function getChartInlineStyles(spec: ChartSpec): SeriesStyle[] {
  const target = getChartInlineStyleTarget(spec);
  if (!target) return [];
  const fieldId = target.source.kind === "security" ? target.source.fieldId : "";
  const anotherOhlcSeriesSharesPanel = spec.series.some((series) => (
    series.id !== target.id
    && series.panelId === target.panelId
    && isOhlcSeriesStyle(series.style)
  ));
  return getCompatibleSeriesStyles(fieldId).filter((style) => (
    !anotherOhlcSeriesSharesPanel || !isOhlcSeriesStyle(style)
  ));
}

function reconcileBasePanels(
  existing: readonly ChartPanelSpec[],
  authored: readonly ChartPanelSpec[],
  series: readonly ChartSeriesSpec[],
  studies: readonly ChartStudySpec[],
): ChartPanelSpec[] {
  const requiredIds = new Set([
    "main",
    ...series.map((entry) => entry.panelId),
    ...studies.map((entry) => entry.panelId),
  ]);
  const existingById = new Map(existing.map((panel) => [panel.id, panel] as const));
  const authoredById = new Map(authored.map((panel) => [panel.id, panel] as const));
  return [...requiredIds].map((id) => (
    existingById.get(id)
    ?? authoredById.get(id)
    ?? { id }
  ));
}

function replaceChartSeriesFromExpression(
  spec: ChartSpec,
  expression: string,
): ChartSpec {
  const authored = buildCustomChartPreset(expression);
  const existingBySource = new Map<string, ChartSeriesSpec[]>();
  for (const series of spec.series) {
    const key = sourceKey(series);
    existingBySource.set(key, [...(existingBySource.get(key) ?? []), series]);
  }

  const authoredIds = new Map<string, string>();
  const series = authored.series.map((entry) => {
    const matches = existingBySource.get(sourceKey(entry));
    const kept = matches?.shift() ?? entry;
    authoredIds.set(entry.id, kept.id);
    return kept;
  });
  const seriesIds = new Set(series.map((entry) => entry.id));
  // A typed formula replaces the chart's formula; a typed list keeps it while its legs remain.
  const authoredFormulas = authored.studies.filter((study) => study.kind === "formula").map((study) => ({
    ...study,
    inputSeriesIds: study.inputSeriesIds.map((id) => authoredIds.get(id) ?? id),
  }));
  const retainedStudies = [
    ...spec.studies.filter((study) => (
      (authoredFormulas.length === 0 || study.kind !== "formula")
      && study.inputSeriesIds.every((seriesId) => seriesIds.has(seriesId))
    )),
    ...authoredFormulas,
  ];
  const builtinStudies = getSelectedBuiltinStudies(spec);
  const pairStudies = getSelectedPairStudies(spec);
  const panels = reconcileBasePanels(spec.panels, authored.panels, series, retainedStudies);
  const base: ChartSpec = {
    ...spec,
    series,
    studies: retainedStudies,
    panels,
  };
  return setPairStudies(setBuiltinStudies(base, builtinStudies), pairStudies);
}

function formatDateWindow(spec: ChartSpec): string {
  const window = spec.viewport.dateWindow;
  return window ? `${window.start} to ${window.end}` : "";
}

function parseDate(value: string): string {
  const date = readCalendarDate(value);
  if (!date) throw new Error(dateOptionError(value.trim(), "", { subject: "a date" }));
  return date;
}

const WINDOW_SEPARATOR = /\s+(?:to|through)\s+|\s*至\s*|\s*(?:\.\.|–|—)\s*/i;

/** The two dates of a window: around "to", "through", "至", ".." or a dash, or around a comma between dates that have none of their own (2026-10-01, 2026-10-20). */
function splitDateWindow(text: string): string[] | null {
  const words = text.split(WINDOW_SEPARATOR);
  if (words.length === 2 && words.every(Boolean)) return words;
  const commas = text.split(/\s*,\s*/);
  return commas.length === 2 && commas.every((part) => readCalendarDate(part) != null) ? commas : null;
}

function parseDateWindow(value: string): { start: string; end: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parts = splitDateWindow(trimmed);
  if (!parts) {
    throw new Error("Use two dates as YYYY-MM-DD to YYYY-MM-DD, or leave blank for the preset range.");
  }
  const start = parseDate(parts[0]!);
  const end = parseDate(parts[1]!);
  if (start > end) throw new Error("The start date must be before the end date.");
  return { start, end };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  return value;
}

function requireSelection<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T[] {
  if (!Array.isArray(value) || value.some((entry) => (
    typeof entry !== "string" || !allowed.includes(entry as T)
  ))) {
    throw new Error(`Choose valid ${label.toLowerCase()} options.`);
  }
  return value as T[];
}

function cleanDerivedSettings(
  settings: Record<string, unknown>,
  spec: ChartSpec,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...settings,
    [CHART_SPEC_SETTING_KEY]: spec,
  };
  for (const key of Object.values(CHART_SETTING_KEYS)) delete next[key];
  delete next.chartExpression;
  return next;
}

function applyChartComposerPaneSetting(
  settings: Record<string, unknown>,
  field: PaneSettingField,
  value: unknown,
  context?: Pick<PaneSettingsContext, "activeTicker">,
): Record<string, unknown> {
  const spec = parseChartSpecOr(
    settings[CHART_SPEC_SETTING_KEY],
    fallbackSpec(context?.activeTicker),
  );
  let nextSpec = spec;

  switch (field.key) {
    case CHART_SETTING_KEYS.series:
      nextSpec = replaceChartSeriesFromExpression(spec, requireString(value, "Series"));
      break;
    case CHART_SETTING_KEYS.indicators:
      nextSpec = setBuiltinStudies(
        spec,
        requireSelection(
          value,
          BUILTIN_STUDY_SELECTIONS,
          "indicator",
        ),
      );
      break;
    case CHART_SETTING_KEYS.formulas:
      nextSpec = setPairStudies(
        spec,
        requireSelection(
          value,
          CHART_FORMULA_OPTIONS.map((option) => option.value),
          "formula",
        ),
      );
      break;
    case CHART_SETTING_KEYS.realizedVolWindow:
    case CHART_SETTING_KEYS.realizedVolEstimator: {
      const editingWindow = field.key === CHART_SETTING_KEYS.realizedVolWindow;
      const parameter = editingWindow ? "window" : "estimator";
      const parsed = editingWindow ? Number(requireString(value, "Realized volatility window")) : value;
      if (editingWindow && (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 2)) {
        throw new Error("Choose a whole volatility window of at least two sessions.");
      }
      if (!editingWindow && !isRealizedVolatilityEstimator(parsed)) throw new Error("Choose a supported volatility estimator.");
      nextSpec = {
        ...spec,
        studies: spec.studies.map((study) => study.kind === "realized-vol" && study.id.startsWith("builtin:")
          ? { ...study, parameters: { ...study.parameters, [parameter]: parsed as number | string } } : study),
      };
      break;
    }
    case CHART_SETTING_KEYS.dateWindow: {
      const dateWindow = parseDateWindow(requireString(value, "Date window"));
      nextSpec = {
        ...spec,
        viewport: {
          ...spec.viewport,
          dateWindow,
          maxPoints: undefined,
        },
      };
      break;
    }
    case CHART_SETTING_KEYS.range: {
      const range = requireString(value, "Range") as ChartRangeChoice;
      if (!chartSettingsRanges(spec).includes(range)) throw new Error("Choose a valid chart range.");
      nextSpec = { ...spec, viewport: withChartRange(spec.viewport, range) };
      break;
    }
    case CHART_SETTING_KEYS.resolution: {
      const resolution = parseChartResolution(requireString(value, "Resolution"));
      if (!resolution) throw new Error("Choose a valid chart resolution.");
      nextSpec = { ...spec, viewport: { ...spec.viewport, resolution } };
      break;
    }
    case CHART_SETTING_KEYS.mode: {
      const target = getChartInlineStyleTarget(spec);
      const mode = requireString(value, "Mode") as SeriesStyle;
      if (!target) {
        throw new Error(spec.series.length === 0
          ? "Add a series before choosing a chart style."
          : "Use the Series editor to style a multi-series chart.");
      }
      if (!getChartInlineStyles(spec).includes(mode)) {
        throw new Error(`That chart style is not compatible with ${chartSeriesLabel(target)}.`);
      }
      nextSpec = {
        ...spec,
        series: spec.series.map((series) => (
          series.id === target.id ? applySeriesStyle(series, mode) : series
        )),
      };
      break;
    }
    default:
      return { ...settings, [field.key]: value };
  }

  return cleanDerivedSettings(settings, nextSpec);
}

export function buildChartComposerPaneSettingsDef(
  settings: Record<string, unknown>,
  activeTicker?: string | null,
  language: AppLanguage = getLanguage(),
): PaneSettingsDef {
  const spec = parseChartSpecOr(settings[CHART_SPEC_SETTING_KEY], fallbackSpec(activeTicker));
  const inlineStyleTarget = getChartInlineStyleTarget(spec);
  const modes = getChartInlineStyles(spec);
  const realizedVol = spec.studies.find((study) => study.kind === "realized-vol" && study.id.startsWith("builtin:"));
  const inlineStyleLabel = inlineStyleTarget
    ? language === "zh-CN" ? chartSeriesSpecDisplayLabel(inlineStyleTarget, language) : chartSeriesLabel(inlineStyleTarget)
    : null;
  const studyOptions = chartStudyOptions(spec, language);
  const formulaOptions = chartFormulaOptions(language);

  return {
    title: chartText("Chart Settings", language),
    values: {
      [CHART_SETTING_KEYS.series]: spec.series.map(formatSeriesExpression).join(", "),
      [CHART_SETTING_KEYS.indicators]: getSelectedBuiltinStudies(spec),
      [CHART_SETTING_KEYS.formulas]: getSelectedPairStudies(spec),
      [CHART_SETTING_KEYS.dateWindow]: formatDateWindow(spec),
      [CHART_SETTING_KEYS.range]: chartRangeChoice(spec.viewport),
      [CHART_SETTING_KEYS.resolution]: spec.viewport.resolution,
      [CHART_SETTING_KEYS.mode]: inlineStyleTarget?.style ?? "",
      [CHART_CANDLE_COLOURS_SETTING_KEY]: chartCandleColours(settings[CHART_CANDLE_COLOURS_SETTING_KEY]),
      ...(realizedVol ? {
        [CHART_SETTING_KEYS.realizedVolWindow]: String(realizedVol.parameters.window ?? 30),
        [CHART_SETTING_KEYS.realizedVolEstimator]: realizedVol.parameters.estimator ?? "close-to-close",
      } : {}),
    },
    fields: [
      {
        key: CHART_SETTING_KEYS.series,
        label: chartText("Series", language),
        description: chartText("Edit the chart sources. Press S in the pane for guided search and field suggestions.", language),
        type: "text",
        placeholder: "AAPL:price, MSFT:revenue, FRED:CPIAUCSL",
      },
      {
        key: CHART_SETTING_KEYS.indicators,
        label: chartText("Indicators", language),
        description: chartText("Choose price studies and lower-panel indicators.", language),
        type: "multi-select",
        options: studyOptions,
      },
      {
        key: CHART_SETTING_KEYS.formulas,
        label: chartText("Formulas", language),
        description: chartText("Compare two chart series with a derived formula.", language),
        type: "multi-select",
        options: formulaOptions,
      },
      ...(realizedVol ? [
        {
          key: CHART_SETTING_KEYS.realizedVolWindow,
          label: chartText("RV Window (sessions)", language),
          type: "text" as const,
          placeholder: "30",
        },
        {
          key: CHART_SETTING_KEYS.realizedVolEstimator,
          label: chartText("RV Estimator", language),
          type: "select" as const,
          options: REALIZED_VOLATILITY_ESTIMATORS.map((estimator) => ({
            value: estimator,
            label: chartRvEstimatorLabel(estimator, language),
          })),
        },
      ] : []),
      {
        key: CHART_SETTING_KEYS.dateWindow,
        label: chartText("Date Window", language),
        description: chartText("Enter two dates, such as 2026-10-01 to 2026-10-20. Leave blank to use the preset range.", language),
        type: "text",
        placeholder: chartText("2025-01-01 to 2026-01-01", language),
      },
      {
        key: CHART_SETTING_KEYS.range,
        label: chartText("Range", language),
        description: chartText("Set the preset time range and clear any custom date window.", language),
        type: "select",
        options: chartSettingsRanges(spec).map((range) => ({ value: range, label: range })),
      },
      {
        key: CHART_SETTING_KEYS.resolution,
        label: chartText("Resolution", language),
        description: chartText("Choose the observation interval, or let the chart select it automatically.", language),
        type: "select",
        options: ["auto" as const, ...withChartBarSize(CHART_BAR_SIZE_PRESETS, spec.viewport.resolution)].map((resolution) => ({
          value: resolution,
          label: resolution === "auto" ? chartText("Auto", language) : formatChartResolution(resolution),
        })),
      },
      ...(inlineStyleTarget
        ? [{
          key: CHART_SETTING_KEYS.mode,
          label: chartTemplate("Style ({series})", { series: inlineStyleLabel! }, language),
          description: chartTemplate("Choose how {series} is drawn.", { series: inlineStyleLabel! }, language),
          type: "select" as const,
          options: modes.map((mode) => ({ value: mode, label: language === "zh-CN" ? chartStyleLabel(mode, language) : mode.toUpperCase() })),
        }]
        : []),
      ...(spec.series.some((series) => isOhlcSeriesStyle(series.style))
        ? [{
          key: CHART_CANDLE_COLOURS_SETTING_KEY,
          label: chartText("Candle Colours", language),
          description: chartText("Automatic draws one instrument in the theme's gain and loss colours, and compared ones each in its own.", language),
          type: "select" as const,
          options: [
            { value: "auto", label: chartCandleColourLabel("auto", language) },
            { value: "series", label: chartCandleColourLabel("series", language) },
            { value: "change", label: chartCandleColourLabel("change", language) },
          ],
        }]
        : []),
    ],
    applyValue: (settings, field, value, context) => {
      try {
        return applyChartComposerPaneSetting(settings, field, value, context);
      } catch (error) {
        const message = errorMessage(error);
        const localized = chartErrorMessage(message, language);
        throw localized === message ? error : new Error(localized);
      }
    },
  };
}
