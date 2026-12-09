import type {
  ResolvedSeries,
  ResolvedSeriesMarketTimeBasis,
  SeriesPeriod,
  SeriesStyle,
  SeriesTransform,
  TimeSeriesPoint,
} from "../../../time-series/types";
import type { PricePoint } from "../../../types/financials";
import { pricePointValues, priceHistoryIntegrityNotice } from "../../../utils/price-history-integrity";

export interface PricePointsToResolvedSeriesOptions {
  id: string;
  label: string;
  color: string;
  unit: string;
  unitGroup?: string;
  nativeFrequency?: SeriesPeriod;
  style?: SeriesStyle;
  transform?: SeriesTransform;
  axis?: ResolvedSeries["axis"];
  panelId?: string;
  providerId?: string;
  warning?: string;
  timeBasis?: ResolvedSeriesMarketTimeBasis;
  /** The instrument's category and its listing's tick table, for the decimals its prices print to (`ResolvedSeries`). */
  priceAssetCategory?: string;
  priceListingTickTable?: ResolvedSeries["priceListingTickTable"];
}

/** Reuses historical points on quote ticks without keeping chart data for previously viewed listings. */
export function createPriceSeriesResolver(): typeof pricePointsToResolvedSeries {
  const resolvedPoints = new WeakMap<PricePoint, { providerId: string | undefined; resolved: TimeSeriesPoint | null }>();
  return (points, options) => resolvePriceSeries(points, options, (point) => {
    const cached = resolvedPoints.get(point);
    if (cached && cached.providerId === options.providerId) return cached.resolved;
    const resolved = normalizePricePoint(point, options.providerId);
    resolvedPoints.set(point, { providerId: options.providerId, resolved });
    return resolved;
  });
}

function normalizePricePoint(point: PricePoint, providerId?: string): TimeSeriesPoint | null {
  const date = point.date instanceof Date ? new Date(point.date) : new Date(point.date as unknown as string | number);
  if (!Number.isFinite(date.getTime())) return null;
  const { integrity, ...values } = pricePointValues(point);
  return {
    date,
    observedAt: date,
    value: values.close,
    ...values,
    provenance: providerId || integrity ? { providerId, quality: "reported", ...(integrity ? { priceHistoryIntegrity: integrity } : {}) } : undefined,
  };
}

type NormalizePoint = (point: PricePoint) => TimeSeriesPoint | null;

/** The points one per instant in time order, the later of two at one instant kept. */
function uniqueTimeOrderedPoints(points: readonly PricePoint[], normalize: NormalizePoint): TimeSeriesPoint[] {
  // A history comes in time order: kept as it is, it needs no keyed sort.
  const ordered: TimeSeriesPoint[] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const normalized = normalize(point);
    if (!normalized) continue;
    const time = normalized.date.getTime();
    if (time <= previous) return keyedTimeOrderedPoints(points, normalize);
    previous = time;
    ordered.push(normalized);
  }
  return ordered;
}

function keyedTimeOrderedPoints(points: readonly PricePoint[], normalize: NormalizePoint): TimeSeriesPoint[] {
  const byTimestamp = new Map<number, TimeSeriesPoint>();
  for (const point of points) {
    const normalized = normalize(point);
    if (!normalized) continue;
    byTimestamp.set(normalized.date.getTime(), normalized);
  }
  return [...byTimestamp.values()].sort((left, right) => left.date.getTime() - right.date.getTime());
}

/** Converts the app's canonical price history into the generic chart-series boundary. */
export function pricePointsToResolvedSeries(
  points: readonly PricePoint[],
  options: PricePointsToResolvedSeriesOptions,
): ResolvedSeries {
  return resolvePriceSeries(points, options, (point) => normalizePricePoint(point, options.providerId));
}

function resolvePriceSeries(
  points: readonly PricePoint[],
  options: PricePointsToResolvedSeriesOptions,
  normalize: NormalizePoint,
): ResolvedSeries {
  const resolved = uniqueTimeOrderedPoints(points, normalize);
  let rejected = 0;
  for (const point of resolved) if (point.provenance?.priceHistoryIntegrity) rejected += 1;

  return {
    id: options.id,
    label: options.label,
    color: options.color,
    unit: options.unit,
    unitGroup: options.unitGroup ?? "currency",
    nativeFrequency: options.nativeFrequency ?? "daily",
    dataShape: "ohlcv",
    style: options.style ?? "area",
    transform: options.transform ?? "raw",
    axis: options.axis ?? "left",
    panelId: options.panelId ?? "main",
    interpolation: "none",
    timeBasis: options.timeBasis,
    ...(options.priceAssetCategory ? { priceAssetCategory: options.priceAssetCategory } : {}),
    ...(options.priceListingTickTable ? { priceListingTickTable: options.priceListingTickTable } : {}),
    points: resolved,
    warning: [options.warning, priceHistoryIntegrityNotice(rejected)].filter(Boolean).join(" ") || undefined,
  };
}
