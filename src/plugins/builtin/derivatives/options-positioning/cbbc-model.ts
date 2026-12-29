import type {
  HkCbbcSummary,
  HkCbbcZoneBucket,
} from "../../../../api-client/hk-cbbc";
import { scalarPoint, staticSeries, type DataTableColumn } from "../../../../components";
import { keepUnfittedTableColumns } from "../../../../components/ui/table-layout";
import { barSessionDay } from "../../../../market-data/market/period-return";
import { quoteTradingDay } from "../../../../market-data/quotes/day-range";
import type { PricePoint, Quote } from "../../../../types/financials";
import type { ResolvedSeries } from "../../../../time-series/types";
import { formatDay } from "../../../../utils/day-format";
import { MISSING_VALUE, formatNumber } from "../../../../utils/format";

export type CbbcViewTab = "zones" | "contracts" | "overview";

export const CBBC_TABS: readonly { value: CbbcViewTab; label: string }[] = [
  { value: "zones", label: "Knock-Out Map" },
  { value: "contracts", label: "Top Contracts" },
  { value: "overview", label: "HK Market" },
];

export const CBBC_QUICK_UNDERLYINGS: readonly { value: string; label: string }[] = [
  { value: "HSI", label: "HSI" },
  { value: "HSTEC", label: "HSTECH" },
  { value: "00700", label: "0700 Tencent" },
  { value: "09988", label: "9988 Alibaba" },
  { value: "01810", label: "1810 Xiaomi" },
  { value: "03690", label: "3690 Meituan" },
  { value: "01211", label: "1211 BYD" },
  { value: "00388", label: "0388 HKEX" },
  { value: "00005", label: "0005 HSBC" },
  { value: "00981", label: "0981 SMIC" },
];

const CBBC_INDEX_SYMBOLS: Record<string, string> = { HSI: "^HSI", HSTEC: "HSTECH.HK", HSCEI: "^HSCE" };

/** The listing a CBBC underlying code prices on: its index (`HSI` is ^HSI) or its HKEX share (`00700` is 0700). */
export function cbbcUnderlyingInstrument(code: string): { symbol: string; exchange?: string } | null {
  const index = CBBC_INDEX_SYMBOLS[code.trim().toUpperCase()];
  if (index) return { symbol: index };
  const share = /^0*(\d{1,5})$/.exec(code.trim());
  return share && Number(share[1]) > 0 ? { symbol: share[1]!.padStart(4, "0"), exchange: "HKEX" } : null;
}

/** The spot a CBBC map measures its call zones from, and what it is (`cbbcReferenceSpot`). */
export interface CbbcSpot {
  level: number | null;
  basis: "close" | "estimate";
  /** The inventory's day, `YYYY-MM-DD`. */
  date: string;
}

/**
 * The underlying's official close on the day the street inventory is of, or,
 * without that close, the level the service reads between the nearest live
 * bull and bear call levels, which is an estimate and says so. The close is
 * that day's finished daily bar, else the quote's close dated that day: its
 * regular close, its previous close, or its price once that session is shut.
 */
export function cbbcReferenceSpot(
  summary: Pick<HkCbbcSummary, "atDate" | "spotLevel">,
  sources: { dailyBars?: readonly PricePoint[] | null; quote?: Quote | null },
): CbbcSpot {
  const date = summary.atDate.slice(0, 10);
  const close = dailyCloseOn(sources.dailyBars, date) ?? quoteCloseOn(sources.quote, date);
  return close != null ? { level: close, basis: "close", date } : { level: summary.spotLevel, basis: "estimate", date };
}

const positive = (value: number | null | undefined): value is number => value != null && Number.isFinite(value) && value > 0;

function dailyCloseOn(points: readonly PricePoint[] | null | undefined, date: string): number | null {
  const bar = points?.find((point) => !point.partial && positive(point.close)
    // A bar that crossed a JSON boundary (a shot, the web build) carries its date as text.
    && barSessionDay((point.date instanceof Date ? point.date : new Date(point.date)).getTime(), "HKEX") === date);
  return bar?.close ?? null;
}

function quoteCloseOn(quote: Quote | null | undefined, date: string): number | null {
  if (!quote) return null;
  if (positive(quote.regularClose) && quote.regularCloseSessionDate === date) return quote.regularClose;
  if (positive(quote.previousClose) && quote.previousCloseDate === date) return quote.previousClose;
  return quote.marketState !== "REGULAR" && positive(quote.price) && quoteTradingDay(quote) === date ? quote.price : null;
}

/** The spot figure's words: `4 Dec 2026 close`, or the estimate named as one. */
export function cbbcSpotDetail(spot: CbbcSpot): string {
  return spot.basis === "close" ? `${formatDay(spot.date)} close` : "est. from call levels";
}

/** Each zone's distance from its midpoint to `spot`, in percent to two places, as the service measures it. */
export function cbbcZonesFromSpot<T extends Pick<HkCbbcZoneBucket, "zoneLow" | "zoneHigh" | "distancePct">>(
  zones: readonly T[],
  spot: CbbcSpot,
): T[] {
  const level = spot.level;
  if (spot.basis !== "close" || level == null || level <= 0) return [...zones];
  return zones.map((zone) => ({ ...zone, distancePct: Number(((((zone.zoneLow + zone.zoneHigh) / 2 - level) / level) * 100).toFixed(2)) }));
}

export function fmtCbbcLevel(val: number | null | undefined, isIndex = true): string {
  if (val == null || !Number.isFinite(val)) return MISSING_VALUE;
  if (isIndex) return Math.round(val).toLocaleString("en-US");
  return val >= 100 ? formatNumber(val, 1) : formatNumber(val, 2);
}

export function fmtCbbcEquiv(
  val: number | null | undefined,
  isIndex: boolean,
): string {
  if (val == null || !Number.isFinite(val)) return MISSING_VALUE;
  const abs = Math.abs(val);
  if (isIndex) return `${Math.round(abs).toLocaleString("en-US")} fut`;
  if (abs >= 1e6) return `${formatNumber(abs / 1e6, 2)}M sh`;
  if (abs >= 1e3) return `${formatNumber(abs / 1e3, 1)}K sh`;
  return `${Math.round(abs).toLocaleString("en-US")} sh`;
}

export function fmtHkd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  if (value >= 1e9) return `HK$${formatNumber(value / 1e9, 2)}B`;
  if (value >= 1e6) return `HK$${formatNumber(value / 1e6, 1)}M`;
  if (value >= 1e3) return `HK$${formatNumber(value / 1e3, 0)}K`;
  return `HK$${Math.round(value)}`;
}

export function fmtDistPct(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return MISSING_VALUE;
  return `${val > 0 ? "+" : ""}${formatNumber(val, 1)}%`;
}

/**
 * Where `level` sits on the chart's call-level axis, as a share of its width: one slot per
 * zone, low to high, each slot spanning its zone's levels, and a level between two zones at
 * the edge their slots share. Null when the level is off the axis (below the first slot's
 * middle or above the last's), so the marker is never drawn where the level is not.
 */
function cbbcLevelRatio(
  zones: readonly Pick<HkCbbcZoneBucket, "zoneLow" | "zoneHigh">[],
  level: number | null | undefined,
): number | null {
  if (level == null || !Number.isFinite(level) || level <= 0 || zones.length < 2) return null;
  const last = zones.length - 1;
  for (let index = 0; index <= last; index++) {
    const zone = zones[index]!;
    if (level < zone.zoneLow) return index === 0 ? null : (index - 0.5) / last;
    if (level > zone.zoneHigh) continue;
    const span = zone.zoneHigh - zone.zoneLow;
    const at = index - 0.5 + (span > 0 ? (level - zone.zoneLow) / span : 0.5);
    return at < 0 || at > last ? null : at / last;
  }
  return null;
}

/**
 * Builds mirrored Bull (the up colour) vs Bear (the down colour) call-level street inventory
 * bars along a synthetic call-level axis for CompositeChart, with the spot marked where
 * `spotLevel` falls among the zones (cbbcLevelRatio).
 */
export function buildCbbcChartModel(
  summary: HkCbbcSummary,
  bullZones: readonly HkCbbcZoneBucket[],
  bearZones: readonly HkCbbcZoneBucket[],
  colors: { bull: string; bear: string },
  spotLevel: number | null | undefined,
): {
  series: ResolvedSeries[];
  orderedZones: HkCbbcZoneBucket[];
  spotRatio: number | null;
} {
  // Ordered low-to-high call level: deep bulls -> near bulls -> [SPOT] -> near bears -> high bears
  const bullsAsc = [...bullZones].slice(0, 10).reverse();
  const bearsAsc = [...bearZones].slice(0, 10);
  const orderedZones = [...bullsAsc, ...bearsAsc];
  if (orderedZones.length < 2) {
    return { series: [], orderedZones, spotRatio: null };
  }

  const baseMs = Date.UTC(2026, 0, 1);
  const slotDate = (idx: number) => new Date(baseMs + idx * 86_400_000);

  const metricOf = (z: HkCbbcZoneBucket) => z.equivFutures ?? z.equivUnits;
  const combinedPoints = orderedZones.map((z, idx) =>
    scalarPoint(slotDate(idx), z.direction === "bull" ? metricOf(z) : -metricOf(z)),
  );

  const spotRatio = cbbcLevelRatio(orderedZones, spotLevel);

  return {
    orderedZones,
    spotRatio,
    series: [
      staticSeries(combinedPoints, {
        id: "cbbc-street",
        label: summary.isIndex
          ? "Street futures: bulls up, bears down"
          : "Street shares: bulls up, bears down",
        color: colors.bull,
        negativeColor: colors.bear,
        style: "columns",
      }),
    ],
  };
}

export function cbbcZoneColumns(width: number): DataTableColumn[] {
  const cols: DataTableColumn[] = [
    { id: "zone", label: "Call Zone", width: 15, align: "left" },
    { id: "side", label: "Side", width: 6, align: "left" },
    { id: "dist", label: "Vs Spot", width: 9, align: "right" },
    { id: "equiv", label: "Street Equiv", width: 13, align: "right" },
    { id: "contracts", label: "Cts", width: 5, align: "right" },
  ];
  if (width >= 82) {
    cols.push({ id: "turnover", label: "Turnover", width: 11, align: "right" });
    cols.push({ id: "issuer", label: "Top Issuer", width: 14, align: "left" });
  }
  // The two heaviest zones stand out in bold and head the pane; an export names them in a column of their own.
  return keepUnfittedTableColumns(cols, [...cols, { id: "flag", label: "Kill Zone", width: 12, align: "left" }]);
}

export function cbbcContractColumns(width: number): DataTableColumn[] {
  const cols: DataTableColumn[] = [
    { id: "code", label: "Code", width: 7, align: "left" },
    { id: "side", label: "Side", width: 6, align: "left" },
    { id: "call", label: "Call", width: 9, align: "right" },
    { id: "strike", label: "Strike", width: 9, align: "right" },
    { id: "outPct", label: "Out %", width: 7, align: "right" },
    { id: "equiv", label: "Street Equiv", width: 13, align: "right" },
  ];
  if (width >= 84) {
    cols.push({ id: "issuer", label: "Issuer", width: 14, align: "left" });
    cols.push({ id: "maturity", label: "Maturity", width: 11, align: "left" });
  }
  return cols;
}

export function cbbcOverviewColumns(width: number): DataTableColumn[] {
  const cols: DataTableColumn[] = [
    { id: "symbol", label: "Underlying", width: 10, align: "left" },
    { id: "name", label: "Name", width: width >= 96 ? 22 : 14, align: "left" },
    // The service's read between the nearest live call levels, not a price: each row's own close is not loaded.
    { id: "spot", label: "Est. Spot", width: 9, align: "right" },
    { id: "bullPct", label: "Bull %", width: 8, align: "right" },
    { id: "heavyBull", label: "Heavy Bull", width: 12, align: "right" },
    { id: "heavyBear", label: "Heavy Bear", width: 12, align: "right" },
  ];
  if (width >= 96) {
    cols.push({ id: "turnover", label: "Turnover", width: 11, align: "right" });
  }
  return cols;
}
