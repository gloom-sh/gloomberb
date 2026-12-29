import { formatFuturesGeneric, futuresGenericListing, isSameFuturesGeneric, type FuturesGeneric } from "../../../../utils/futures-generic";
import type {
  ChartPanelSpec,
  ChartSeriesSpec,
  ChartSpec,
  ChartStudySpec,
  SecuritySeriesSource,
  SeriesAxis,
  SeriesPeriod,
  SeriesStyle,
  SeriesTimestampMode,
  SeriesTransform,
} from "../../../../time-series/types";
import {
  canonicalTimeSeriesFieldId,
  getTimeSeriesField,
  isFundamentalFieldId,
} from "../../../../time-series/field-catalog";
import {
  coerceSeriesInterpolationForStyle,
  coerceSeriesTransformForStyle,
  isOhlcSeriesStyle,
} from "../../../../time-series/spec";
import type { InstrumentRef } from "../../../../market-data/request-types";
import type { BrokerContractRef } from "../../../../types/instrument";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey, sameListingKey } from "../../../../utils/exchanges";
import type { SeriesCatalogEntry, SeriesPlacement } from "../../../../series/types";
import { seriesUnitGroup } from "../../../../series/resolve";
import { standaloneSeriesCatalogEntries } from "../../../../series/standalone-catalog";
import { getSharedRegistry } from "../../../registry";
import { MAX_CHART_COMPOSER_SERIES } from "./chart-spec";
import { CHART_FIELD_IDS, normalizeInstrument, parseSeriesExpression, type ParsedSeriesExpression } from "./series-expression";

/** The chart's first generic future (CL1), whose roll and adjustment the pane's controls show. */
export function chartFuturesGeneric(spec: ChartSpec): FuturesGeneric | null {
  for (const entry of spec.series) {
    const generic = entry.source.kind === "security" ? futuresGenericListing(entry.source.instrument.symbol, entry.source.instrument.exchange) : null;
    if (generic) return generic;
  }
  return null;
}

/** Moves every generic future on the chart to another roll rule or adjustment; each is its own ticker (CL1F5R). */
export function setChartFuturesGeneric(spec: ChartSpec, change: Partial<Pick<FuturesGeneric, "roll" | "adjust">>): ChartSpec {
  let changed = false;
  const series = spec.series.map((entry) => {
    if (entry.source.kind !== "security") return entry;
    const generic = futuresGenericListing(entry.source.instrument.symbol, entry.source.instrument.exchange);
    if (!generic) return entry;
    const symbol = formatFuturesGeneric({ ...generic, ...change });
    if (symbol === generic.ticker) return entry;
    changed = true;
    return { ...entry, source: { ...entry.source, instrument: { ...entry.source.instrument, symbol } } };
  });
  return changed ? { ...spec, series } : spec;
}

export function getCompatibleSeriesStyles(fieldId: string): SeriesStyle[] {
  return getTimeSeriesField(fieldId)?.styles ?? ["line", "area", "step", "columns", "points"];
}

export function getCompatibleSeriesTransforms(fieldId: string): SeriesTransform[] {
  return getTimeSeriesField(fieldId)?.transforms ?? ["raw", "percent", "index100", "yoy", "qoq", "log"];
}

export function defaultFinancialTimestampMode(fieldId: string): SeriesTimestampMode | null {
  const canonical = canonicalTimeSeriesFieldId(fieldId);
  if (canonical.startsWith("fundamental.")) return "period-end";
  if (canonical.startsWith("valuation.")) return "available-at";
  return null;
}

export function applySeriesTimestampMode(
  series: ChartSeriesSpec,
  timestampMode: SeriesTimestampMode,
): ChartSeriesSpec {
  if (series.source.kind !== "security" || !isFundamentalFieldId(series.source.fieldId)) {
    return series;
  }
  return {
    ...series,
    source: { ...series.source, timestampMode },
  };
}

/** Apply visual invariants without changing the series' authored time basis. */
export function applySeriesStyle(series: ChartSeriesSpec, style: SeriesStyle): ChartSeriesSpec {
  return {
    ...series,
    style,
    transform: coerceSeriesTransformForStyle(style, series.transform),
    interpolation: coerceSeriesInterpolationForStyle(style),
  };
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "series";
}

function defaultSeriesPresentation(fieldId: string): {
  style: SeriesStyle;
  transform: SeriesTransform;
  axis: SeriesAxis;
  period: SeriesPeriod;
  panelId: string;
} {
  const field = getTimeSeriesField(fieldId);
  return {
    style: field?.defaultStyle ?? "line",
    transform: "raw",
    axis: "auto",
    period: field?.nativeFrequency === "daily" ? "auto" : field?.nativeFrequency ?? "auto",
    panelId: fieldId === CHART_FIELD_IDS.volume ? "volume" : "main",
  };
}

export function buildSeriesSpec(
  expression: ParsedSeriesExpression,
  index: number,
  overrides: Partial<Omit<ChartSeriesSpec, "id" | "source">> = {},
): ChartSeriesSpec {
  if (expression.kind === "capability") {
    const style = overrides.style ?? expression.style ?? "line";
    return {
      id: `${slug(expression.capabilityId)}-${slug(expression.seriesId)}-${index + 1}`,
      source: {
        kind: "capability",
        capabilityId: expression.capabilityId,
        seriesId: expression.seriesId,
      },
      ...(expression.label ? { label: expression.label } : {}),
      transform: expression.transform ?? "raw",
      axis: "auto",
      panelId: "main",
      ...overrides,
      style,
      interpolation: coerceSeriesInterpolationForStyle(style),
    };
  }
  if (expression.kind === "economic") {
    const style = overrides.style ?? "step";
    return {
      id: `fred-${slug(expression.seriesId)}-${index + 1}`,
      source: { kind: "economic", provider: "fred", seriesId: expression.seriesId },
      ...(expression.label ? { label: expression.label } : {}),
      transform: "raw",
      axis: "auto",
      panelId: "main",
      ...overrides,
      style,
      interpolation: coerceSeriesInterpolationForStyle(style),
    };
  }
  const presentation = defaultSeriesPresentation(expression.fieldId);
  const style = overrides.style ?? presentation.style;
  const timestampMode = defaultFinancialTimestampMode(expression.fieldId);
  return {
    id: `${slug(expression.symbol)}-${slug(expression.fieldId)}-${index + 1}`,
    source: {
      kind: "security",
      instrument: {
        symbol: expression.symbol,
        ...(expression.exchange ? { exchange: expression.exchange } : {}),
        ...(expression.brokerId ? { brokerId: expression.brokerId } : {}),
        ...(expression.brokerInstanceId ? { brokerInstanceId: expression.brokerInstanceId } : {}),
        ...(expression.instrument !== undefined ? { instrument: expression.instrument } : {}),
      },
      fieldId: expression.fieldId,
      period: presentation.period,
      ...(timestampMode ? { timestampMode } : {}),
    },
    ...(expression.label ? { label: expression.label } : {}),
    transform: presentation.transform,
    axis: presentation.axis,
    panelId: presentation.panelId,
    ...overrides,
    style,
    interpolation: coerceSeriesInterpolationForStyle(style),
  };
}

function uniqueSeriesId(series: readonly ChartSeriesSpec[], preferredId: string): string {
  if (!series.some((entry) => entry.id === preferredId)) return preferredId;
  let suffix = 2;
  while (series.some((entry) => entry.id === `${preferredId}-${suffix}`)) suffix += 1;
  return `${preferredId}-${suffix}`;
}

function coerceOhlcPanelCollision(
  series: ChartSeriesSpec,
  existing: readonly ChartSeriesSpec[],
): ChartSeriesSpec {
  return isOhlcSeriesStyle(series.style)
    && existing.some((entry) => (
      entry.panelId === series.panelId && isOhlcSeriesStyle(entry.style)
    ))
    ? applySeriesStyle(series, "line")
    : series;
}

function isFinancialSeries(series: ChartSeriesSpec): boolean {
  return series.source.kind === "security" && isFundamentalFieldId(series.source.fieldId);
}

function isMarketPriceSeries(series: ChartSeriesSpec): boolean {
  return series.source.kind === "security"
    && getTimeSeriesField(series.source.fieldId)?.unitGroup === "price";
}

/** The key a FRED or registered series' source has in `catalogUnitGroups`. */
function catalogSourceKey(source: ChartSeriesSpec["source"]): string | null {
  return source.kind === "economic" ? `economic:${source.seriesId.toUpperCase()}`
    : source.kind === "capability" ? `capability:${source.capabilityId}:${source.seriesId}`
      : null;
}

const catalogUnitGroupsByEntries = new WeakMap<readonly SeriesCatalogEntry[], ReadonlyMap<string, string>>();

/**
 * The unit group each FRED and registered series in the catalog resolves to,
 * by its source: `%` is `percent` for both, as they resolve, and a registered
 * series' other units are its own (`seriesUnitGroup`). A FRED series' other
 * units are left out: FRED's own unit decides those once it loads.
 */
function catalogUnitGroups(): ReadonlyMap<string, string> {
  const entries = getSharedRegistry()?.series?.catalog() ?? standaloneSeriesCatalogEntries();
  const known = catalogUnitGroupsByEntries.get(entries);
  if (known) return known;
  const groups = new Map<string, string>();
  for (const entry of entries) {
    if (entry.input || entry.lines?.length) continue;
    const parsed = parseSeriesExpression(entry.expression);
    const key = parsed && parsed.kind !== "security" ? catalogSourceKey(buildSeriesSpec(parsed, 0).source) : null;
    if (!key || groups.has(key)) continue;
    if (parsed!.kind === "capability") groups.set(key, seriesUnitGroup(entry.unit));
    else if (entry.unit === "%") groups.set(key, "percent");
  }
  catalogUnitGroupsByEntries.set(entries, groups);
  return groups;
}

/**
 * What a series is drawn against before it loads, so series in one unit share
 * a panel: a FRED or registered series in the catalog by its unit there
 * (`UST:2Y`, `CAP:policy-rate:jp` and `CAP:bond-yield:jp-2y` are all `%`),
 * any other by its source, which loads in a unit of its own. Three such
 * sources once took a panel each pair: a 2Y JGB yield went under the US and
 * Japanese policy rates and the 2Y Treasury, on a scale of its own.
 */
function effectiveSeriesUnitGroup(series: ChartSeriesSpec): string {
  if (series.transform === "percent" || series.transform === "yoy" || series.transform === "qoq") {
    return "percent";
  }
  if (series.transform === "index100") return "index";
  if (series.source.kind === "security") return getTimeSeriesField(series.source.fieldId)?.unitGroup ?? series.source.fieldId;
  const key = catalogSourceKey(series.source);
  const known = key ? catalogUnitGroups().get(key) : undefined;
  if (known) return known;
  return series.source.kind === "economic"
    ? `economic:${series.source.seriesId}`
    : `capability:${series.source.capabilityId}`;
}

export function nextGeneratedPanelId(
  spec: Pick<ChartSpec, "panels" | "series" | "studies">,
  prefix = "panel",
): string {
  const used = new Set([
    ...spec.panels.map((panel) => panel.id),
    ...spec.series.map((series) => series.panelId),
    ...spec.studies.map((study) => study.panelId),
  ]);
  let index = 2;
  while (used.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

function availableGenericPanelId(
  spec: ChartSpec,
  candidate: ChartSeriesSpec,
): string {
  const candidateGroup = effectiveSeriesUnitGroup(candidate);
  const canFit = (panelId: string) => {
    if (spec.studies.some((study) => study.panelId === panelId && panelId !== "main")) {
      return false;
    }
    const groups = new Set(
      spec.series
        .filter((series) => series.panelId === panelId)
        .map(effectiveSeriesUnitGroup),
    );
    return groups.has(candidateGroup) || groups.size < 2;
  };
  if (canFit(candidate.panelId)) return candidate.panelId;
  const generated = spec.panels
    .map((panel) => panel.id)
    .filter((panelId) => /^panel-\d+$/.test(panelId))
    .find(canFit);
  return generated ?? nextGeneratedPanelId(spec);
}

function availableFinancialPanelId(
  spec: ChartSpec,
  candidate: ChartSeriesSpec,
): string {
  const { series, studies } = spec;
  const candidateGroup = effectiveSeriesUnitGroup(candidate);
  const existingPanelIds = [
    ...new Set(
      series
        .filter(isFinancialSeries)
        .map((entry) => entry.panelId)
        .filter((id) => id !== "main"),
    ),
  ];
  for (const panelId of existingPanelIds) {
    if (studies.some((study) => study.panelId === panelId)) continue;
    const occupants = series.filter((entry) => entry.panelId === panelId);
    const groups = new Set(occupants.filter(isFinancialSeries).map(effectiveSeriesUnitGroup));
    if (occupants.every(isFinancialSeries) && (groups.has(candidateGroup) || groups.size < 2)) {
      return panelId;
    }
  }

  let suffix = 1;
  while (true) {
    const panelId = suffix === 1 ? "fundamentals" : `fundamentals-${suffix}`;
    const occupants = series.filter((entry) => entry.panelId === panelId);
    const usedByStudy = studies.some((study) => study.panelId === panelId);
    if (occupants.length === 0 && !usedByStudy) return panelId;
    if (!usedByStudy && occupants.every(isFinancialSeries)) {
      const groups = new Set(occupants.map(effectiveSeriesUnitGroup));
      if (groups.has(candidateGroup) || groups.size < 2) return panelId;
    }
    suffix += 1;
  }
}

function placeAppendedSeriesByDefault(
  series: ChartSeriesSpec,
  spec: ChartSpec,
): ChartSeriesSpec {
  if (series.panelId !== "main") return series;
  if (isFinancialSeries(series) && spec.series.some(isMarketPriceSeries)) {
    return applySeriesTimestampMode({
      ...series,
      panelId: availableFinancialPanelId(spec, series),
    }, "available-at");
  }
  const sharesPanelWithFinancial = isMarketPriceSeries(series)
    && spec.series.some((entry) => (
      entry.panelId === series.panelId && isFinancialSeries(entry)
    ));
  return {
    ...series,
    panelId: sharesPanelWithFinancial
      ? nextGeneratedPanelId(spec)
      : availableGenericPanelId(spec, series),
  };
}

function ensureRequiredPanels(
  existing: readonly ChartPanelSpec[],
  series: readonly ChartSeriesSpec[],
  studies: readonly ChartStudySpec[],
): ChartPanelSpec[] {
  const known = new Set(existing.map((panel) => panel.id));
  return [
    ...existing,
    ...panelsForSeries(series, studies).filter((panel) => !known.has(panel.id)),
  ];
}

type SecuritySeries = ChartSeriesSpec & { source: SecuritySeriesSource };

/** A ticker's price as a comparison counts it: its OHLCV bars or its closes. */
function isComparablePriceField(fieldId: string): boolean {
  const field = getTimeSeriesField(fieldId)?.id;
  return field === CHART_FIELD_IDS.price || field === CHART_FIELD_IDS.close;
}

/**
 * The first price the chart draws rebased (CMP's closes as % change, or an
 * index of 100), which a ticker's price added to the chart joins: one it
 * shows before one hidden from the legend.
 */
function rebasedPriceLeg(spec: ChartSpec): SecuritySeries | null {
  const legs = spec.series.filter((entry): entry is SecuritySeries => (
    entry.source.kind === "security"
    && isComparablePriceField(entry.source.fieldId)
    && (entry.transform === "percent" || entry.transform === "index100")
  ));
  return legs.find((entry) => entry.visible !== false) ?? legs[0] ?? null;
}

/**
 * `instrument`'s price drawn as `leg`, a leg of a comparison, is: the same
 * field, style, transform, axis, panel and period, so the chart compares one
 * more ticker. Its own id; its colour comes with its place in the chart.
 */
export function buildComparisonLeg(
  instrument: {
    symbol: string;
    exchange?: string;
    brokerId?: string;
    brokerInstanceId?: string;
    instrument?: BrokerContractRef | null;
    label?: string;
  },
  leg: SecuritySeries,
  index: number,
): ChartSeriesSpec {
  const { symbol, exchange, brokerId, brokerInstanceId, instrument: contract, label } = instrument;
  const built = buildSeriesSpec({
    kind: "security",
    symbol,
    ...(exchange ? { exchange } : {}),
    ...(brokerId ? { brokerId } : {}),
    ...(brokerInstanceId ? { brokerInstanceId } : {}),
    ...(contract !== undefined ? { instrument: contract } : {}),
    ...(label ? { label } : {}),
    fieldId: leg.source.fieldId,
  }, index, { style: leg.style, transform: leg.transform, axis: leg.axis, panelId: leg.panelId });
  return built.source.kind === "security" && leg.source.period
    ? { ...built, source: { ...built.source, period: leg.source.period } }
    : built;
}

export function appendChartSeries(
  spec: ChartSpec,
  expression: ParsedSeriesExpression,
  options: {
    /**
     * Whether a ticker's price joins the prices the chart draws rebased
     * (`buildComparisonLeg`); false for a formula's legs, which the formula
     * reads at their price. At its own defaults, SPY added to `CMP SMH, QQQ,
     * RSP` drew raw candles on a dollar axis beside the legs' % lines, and
     * the chart stopped comparing them.
     */
    joinComparison?: boolean;
  } = {},
): { spec: ChartSpec; series: ChartSeriesSpec } {
  const leg = options.joinComparison !== false && expression.kind === "security" && isComparablePriceField(expression.fieldId)
    ? rebasedPriceLeg(spec)
    : null;
  const built = leg && expression.kind === "security"
    ? buildComparisonLeg(expression, leg, spec.series.length)
    : coerceOhlcPanelCollision(
      placeAppendedSeriesByDefault(
        buildSeriesSpec(expression, spec.series.length),
        spec,
      ),
      spec.series,
    );
  const series = {
    ...built,
    id: uniqueSeriesId(spec.series, built.id),
  };
  const nextSeries = [...spec.series, series];
  return {
    series,
    spec: {
      ...spec,
      series: nextSeries,
      panels: ensureRequiredPanels(spec.panels, nextSeries, spec.studies),
    },
  };
}

/** The panel a ticker's price is drawn in, when the chart has it. */
function pricePanelOf(spec: ChartSpec, symbol: string | undefined): string | null {
  const wanted = symbol ? normalizeInstrument(symbol, true, true) : null;
  const key = wanted ? publicTickerKey(wanted.symbol, wanted.exchange) : null;
  const prices = spec.series.filter(isMarketPriceSeries);
  const named = key
    ? prices.find((entry) => entry.source.kind === "security" && (
      publicTickerKey(entry.source.instrument.symbol, entry.source.instrument.exchange) === key
      || entry.source.instrument.symbol === wanted!.symbol
    ))
    : undefined;
  return (named ?? prices[0])?.panelId ?? null;
}

/**
 * The chart with a registered series added where the series asks to be
 * drawn: its lines over its ticker's price (`price`), together in a panel of
 * their own under it (`panel`), or each where it fits.
 */
export function appendPlacedSeries(
  spec: ChartSpec,
  lines: readonly ParsedSeriesExpression[],
  options: { placement?: SeriesPlacement; symbol?: string; name: string },
): { spec: ChartSpec; series: ChartSeriesSpec } {
  if (lines.length === 0) throw new Error(`${options.name} has nothing to draw.`);
  if (spec.series.length + lines.length > MAX_CHART_COMPOSER_SERIES) {
    throw new Error(`Charts support up to ${MAX_CHART_COMPOSER_SERIES} base series; ${options.name} draws ${lines.length}.`);
  }
  if (!options.placement) {
    let next = spec;
    let last: ChartSeriesSpec | null = null;
    for (const line of lines) {
      const appended = appendChartSeries(next, line);
      next = appended.spec;
      last = appended.series;
    }
    return { spec: next, series: last! };
  }
  let panels = spec.panels;
  let panelId: string;
  if (options.placement === "price") {
    panelId = pricePanelOf(spec, options.symbol) ?? "main";
  } else if (spec.series.length === 0) {
    panelId = "main";
  } else {
    panelId = nextGeneratedPanelId(spec);
    panels = [...panels, { id: panelId, label: options.name, height: 0.3 }];
  }
  const series = [...spec.series];
  for (const line of lines) {
    const built = buildSeriesSpec(line, series.length, { panelId });
    series.push({ ...built, id: uniqueSeriesId(series, built.id) });
  }
  return {
    series: series.at(-1)!,
    spec: { ...spec, series, panels: ensureRequiredPanels(panels, series, spec.studies) },
  };
}

export function panelsForSeries(series: readonly ChartSeriesSpec[], studies: readonly ChartStudySpec[] = []): ChartPanelSpec[] {
  const panelIds = new Set(["main", ...series.map((entry) => entry.panelId), ...studies.map((entry) => entry.panelId)]);
  return [...panelIds].map((id) => ({
    id,
    ...(id === "volume" ? { label: "Volume", height: 0.24 } : {}),
    ...(id === "fundamentals" || /^fundamentals-\d+$/.test(id)
      ? { label: id === "fundamentals" ? "Fundamentals" : `Fundamentals ${id.slice("fundamentals-".length)}`, height: 0.35 }
      : {}),
    ...(id === "rsi" || id === "macd" || id === "atr" ? { label: id.toUpperCase(), height: 0.28 } : {}),
    ...(id === "formula" ? { label: "Formula", height: 0.3 } : {}),
    ...(id === "correlation" ? { label: "Correlation", height: 0.3 } : {}),
    ...(id === "decay" ? { label: "Decay", height: 0.3 } : {}),
    ...(id === "realized-vol" ? { label: "Realized Volatility", height: 0.3 } : {}),
    ...(/^panel-\d+$/.test(id) ? { label: `Panel ${id.slice("panel-".length)}`, height: 0.35 } : {}),
  }));
}

/** Keep arbitrary sources legible when one panel would require more than two axes. */
export function buildCustomSeries(expressions: readonly ParsedSeriesExpression[]): ChartSeriesSpec[] {
  const parsedSeries = expressions.map((expression, index) => buildSeriesSpec(expression, index));
  const mixedPriceAndFinancial = parsedSeries.some(isMarketPriceSeries)
    && parsedSeries.some(isFinancialSeries);
  const reservedPanelIds = new Set([
    "main",
    ...(mixedPriceAndFinancial ? ["fundamentals"] : []),
    ...parsedSeries.filter((series) => series.panelId !== "main").map((series) => series.panelId),
  ]);
  const panelGroups: Array<{ id: string; scope: string; groups: Set<string> }> = [];
  const builtSeries: ChartSeriesSpec[] = [];
  const nextPanelId = (prefix: "panel" | "fundamentals") => {
    let index = 2;
    while (reservedPanelIds.has(`${prefix}-${index}`)) index += 1;
    const id = `${prefix}-${index}`;
    reservedPanelIds.add(id);
    return id;
  };
  const allocatePanel = (scope: string, preferredId: string | null, unitGroup: string) => {
    const candidates = panelGroups.filter((entry) => entry.scope === scope);
    const panel = candidates.find((entry) => entry.groups.has(unitGroup))
      ?? candidates.find((entry) => entry.groups.size < 2)
      ?? (() => {
        const id = candidates.length === 0 && preferredId
          ? preferredId
          : nextPanelId(scope === "financial" ? "fundamentals" : "panel");
        const entry = { id, scope, groups: new Set<string>() };
        panelGroups.push(entry);
        reservedPanelIds.add(id);
        return entry;
      })();
    panel.groups.add(unitGroup);
    return panel.id;
  };

  parsedSeries.forEach((built) => {
    let candidate = built;
    if (built.panelId === "main") {
      const unitGroup = effectiveSeriesUnitGroup(built);
      const scope = mixedPriceAndFinancial
        ? isFinancialSeries(built)
          ? "financial"
          : isMarketPriceSeries(built) ? "price" : "other"
        : "main";
      const preferredId = scope === "financial"
        ? "fundamentals"
        : scope === "price" || scope === "main" ? "main" : null;
      candidate = {
        ...built,
        panelId: allocatePanel(scope, preferredId, unitGroup),
      };
      if (scope === "financial") {
        candidate = applySeriesTimestampMode(candidate, "available-at");
      }
    }
    builtSeries.push(coerceOhlcPanelCollision(candidate, builtSeries));
  });
  return builtSeries;
}

/**
 * Keep user-authored panel presentation while reconciling the panels needed by
 * the current series and studies. Indicator/formula toggles should only add or
 * remove their referenced panels; they must not reset labels, heights, order,
 * or logarithmic scales on panels that remain in use.
 */
export function reconcilePanels(
  existing: readonly ChartPanelSpec[],
  series: readonly ChartSeriesSpec[],
  studies: readonly ChartStudySpec[],
): ChartPanelSpec[] {
  const defaults = panelsForSeries(series, studies);
  const requiredIds = new Set(defaults.map((panel) => panel.id));
  const managedStudyPanelIds = new Set(["volume", "rsi", "macd", "atr", "formula", "correlation", "realized-vol", "decay"]);
  const retained = existing.filter((panel) => (
    requiredIds.has(panel.id) || !managedStudyPanelIds.has(panel.id)
  ));
  const retainedIds = new Set(retained.map((panel) => panel.id));
  return [
    ...retained,
    ...defaults.filter((panel) => !retainedIds.has(panel.id)),
  ];
}

/** Rebind research-context series without discarding authored chart choices. */
export function rebindChartSecuritySymbol(spec: ChartSpec, previous: string, next: string): ChartSpec {
  const previousInstrument = normalizeInstrument(previous, true, true);
  const nextInstrument = normalizeInstrument(next, true, true);
  if (!previousInstrument || !nextInstrument) return spec;
  const previousKey = publicTickerKey(previousInstrument.symbol, previousInstrument.exchange);
  const nextKey = publicTickerKey(nextInstrument.symbol, nextInstrument.exchange);
  if (previousKey === nextKey) return spec;
  let changed = false;
  // A registered series of a ticker (`zscore/AAPL`) names it after a slash.
  const previousSuffix = `/${encodeURIComponent(previousKey)}`;
  const series = spec.series.map((entry) => {
    if (entry.source.kind === "capability" && entry.source.seriesId.endsWith(previousSuffix)) {
      changed = true;
      const label = entry.label?.startsWith(`${previousKey} · `)
        ? `${nextKey} · ${entry.label.slice(previousKey.length + 3)}`
        : entry.label;
      return {
        ...entry,
        ...(label ? { label } : {}),
        source: {
          ...entry.source,
          seriesId: `${entry.source.seriesId.slice(0, -previousSuffix.length)}/${encodeURIComponent(nextKey)}`,
        },
      };
    }
    if (entry.source.kind !== "security"
      || publicTickerKey(entry.source.instrument.symbol, entry.source.instrument.exchange) !== previousKey) {
      return entry;
    }
    changed = true;
    const normalizedLabel = entry.label?.trim().toUpperCase();
    const label = normalizedLabel === previousKey || normalizedLabel === previousInstrument.symbol
      ? nextKey
      : entry.label;
    return {
      ...entry,
      ...(label ? { label } : { label: undefined }),
      source: {
        ...entry.source,
        instrument: nextInstrument,
      },
    };
  });
  return changed ? { ...spec, series } : spec;
}

/** Follow the research listing, including its venue, while keeping comparisons. */
export function rebindResearchChartSpec(spec: ChartSpec, previous: string | null, next: string | null): ChartSpec {
  const nextInstrument = next ? normalizeInstrument(next, true, true) : null;
  if (!nextInstrument) return spec;
  const previousInstrument = previous ? normalizeInstrument(previous, true, true) : null;
  const previousKey = previousInstrument && publicTickerKey(previousInstrument.symbol, previousInstrument.exchange);
  const nextKey = publicTickerKey(nextInstrument.symbol, nextInstrument.exchange);
  const securityKeys = spec.series.flatMap((entry) => entry.source.kind === "security"
    ? [publicTickerKey(entry.source.instrument.symbol, entry.source.instrument.exchange)]
    : []);
  if (previousKey && securityKeys.includes(previousKey)) {
    return rebindChartSecuritySymbol(spec, previousKey, nextKey);
  }
  // A restored chart can already contain the target after its old context was
  // lost. Do not replace an unrelated first comparison in that case.
  if (securityKeys.includes(nextKey)) return spec;
  // The Roll and Adjust controls rewrite a generic (CL1 to CL1F5R); it still
  // follows the same ticker, and moves on only when the ticker does.
  const followed = parsePublicTickerKey(previousKey ?? nextKey);
  const variant = securityKeys.find((key) => isSameFuturesGeneric(parsePublicTickerKey(key), followed));
  if (variant) return !previousKey || previousKey === nextKey ? spec : rebindChartSecuritySymbol(spec, variant, nextKey);
  // Either side can leave the venue out (MSFT beside a series on MSFT:XNAS): that series is still the followed one.
  const primary = securityKeys.find((key) => !!previousKey && sameListingKey(key, previousKey)) ?? securityKeys[0];
  return primary ? rebindChartSecuritySymbol(spec, primary, nextKey) : spec;
}

/**
 * Attach or clear broker contract metadata on research-tab series matching the
 * active ticker so broker-only contracts route with their conId and instance.
 */
export function bindResearchChartInstrument(spec: ChartSpec, target: InstrumentRef | null): ChartSpec {
  if (!target) return spec;
  const parsedTarget = parsePublicTickerKey(target.symbol);
  const targetSymbol = parsedTarget.symbol;
  const nextContract = target.instrument ?? null;
  const contractExchange = nextContract?.exchange === "SMART" ? nextContract.primaryExchange : nextContract?.exchange;
  const targetExchange = canonicalExchange(contractExchange || parsedTarget.exchange || target.exchange);
  const nextBrokerId = nextContract?.brokerId ?? target.brokerId;
  const nextBrokerInstanceId = nextContract?.brokerInstanceId ?? target.brokerInstanceId;
  let changed = false;

  const series = spec.series.map((entry) => {
    if (entry.source.kind !== "security") return entry;
    const current = entry.source.instrument;
    const currentParsed = parsePublicTickerKey(current.symbol);
    if (currentParsed.symbol !== targetSymbol) return entry;
    const currentExchange = canonicalExchange(currentParsed.exchange || current.exchange);
    const matchesExchange = !currentExchange
      || (nextContract
        ? currentExchange === targetExchange
          || (currentExchange === "SMART" && canonicalExchange(nextContract.exchange) === "SMART")
        : !targetExchange || currentExchange === targetExchange);
    if (!matchesExchange) return entry;

    const desiredExchange = current.exchange?.trim() || targetExchange || undefined;
    if (nextContract) {
      const same = (current.exchange ?? "") === (desiredExchange ?? "")
        && current.brokerId === nextBrokerId
        && current.brokerInstanceId === nextBrokerInstanceId
        && JSON.stringify(current.instrument ?? null) === JSON.stringify(nextContract);
      if (same) return entry;
      changed = true;
      return {
        ...entry,
        source: {
          ...entry.source,
          instrument: {
            ...current,
            ...(desiredExchange ? { exchange: desiredExchange } : {}),
            brokerId: nextBrokerId,
            brokerInstanceId: nextBrokerInstanceId,
            instrument: nextContract,
          },
        },
      };
    }

    if (current.instrument == null && !current.brokerId && !current.brokerInstanceId) {
      return entry;
    }
    changed = true;
    const { brokerId: _b, brokerInstanceId: _bi, instrument: _i, ...plainInstrument } = current;
    return {
      ...entry,
      source: {
        ...entry.source,
        instrument: plainInstrument,
      },
    };
  });

  return changed ? { ...spec, series } : spec;
}
