import { finiteOrNull } from "../utils/guards";
import { debugLog } from "../utils/debug-log";
import type {
  CapabilitySeriesSource,
  ChartSeriesSpec,
  ChartViewportSpec,
  ResolvedSeries,
  TimeSeriesPoint,
} from "../time-series/types";
import { TIME_RANGES } from "../time-series/range";
import { chartBarSizeSource, isChartResolution, isCustomChartResolution, isManualChartResolution, type ChartBarSize } from "../time-series/resolution";
import type {
  CapabilityInvoker,
  CapabilitySchema,
  ChartSeriesCatalogItem,
  ChartSeriesCatalogRequest,
  ChartSeriesResolveRequest,
} from "./types";

export const CHART_SERIES_CAPABILITY_KIND = "chart-series";

/** Words that ask for a government bond yield. */
const BOND_YIELD_WORDS = /\b(?:yield|yields|bond|bonds|treasury|treasuries|gilt|gilts|bund|bunds|govt|sovereign|mbono|bono|cetes|prefixado|jgb)\b/i;

/**
 * What a chart says of a `CAP:` series nothing answers to, whether no source has its first word or its
 * source has no series by the rest: that it is not covered, and where the nearest series are, never that a plugin or provider should be enabled (none would chart it).
 */
export function uncoveredCapabilityMessage(capabilityId: string, seriesId?: string): string {
  const name = seriesId ? `${capabilityId}:${seriesId}` : capabilityId;
  const words = name.replace(/[^A-Za-z0-9]+/g, " ");
  const nearest = BOND_YIELD_WORDS.test(words)
    ? "The government yields a chart can name are listed by gloom catalog \"10Y government bond\" (CAP:bond-yield:de-10y, UST:10Y); the 2- and 10-year yields of every market GC covers are on gloom fn GC --tab world."
    : "Series a chart can name: SYMBOL, SYMBOL:field, FUT:code, UST:maturity, FRED:series and GEO:series; gloom catalog lists them.";
  return `CAP:${name} is not covered: no chart series is called "${name}". ${nearest}`;
}
export const MAX_CHART_SERIES_CATALOG_ITEMS = 32;
export const MAX_CHART_SERIES_POINTS = 20_000;

const CAPABILITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SERIES_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~%:/-]{0,239}$/;
const chartSeriesLog = debugLog.createLogger("chart-series");
const rangeValue = oneOf(...TIME_RANGES);
const style = oneOf("line", "area", "step", "columns", "points", "candles", "hollow", "heikin-ashi", "ohlc", "hlc", "band");
const transform = oneOf("raw", "percent", "index100", "yoy", "qoq", "log");

export function isValidChartCapabilityId(value: string): boolean {
  return CAPABILITY_ID_PATTERN.test(value);
}

export function isValidChartSeriesId(value: string): boolean {
  return SERIES_ID_PATTERN.test(value);
}

function fail(path: string, message: string): never {
  throw new Error(`Invalid chart series ${path}: ${message}`);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected an object.");
  return value as Record<string, unknown>;
}

function onlyKeys(input: Record<string, unknown>, path: string, allowed: readonly string[]): void {
  const extra = Object.keys(input).find((key) => !allowed.includes(key));
  if (extra !== undefined) fail(path, `unsupported field "${extra}".`);
}

function boundedString(value: unknown, path: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    fail(path, `expected a non-empty string of at most ${max} characters.`);
  }
  return value;
}

function optionalString(value: unknown, path: string, max: number): string | undefined {
  return value === undefined ? undefined : boundedString(value, path, max);
}

function catalogRequest(value: unknown): ChartSeriesCatalogRequest {
  const input = object(value, "catalog request");
  onlyKeys(input, "catalog request", ["query", "limit"]);
  const query = input.query === undefined ? undefined : optionalString(input.query, "catalog query", 200);
  const limit = input.limit === undefined ? 8 : input.limit;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_CHART_SERIES_CATALOG_ITEMS) {
    fail("catalog limit", `expected an integer from 1 to ${MAX_CHART_SERIES_CATALOG_ITEMS}.`);
  }
  return { ...(query !== undefined ? { query } : {}), limit: limit as number };
}

function viewport(value: unknown): ChartViewportSpec {
  const input = object(value, "resolve viewport");
  onlyKeys(input, "resolve viewport", ["range", "resolution", "dateWindow", "maxPoints", "extendedHours"]);
  const range = rangeValue(input.range, "viewport range");
  if (!isChartResolution(input.resolution)) fail("viewport resolution", `unsupported value ${String(input.resolution)}.`);
  const resolution = input.resolution;
  if (input.extendedHours !== undefined && typeof input.extendedHours !== "boolean") fail("viewport extended hours", "expected a boolean.");
  let dateWindow: ChartViewportSpec["dateWindow"];
  if (input.dateWindow !== undefined) {
    const window = object(input.dateWindow, "viewport date window");
    onlyKeys(window, "viewport date window", ["start", "end"]);
    const start = boundedString(window.start, "viewport start", 40);
    const end = boundedString(window.end, "viewport end", 40);
    const startTime = Date.parse(start);
    const endTime = Date.parse(end);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime) {
      fail("viewport date window", "expected valid ordered bounds.");
    }
    dateWindow = { start, end };
  }
  let maxPoints: number | undefined;
  if (input.maxPoints !== undefined) {
    if (!Number.isInteger(input.maxPoints) || (input.maxPoints as number) < 1 || (input.maxPoints as number) > 10_000) {
      fail("viewport maxPoints", "expected an integer from 1 to 10000.");
    }
    maxPoints = input.maxPoints as number;
  }
  return {
    range, resolution, ...(dateWindow ? { dateWindow } : {}), ...(maxPoints ? { maxPoints } : {}),
    ...(input.extendedHours === true ? { extendedHours: true } : {}),
  };
}

function resolveRequest(value: unknown): ChartSeriesResolveRequest {
  const input = object(value, "resolve request");
  onlyKeys(input, "resolve request", ["seriesId", "viewport", "barSize"]);
  const seriesId = boundedString(input.seriesId, "series ID", 240);
  if (!isValidChartSeriesId(seriesId)) fail("series ID", "contains unsupported characters.");
  if (input.barSize !== undefined && !isCustomChartResolution(input.barSize)) fail("bar size", `unsupported value ${String(input.barSize)}.`);
  const view = viewport(input.viewport);
  // A caller that names a built size as the resolution (4h) asks for the bars it is built from, as a chart does.
  const barSize = input.barSize ?? (isCustomChartResolution(view.resolution) ? view.resolution : undefined);
  return {
    seriesId,
    viewport: isCustomChartResolution(view.resolution) ? { ...view, resolution: chartBarSizeSource(barSize!) } : view,
    ...(barSize !== undefined ? { barSize } : {}),
  };
}

function catalogItem(value: unknown, index: number): ChartSeriesCatalogItem {
  const item = object(value, `catalog item ${index}`);
  onlyKeys(item, `catalog item ${index}`, ["seriesId", "label", "description", "detail", "style", "transform"]);
  const seriesId = boundedString(item.seriesId, `catalog item ${index} series ID`, 240);
  if (!isValidChartSeriesId(seriesId)) fail(`catalog item ${index} series ID`, "contains unsupported characters.");
  return {
    seriesId,
    label: boundedString(item.label, `catalog item ${index} label`, 160),
    ...(optionalString(item.description, `catalog item ${index} description`, 500) !== undefined
      ? { description: item.description as string }
      : {}),
    ...(optionalString(item.detail, `catalog item ${index} detail`, 100) !== undefined
      ? { detail: item.detail as string }
      : {}),
    ...(item.style !== undefined ? { style: style(item.style, `catalog item ${index} style`) } : {}),
    ...(item.transform !== undefined ? { transform: transform(item.transform, `catalog item ${index} transform`) } : {}),
  };
}

function catalogOutput(value: unknown): ChartSeriesCatalogItem[] {
  if (!Array.isArray(value)) fail("catalog output", "expected an array.");
  if (value.length > MAX_CHART_SERIES_CATALOG_ITEMS) {
    fail("catalog output", `returned ${value.length} items; maximum is ${MAX_CHART_SERIES_CATALOG_ITEMS}.`);
  }
  return value.map(catalogItem);
}

type Parser<T> = ((value: unknown, path: string) => T) & { optional?: true };

// One table both authorizes and decodes each field. Even optional members need a
// parser, so extending the public type without its wire format fails typecheck.
function fields<T extends object>(parsers: { [K in keyof T]-?: Parser<T[K]> }): Parser<T> {
  type Key = keyof T & string;
  const required = (Object.keys(parsers) as Key[]).filter((key) => !parsers[key].optional);
  return (value, path) => {
    const input = object(value, path);
    const output = {} as T;
    // Most points are just date, observedAt and value. Visit only the fields supplied.
    for (const key of Object.keys(input) as Key[]) {
      if (!Object.hasOwn(parsers, key)) fail(path, `unsupported field "${key}".`);
      const parsed = parsers[key](input[key], `${path} ${key}`);
      if (parsed !== undefined) output[key] = parsed;
    }
    for (const key of required) {
      if (!Object.hasOwn(output, key)) fail(`${path} ${key}`, "required field missing.");
    }
    return output;
  };
}

function optional<T>(parse: Parser<T>): Parser<T | undefined> {
  const field: Parser<T | undefined> = (value, path) => value === undefined ? undefined : parse(value, path);
  field.optional = true;
  return field;
}

function nullable<T>(parse: Parser<T>): Parser<T | null> {
  return (value, path) => value === null ? null : parse(value, path);
}

function arrayOf<T>(parse: Parser<T>, itemName?: string): Parser<T[]> {
  return (value, path) => {
    if (!Array.isArray(value)) fail(path, "expected an array.");
    if (value.length > MAX_CHART_SERIES_POINTS) {
      fail(path, `returned ${value.length} ${itemName ?? "item"}s; maximum is ${MAX_CHART_SERIES_POINTS}.`);
    }
    const result = new Array<T>(value.length);
    for (let index = 0; index < result.length; index++) {
      result[index] = parse(value[index], `${itemName ?? path} ${index}`);
    }
    return result;
  };
}

function oneOf<const T extends string | number | boolean>(...allowed: T[]): Parser<T> {
  return (value, path) => allowed.find((item) => item === value) ?? fail(path, `unsupported value ${String(value)}.`);
}

const text = (max: number): Parser<string> => (value, path) => boundedString(value, path, max);
const shortString: Parser<string> = (value, path) => typeof value === "string" && value.length <= 64
  ? value : fail(path, "expected a string of at most 64 characters.");
const booleanValue = oneOf(true, false);
const finiteNumber: Parser<number> = (value, path) => typeof value === "number" && Number.isFinite(value)
  ? value : fail(path, "expected a finite number.");
function integer(min: number, max: number): Parser<number> {
  return (value, path) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value : fail(path, `expected an integer from ${min} to ${max}.`);
}

const dateValue: Parser<Date> = (value, path) => {
  if (!(value instanceof Date || typeof value === "number" || typeof value === "string")) fail(path, "expected a valid date.");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) fail(path, "expected a valid date.");
  return date;
};
const isoDate: Parser<string> = (value, path) => {
  const date = boundedString(value, path, 64);
  if (!Number.isFinite(Date.parse(date))) fail(path, "expected an ISO date.");
  return date;
};

type Provenance = NonNullable<TimeSeriesPoint["provenance"]>;
type PriceIssue = NonNullable<ResolvedSeries["valuationPriceIssues"]>[number];
// Rejected inputs are evidence, never plotted. Match JSON.stringify for NaN and infinities
// even when the provider runs locally, and still reject nonnumeric data.
const diagnosticNumber: Parser<number | null> = (value, path) => value === null || typeof value === "number"
  ? finiteOrNull(value) : fail(path, "expected a number or null.");
const pricePoint = fields<Extract<PriceIssue, { kind: "history" }>["point"]>({
  date: isoDate, open: optional(diagnosticNumber), high: optional(diagnosticNumber), low: optional(diagnosticNumber), close: diagnosticNumber,
  historySource: optional(fields({
    provider: text(80), symbol: text(64), exchange: shortString, currency: shortString, verifiedLineageStart: optional(isoDate),
  })),
  priceVenue: optional(text(80)), priceAsOf: optional(isoDate), priceDelayMinutes: optional(diagnosticNumber),
  volume: optional(diagnosticNumber), venueVolume: optional(fields({ venue: text(80), volume: diagnosticNumber })),
  volumeBasis: optional(text(160)), partial: optional(booleanValue), quoteOnly: optional(oneOf(true)), quoteDerived: optional(oneOf(true)),
  filled: optional(booleanValue), unsettled: optional(booleanValue), sessionClose: optional(booleanValue), beforeClose: optional(booleanValue),
  rescaled: optional(diagnosticNumber), contract: optional(text(64)), closeRebuilt: optional(booleanValue),
  closeCopied: optional(booleanValue), regularSessionFinal: optional(booleanValue),
});
const quoteIssue = fields<Extract<PriceIssue, { kind: "quote" }>>({
  kind: oneOf("quote"), reason: oneOf("stale", "invalid-price", "invalid-timestamp"), affectedAt: optional(isoDate),
  quote: fields({
    symbol: text(64), currency: shortString, price: diagnosticNumber, lastUpdated: diagnosticNumber,
    stale: optional(booleanValue), providerId: optional(text(80)),
  }),
});
const historyIssue = fields<Extract<PriceIssue, { kind: "history" }>>({
  kind: oneOf("history"), reason: oneOf("invalid-price"), affectedAt: optional(isoDate), point: pricePoint,
});
const valuationPriceIssues = arrayOf<PriceIssue>((value, path) =>
  object(value, path).kind === "quote" ? quoteIssue(value, path) : historyIssue(value, path));

// Legacy filing provenance is still part of the public point type.
const period = oneOf("annual", "quarterly");
const filing = { cik: text(32), startDate: isoDate, endDate: isoDate, accessionNumber: text(64), filed: isoDate };
const concept = fields({ concept: text(256), unit: text(64) });
const earningsResult = fields<NonNullable<Provenance["earningsResult"]>>({
  version: oneOf(1),
  reported: fields({
    ...filing, basis: oneOf("us-gaap"), shareBasis: oneOf("ordinary"), period: oneOf("annual"),
    currency: oneOf("EUR"), form: oneOf("20-F", "20-F/A"),
    values: fields({ basicEps: finiteNumber, eps: finiteNumber }),
    anchors: fields({
      netIncome: finiteNumber, totalRevenue: finiteNumber, operatingIncome: finiteNumber,
      basicShares: finiteNumber, dilutedShares: finiteNumber, grossProfit: optional(finiteNumber),
    }),
    concepts: fields({
      basicEps: concept, eps: concept, netIncome: concept, totalRevenue: concept, operatingIncome: concept,
      basicShares: concept, dilutedShares: concept, grossProfit: optional(concept),
    }),
  }),
});
const observation = { period, endDate: isoDate, currency: shortString, value: finiteNumber };
const providerObservation = optional(fields({ ...observation, provider: oneOf("gloom"), sourceField: text(160) }));
const companyFacts = fields({ kind: oneOf("companyfacts") });
const filingTable = fields({
  kind: oneOf("filing-table"), documentUrl: text(2048), documentSha256: text(64),
  table: oneOf("summary-quarterly-results"), unitScale: oneOf(1000000),
});
const operatingResult = fields<NonNullable<Provenance["operatingResult"]>>({
  version: oneOf(1),
  reported: optional(fields({
    ...filing, period, currency: oneOf("USD"), form: text(64),
    values: fields({ grossProfit: finiteNumber, operatingExpense: finiteNumber, operatingIncome: finiteNumber }),
    anchors: optional(fields({ totalRevenue: optional(finiteNumber), costOfRevenue: optional(finiteNumber) })),
    origin: (value, path) => object(value, path).kind === "companyfacts" ? companyFacts(value, path) : filingTable(value, path),
  })),
  provider: optional(fields({
    grossProfit: providerObservation, operatingExpense: providerObservation, operatingIncome: providerObservation,
    totalExpenses: providerObservation, ebitda: providerObservation,
  })),
  derived: optional(fields({
    ebitda: optional(fields({
      ...observation, definition: oneOf("operating-income-plus-depreciation-amortization"),
      inputs: fields({ operatingIncome: finiteNumber, depreciationAndAmortization: finiteNumber }),
    })),
  })),
});

const provenance = fields<Provenance>({
  providerId: optional(text(80)), quality: optional(oneOf("reported", "derived", "estimated")), currency: optional(shortString),
  priceHistoryIntegrity: optional(fields({ reason: oneOf("inconsistent-ohlc"), sourcePoints: arrayOf(pricePoint) })),
  valuationPriceIssues: optional(valuationPriceIssues),
  secEpsBasis: optional(fields({
    status: oneOf("split-adjusted", "unresolved"), source: oneOf("sec"), originalValue: finiteNumber,
    originalFiled: optional(isoDate), basisDate: isoDate, factor: optional(finiteNumber),
    evidence: arrayOf(fields({
      date: isoDate, ratio: finiteNumber, accessionNumber: text(64), filed: isoDate, comparativePeriodEnd: optional(isoDate),
      beforeAccessionNumber: optional(text(64)), beforeEps: optional(finiteNumber), afterEps: optional(finiteNumber),
    })),
  })),
  unavailableEarnings: optional(arrayOf(oneOf("basicEps", "eps"))),
  earningsResult: optional(earningsResult),
  operatingResult: optional(operatingResult),
  operatingResultAggregation: optional(fields({
    kind: oneOf("trailing-four-quarters"),
    sourcePeriods: arrayOf(fields({
      date: isoDate, currency: optional(shortString), operatingResult: optional(operatingResult),
      depreciationAndAmortization: optional(finiteNumber), grossProfit: optional(finiteNumber),
      operatingExpense: optional(finiteNumber), operatingIncome: optional(finiteNumber),
      totalExpenses: optional(finiteNumber), ebitda: optional(finiteNumber),
    })),
    unavailableFields: arrayOf(oneOf("grossProfit", "operatingExpense", "operatingIncome", "totalExpenses", "ebitda")),
  })),
});

const optionalAmount = optional(nullable(finiteNumber));
const point = fields<TimeSeriesPoint>({
  date: dateValue, observedAt: dateValue, availableAt: optional(dateValue), availableOn: optional(isoDate), barStart: optional(dateValue),
  releasedOn: optional(isoDate), value: nullable(finiteNumber), rawValue: optionalAmount,
  nativeAmount: optional(fields({ value: finiteNumber, currency: shortString })),
  open: optionalAmount, high: optionalAmount, low: optionalAmount, close: optionalAmount, volume: optionalAmount,
  priceVenue: optional(fields({ venue: text(80), asOf: finiteNumber })), priceDelayMinutes: optional(finiteNumber),
  quoteOnly: optional(oneOf(true)), fell: optional(booleanValue), periodLabel: optional(text(120)),
  fiscalPeriod: optional(text(120)), contract: optional(text(64)), partial: optional(booleanValue),
  legs: optional(arrayOf(fields({ contract: nullable(text(64)), price: finiteNumber }))),
  roll: optional(booleanValue), conversionFactor: optional(finiteNumber), provenance: optional(provenance),
});

const parseSeries = fields<ResolvedSeries>({
  id: text(160), label: text(160), compactLabel: optional(text(160)), legendContext: optional(text(500)),
  color: text(64), unit: shortString, rawUnit: optional(shortString), unitGroup: text(64),
  returnBasis: optional(oneOf("total", "price")), returnBasisReason: optional(text(500)), returnRollNote: optional(text(500)),
  convertedFrom: optional(shortString), statedUnit: optional(shortString), priceAssetCategory: optional(text(64)),
  priceListingTickTable: optional(oneOf("hkex-reduced", "hkex", "sgx", "sgx-fund", "cn-etf")),
  valueDecimals: optional(integer(0, 100)),
  figureDecimals: optional(integer(0, 100)),
  wholeValues: optional(oneOf(true)),
  tickGrid: optional((value, path) => {
    const grid = finiteNumber(value, path);
    return grid > 0 ? grid : fail(path, "expected a positive grid.");
  }),
  volumeUnit: optional(shortString), volumeBasis: optional(oneOf("index-members")),
  nativeFrequency: oneOf("auto", "daily", "weekly", "monthly", "quarterly", "annual", "ttm"),
  unreportedPeriod: optional(oneOf("quarterly")),
  notMeaningful: optional(fields({ reason: text(500), asOf: isoDate })),
  historyResolution: optional(nullable((value, path) => isManualChartResolution(value) ? value : fail(path, "unsupported resolution."))),
  barSize: optional((value, path) => isCustomChartResolution(value) ? value : fail(path, "unsupported bar size.")),
  historyStart: optional(dateValue), timestampMode: optional(oneOf("available-at", "period-end")),
  dataShape: oneOf("scalar", "ohlcv", "event", "band"), style, transform,
  axis: oneOf("left", "right"), panelId: text(80), interpolation: oneOf("none", "step-after"),
  timeBasis: optional(fields({
    kind: oneOf("market"), timeZone: text(80), exchange: optional(shortString), cadenceMs: optional(finiteNumber),
  })),
  listing: optional(fields({ symbol: text(64), exchange: shortString })), expression: optional(text(2048)),
  formulaLegs: optional(arrayOf(text(160))), formulaLeader: optional(text(160)),
  observationKind: optional(oneOf("market", "dataset")), latestChangePercent: optional(finiteNumber),
  latestChangeBasisPoints: optional(finiteNumber), priorClose: optional(finiteNumber),
  points: arrayOf(point, "point"),
  attribution: optional(fields({
    source: text(160), publisher: optional(text(160)), publishedAt: optional(isoDate), fredUpdatedAt: optional(text(64)),
  })),
  priceOf: optional(text(64)), valuationPriceIssues: optional(valuationPriceIssues),
  warning: optional(text(500)), savedAt: optional(finiteNumber), hidden: optional(booleanValue),
  stacked: optional(booleanValue), negativeColor: optional(text(64)), profile: optional(fields({ rows: integer(1, MAX_CHART_SERIES_POINTS) })),
});

export const chartSeriesCatalogRequestSchema: CapabilitySchema<ChartSeriesCatalogRequest> = { parse: catalogRequest };
export const chartSeriesCatalogOutputSchema: CapabilitySchema<ChartSeriesCatalogItem[]> = { parse: catalogOutput };
export const chartSeriesResolveRequestSchema: CapabilitySchema<ChartSeriesResolveRequest> = { parse: resolveRequest };
export const chartSeriesResolveOutputSchema: CapabilitySchema<ResolvedSeries> = { parse: (value) => parseSeries(value, "resolve output") };

/**
 * Set on the capabilities registered series resolve through. The composer
 * searches those series in the series registry, so capability search skips them.
 */
export const REGISTERED_SERIES_SOURCE_ID = "registered-series";

export function chartSeriesCapabilityManifests(invoker: CapabilityInvoker) {
  return invoker.capabilityManifests(CHART_SERIES_CAPABILITY_KIND);
}

function searchableChartSeriesManifests(invoker: CapabilityInvoker) {
  return chartSeriesCapabilityManifests(invoker).filter((manifest) => manifest.sourceId !== REGISTERED_SERIES_SOURCE_ID);
}

type CatalogSuggestion = ChartSeriesCatalogItem & { capabilityId: string; capabilityName: string };

/** Partial search results retain failures for the shared picker error state. */
export async function searchChartSeriesCatalogs(
  invoker: CapabilityInvoker,
  query: string,
  limit = 8,
  signal?: AbortSignal,
): Promise<{ items: CatalogSuggestion[]; errors: string[] }> {
  const manifests = searchableChartSeriesManifests(invoker);
  const results = await Promise.allSettled(manifests.map(async (manifest) => {
    const items = await invoker.invokeCapability<ChartSeriesCatalogItem[]>(
      manifest.id,
      query.trim() ? "search" : "catalog",
      { query, limit },
      { signal },
    );
    return items.map((item) => ({
      ...item,
      capabilityId: manifest.id,
      capabilityName: manifest.name,
    }));
  }));
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const errors: string[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      errors.push(`${manifests[index]!.name} search unavailable.`);
      chartSeriesLog.warn("Chart series provider catalog failed", {
        capabilityId: manifests[index]?.id,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
  return { items: results.flatMap((result) => result.status === "fulfilled" ? result.value : []).slice(0, limit), errors };
}

/** The public list-only API keeps its existing partial-results contract. */
export async function searchChartSeriesCapabilities(
  invoker: CapabilityInvoker,
  query: string,
  limit = 8,
  signal?: AbortSignal,
): Promise<CatalogSuggestion[]> {
  return (await searchChartSeriesCatalogs(invoker, query, limit, signal)).items;
}

export function chartSeriesSourceKey(
  source: CapabilitySeriesSource,
  viewport?: ChartViewportSpec,
  barSize?: ChartBarSize,
): string {
  return JSON.stringify([
    "chart-series",
    source.capabilityId,
    source.seriesId,
    viewport ? {
      range: viewport.range,
      resolution: viewport.resolution,
      dateWindow: viewport.dateWindow ?? null,
      maxPoints: viewport.maxPoints ?? null,
      ...(viewport.extendedHours ? { extendedHours: true } : {}),
      ...(barSize ? { barSize } : {}),
    } : null,
  ]);
}

export function createChartSeriesResolver(invoker: CapabilityInvoker) {
  return async (
    source: CapabilitySeriesSource,
    viewport: ChartViewportSpec,
    _spec: ChartSeriesSpec,
    barSize?: ChartBarSize,
  ): Promise<ResolvedSeries> => invoker.invokeCapability<ResolvedSeries>(
    source.capabilityId,
    "resolve",
    { seriesId: source.seriesId, viewport, ...(barSize ? { barSize } : {}) } satisfies ChartSeriesResolveRequest,
  ).catch((error: unknown) => {
    // No source registered under the id: it is not covered. A source turned off still says to turn it on.
    if (error instanceof Error && error.message === `Capability "${source.capabilityId}" is not available.`) {
      throw new Error(uncoveredCapabilityMessage(source.capabilityId, source.seriesId));
    }
    throw error;
  });
}
