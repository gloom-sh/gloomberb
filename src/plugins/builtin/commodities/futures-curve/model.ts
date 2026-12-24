import type { FuturesCurveAsOfPayload, FuturesCurvePayload, FuturesContract } from "../../../../api-client/futures-curve";
import type { CurvePalette, CurveSeries } from "../../../../components/chart/curve/model";
import { spanDigits } from "../../../../components/chart-table";
import { compositeAxisTicks } from "../../../../components/chart/composite/format";
import type { CompositeAxisDomain } from "../../../../components/chart/composite/types";
import { CME_CRYPTO_FUTURES, FUTURES_CONTRACTS, futuresBoardContractForTicker, futuresContractByCode, futuresRootVenue, tickDecimals, treasuryFuturesTick } from "../../../../market-data/futures-board";
import { futuresContractCode } from "../../../../market-data/futures-contract";
import { contractMonthLabel } from "../../../../utils/contract-month";
import { MISSING_VALUE, formatPercentileRank } from "../../../../utils/format";
import { formatDay, formatDayTime } from "../../../../components/ui/day-cell";
import { formatThirtySeconds } from "../../../../market-data/market/format";
import { cryptoPairCoin, isFuturesSymbol } from "../../shared/crypto-pair";
import { formatReaderAt, formatReaderClock, formatReaderClockLabel, formatReaderTime, formatUtcDayTime, newestReportTime, oldestReportTime, parseInstant, parseReportTime, readerDate } from "../../../../utils/utc-time";
import type { HeadlessPaneFreshness } from "../../../../types/plugin";
import { zonedDateKey, zonedDateTimeParts, zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";
import { isPublishedFuturesClosure } from "../../../../market-data/published-futures-sessions";
import { dateOptionError, dateOptionFormatsOr, readCalendarDate } from "../../../../utils/calendar-date";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";

const CURVE_ONLY_ROOTS = [
  ...CME_CRYPTO_FUTURES,
  { code: "NES", name: "E-nano S&P 500", tick: 0.5 },
  { code: "NNQ", name: "E-nano Nasdaq-100", tick: 0.5 },
  { code: "MBT", name: "Micro Bitcoin", tick: 5 },
];
const rootLabel = (code: string, name: string) => name === code ? code : `${code} ${name}`;

export const CURVE_ROOTS = [
  ...FUTURES_CONTRACTS.map((row) => ({ value: row.code, label: rootLabel(row.code, row.name) })),
  { value: "VX", label: "VX VIX Futures" },
  ...CURVE_ONLY_ROOTS.map((row) => ({ value: row.code, label: rootLabel(row.code, row.name) })),
];

/** A root typed as an argument, a stored pane setting or a request: every listed root, crypto included. */
export function normalizeCurveRoot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toUpperCase().replace(/=F$/, "");
  const root = raw === "VIX" ? "VX" : raw;
  return CURVE_ROOTS.some((row) => row.value === root) ? root : null;
}

/** What a commodity is called rather than coded: the WTI and Brent crude curves by the words they are asked for in. */
const CURVE_ROOT_WORDS: Readonly<Record<string, string>> = {
  "CRUDE": "CL", "CRUDE OIL": "CL", "OIL": "CL", "WTI": "CL", "BRENT": "BZ", "BRENT CRUDE": "BZ", "BRENT CRUDE OIL": "BZ",
};

/** The words a root is asked for in, as `curveRootNamed` and `curveStandIn` read them. */
function curveRootWords(value: string): string {
  return value.trim().toUpperCase().replace(/=F$/, "").replace(/\s+/g, " ").replace(/( (FUTURES?|CURVE))+$/, "");
}

const ICE_BRENT = {
  root: "BZ",
  note: "ICE Brent (B) is not carried; showing CME's Brent Crude Oil Last Day Financial (BZ), cash-settled to the ICE Brent futures settlement.",
};

/** Contracts no source here carries, each with the carried root that stands in for it: ICE's Brent is CME's BZ. */
const CURVE_STAND_INS: Readonly<Record<string, { root: string; note: string }>> = {
  "B": ICE_BRENT, "ICE BRENT": ICE_BRENT, "ICE BRENT CRUDE": ICE_BRENT, "ICE BRENT CRUDE OIL": ICE_BRENT,
};

/** Maps uncarried roots (e.g. `B` / `ICE Brent`) to a carried stand-in (`BZ`) with an explanatory note. */
export function curveStandIn(value: unknown): { root: string; note: string } | null {
  return typeof value === "string" ? CURVE_STAND_INS[curveRootWords(value)] ?? null : null;
}

/** Resolves a typed commodity word ("gold", "crude oil") to a curve root (explicit CTM arguments only, not cursor ticker). */
export function curveRootNamed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const words = curveRootWords(value);
  if (!words) return null;
  return CURVE_ROOT_WORDS[words]
    ?? CURVE_ROOTS.find((row) => row.label.toUpperCase() === `${row.value} ${words}`)?.value
    ?? null;
}

export function curveTitle(root: string): string {
  return `Curve · ${root}`;
}

export function paneCurveRoot(pane: { settings?: Record<string, unknown>; params?: Record<string, string> } | null | undefined): unknown {
  return pane?.settings?.root ?? pane?.params?.root ?? "ES";
}

export function unsupportedCurveRootMessage(value: unknown): string {
  const typed = String(value).trim().toUpperCase().replace(/=F$/, "");
  const examples = ["ES", "CL", "GC", "ZN"].filter((root) => CURVE_ROOTS.some((row) => row.value === root));
  return `No futures curve for ${typed || "that root"}: try a listed root such as ${examples.join(", ")}.`;
}

/** Legacy board roots that still open their curve from a bare cursor ticker; newer colliding roots require `=F`. */
const CURSOR_BARE_ROOTS: ReadonlySet<string> = new Set(["ES", "CL", "BZ", "NG", "RB", "HO", "GC", "SI", "HG", "PL", "PA", "ZC", "ZS", "KC", "SB", "CC"]);

/** Resolves a cursor ticker to a curve root (bare crypto tickers like `BTC` stay equities unless `=F` or `BTC-USD`). */
export function curveRootForTicker(ticker: unknown): string | null {
  if (typeof ticker !== "string") return null;
  const coin = cryptoPairCoin(ticker);
  if (coin) return CME_CRYPTO_FUTURES.some((row) => row.code === coin) ? coin : null;
  const root = normalizeCurveRoot(ticker);
  if (!root) return null;
  if (CURVE_ONLY_ROOTS.some((row) => row.code === root)) return isFuturesSymbol(ticker) ? root : null;
  const isBoardRoot = futuresContractByCode(root) != null;
  return isBoardRoot && !CURSOR_BARE_ROOTS.has(root) ? futuresBoardContractForTicker(ticker)?.code ?? null : root;
}

/** True for Treasury futures quoted in 32nds of par. */
export function curveReadsThirtySeconds(root: string): boolean {
  return treasuryFuturesTick(root) != null;
}

function curvePriceDecimals(root: string): number {
  const rateTick = treasuryFuturesTick(root);
  if (rateTick != null) return tickDecimals(rateTick);
  if (root === "VX") return 4;
  const tick = futuresContractByCode(root)?.tick ?? CURVE_ONLY_ROOTS.find((row) => row.code === root)?.tick;
  return tick == null ? 5 : Math.max(2, tickDecimals(tick));
}

export function curvePrice(value: number | null, root: string): string {
  if (value == null) return MISSING_VALUE;
  // A Treasury future reads in 32nds, as `quote` and FUT write it: 106-20\u00bd, never 106.640625.
  if (curveReadsThirtySeconds(root)) return formatThirtySeconds(Math.abs(value) < 1e-9 ? 0 : value);
  const text = value.toFixed(curvePriceDecimals(root));
  // A spread that rounds to zero is unsigned: 0.00, never -0.00.
  return /[1-9]/.test(text) ? text : text.replace("-", "");
}

/** A move in price, signed; one that rounds to zero stays unsigned. */
export function curveChangeText(value: number | null, root: string): string {
  const text = curvePrice(value, root);
  return value != null && value > 0 && /[1-9]/.test(text) ? `+${text}` : text;
}

/** A price as a number at the root's display precision, for reports: 59.299805 reads 59.3, never float noise. */
export function curveRoundedPrice(value: number | null | undefined, root: string): number | null {
  return value == null || !Number.isFinite(value) ? null : Number(value.toFixed(curvePriceDecimals(root)));
}

/** The unit the catalogue gives a root whose contract terms the server does not send: "EUR / MWh" for Dutch TTF gas. */
export function catalogueCurveUnit(root: string): string | null {
  return futuresContractByCode(root)?.unit ?? null;
}

/**
 * What a price counts: the exchange's unit ("USD / troy oz") where the root's
 * terms are known, the catalogue's where they are not, else the quote unit.
 */
export function curveUnitLabel(data: Pick<FuturesCurvePayload, "root" | "spec" | "quoteUnit" | "currency">): string | null {
  return data.spec?.unit ?? catalogueCurveUnit(data.root) ?? data.quoteUnit ?? data.currency ?? null;
}

/** A contract as traders write it: GCZ26.CMX is GCZ26; a VX symbol stays as Cboe lists it. */
export function curveContractCode(symbol: string): string {
  return futuresContractCode({ contract: null, contractSymbol: symbol });
}

/** Front-spread label (`GCF27-GCZ26`), falling back to `M2-M1`. */
export function curveSpreadLabel(slope: Pick<FuturesCurvePayload["slope"], "frontSymbol" | "nextSymbol">): string {
  return slope.frontSymbol && slope.nextSymbol ? `${curveContractCode(slope.nextSymbol)}-${curveContractCode(slope.frontSymbol)}` : "M2-M1";
}

const THIN_SPREAD_LOTS = 20;

/** Formats spread basis (`settle 22 Oct` or `last 15:59 ET` / `last 23 Oct 04:59 SGT`), or null when unspecified. */
export function curveSpreadBasis(slope: Pick<FuturesCurvePayload["slope"], "basis" | "asOf">, newest: string | null): string | null {
  if (!slope.basis || !slope.asOf) return null;
  if (slope.basis === "settle" || !slope.asOf.includes("T")) return `${slope.basis} ${formatDay(slope.asOf.slice(0, 10), "no-year")}`;
  const at = parseInstant(slope.asOf);
  if (!Number.isFinite(at)) return null;
  const newestAt = newest?.includes("T") ? parseInstant(newest) : Number.NaN;
  const sameDay = Number.isFinite(newestAt) && readerDate(newestAt) === readerDate(at);
  return `last ${sameDay ? formatReaderClockLabel(at) : `${formatDay(readerDate(at), "no-year")} ${formatReaderClockLabel(at)}`}`;
}

/** Dates the slope when `slope.basis` is unspecified and `slope.asOf` differs from `newest`, on the reader's clock with its zone. */
export function curveSlopeDate(slope: Pick<FuturesCurvePayload["slope"], "basis" | "asOf">, newest: string | null): string | null {
  if (curveSpreadBasis(slope, newest) || !slope.asOf) return null;
  const at = slope.asOf.includes("T") ? parseInstant(slope.asOf) : Number.NaN;
  const newestAt = newest?.includes("T") ? parseInstant(newest) : Number.NaN;
  if (Number.isFinite(at) && Number.isFinite(newestAt)) {
    if (Math.floor(at / 60_000) === Math.floor(newestAt / 60_000)) return null;
  } else if (curveTimestamp(slope.asOf) === curveTimestamp(newest)) {
    return null;
  }
  if (!slope.asOf.includes("T")) return formatDay(slope.asOf.slice(0, 10));
  return Number.isFinite(at) ? `${formatDay(readerDate(at))} ${formatReaderClockLabel(at)}` : curveTimestamp(slope.asOf);
}

function thinSpreadReason(data: Pick<FuturesCurvePayload, "slope" | "contracts">): string | null {
  if (data.slope.state !== "thin") return null;
  const leg = data.contracts.find((row) => row.symbol === data.slope.thinSymbol);
  if (!leg) return null;
  const code = curveContractCode(leg.symbol);
  if (leg.volume != null && leg.volume < THIN_SPREAD_LOTS) return `${code} traded ${leg.volume} lot${leg.volume === 1 ? "" : "s"}`;
  return leg.asOf ? `${code} last traded ${leg.asOf.slice(0, 10)}` : `${code} has not traded`;
}

/** Explains skipped low-OI months between `frontSymbol` and `nextSymbol`, or null if none skipped. */
export function skippedSpreadNotice(data: Pick<FuturesCurvePayload, "slope" | "contracts">): string | null {
  const skipped = data.slope.skippedSymbols ?? [];
  if (!skipped.length || !data.slope.frontSymbol || !data.slope.nextSymbol) return null;
  const held = (symbol: string) => {
    const interest = data.contracts.find((row) => row.symbol === symbol)?.openInterest;
    return interest == null ? "" : interest.toLocaleString("en-US");
  };
  const next = held(data.slope.nextSymbol);
  const months = skipped.map((symbol) => `${curveContractCode(symbol)}${held(symbol) ? ` (${held(symbol)})` : ""}`).join(", ");
  return `Front spread pairs ${curveContractCode(data.slope.frontSymbol)} with ${curveContractCode(data.slope.nextSymbol)}`
    + `${next ? ` (${next} open interest)` : ""}, skipping ${months}`;
}

export function thinSpreadNotice(data: Pick<FuturesCurvePayload, "slope" | "contracts">): string | null {
  const reason = thinSpreadReason(data);
  return reason ? `${curveSpreadLabel(data.slope)} is thin (${reason}): no contango or backwardation call` : null;
}

/** Axis tick grid for Treasury 32nds (floored at 1/128), or undefined for decimal roots. */
export function curveAxisGrid(root: string): number | undefined {
  const tick = treasuryFuturesTick(root);
  return tick == null ? undefined : Math.max(tick, 1 / 128);
}

/** Formats axis labels using 32nds for Treasuries or uniform range-scaled decimals. */
export function curveAxisPrice(value: number, domain: CompositeAxisDomain, root: string): string {
  if (curveReadsThirtySeconds(root)) return formatThirtySeconds(value);
  const cap = curvePriceDecimals(root);
  const tolerance = Math.abs(domain.max - domain.min) / 100;
  const needed = (tick: number) => {
    let decimals = 0;
    while (decimals < cap && Math.abs(Number(tick.toFixed(decimals)) - tick) > tolerance) decimals += 1;
    return decimals;
  };
  const ticks = compositeAxisTicks(domain, String).map((tick) => needed(tick.value));
  return value.toFixed(Math.min(cap, Math.max(spanDigits(domain), ...ticks)));
}

const MONTH_CODES = "FGHJKMNQUVXZ";

/** Extracts the contract delivery month ("Nov 2026" for CLX26) rather than its earlier expiry date. */
function curveContractMonth(symbol: string, expiration: string): string {
  const coded = /^[A-Z0-9]+?([FGHJKMNQUVXZ])(\d{2})\.[A-Z]+$/.exec(symbol);
  if (coded) return contractMonthLabel(Number(coded[2]), MONTH_CODES.indexOf(coded[1]!));
  return contractMonthLabel(Number(expiration.slice(0, 4)), Number(expiration.slice(5, 7)) - 1);
}

export function curveTimestamp(value: string | null): string {
  return value?.replace("T", " ").slice(0, 16) ?? MISSING_VALUE;
}

/** A stamp as the table writes it: `24 Nov 2026 21:00` for an instant, `24 Nov 2026` for a session. */
export function curveStampText(value: string | null): string {
  if (!value) return MISSING_VALUE;
  return value.includes("T") ? formatDayTime(value) : formatDay(value);
}

/** The rank against the contract's own history; one observation ranks nothing. */
export function curveRank(value: number | null, samples: number): string | undefined {
  if (value == null || samples < 2) return undefined;
  return formatPercentileRank(value);
}

export const CURVE_HORIZONS = [
  { value: "12", label: "12 months" }, { value: "24", label: "24 months" }, { value: "36", label: "36 months" }, { value: "all", label: "Every listed contract" },
] as const;
export const DEFAULT_CURVE_HORIZON = "36";

/** The payload's asOf is its oldest quote. The freshest quote is what "latest" means to a reader. */
export function newestQuote(contracts: readonly { asOf: string | null }[]): string | null {
  return contracts.reduce<string | null>((newest, row) => row.asOf && (!newest || row.asOf > newest) ? row.asOf : newest, null);
}

/** Filters charted contracts to `horizon` months so illiquid far-dated contracts do not compress the front curve. */
function charted<T extends { expiration: string }>(rows: readonly T[], horizon: string, now: number): T[] {
  const months = Number(horizon);
  if (!Number.isFinite(months) || months <= 0) return [...rows];
  const end = new Date(now);
  end.setUTCMonth(end.getUTCMonth() + months);
  return rows.filter((row) => Date.parse(row.expiration) <= end.getTime());
}

export function futuresCurvePrices(data: Pick<FuturesCurvePayload, "contracts" | "settlementDate">) {
  const date = data.settlementDate;
  const settled = !!date && data.contracts.some((row) => row.settlement != null);
  return {
    basis: settled ? "settle" as const : "last" as const,
    asOf: settled ? date : null,
    points: data.contracts.map((row) => ({ symbol: row.symbol, expiration: row.expiration,
      price: settled ? row.settlement ?? null : row.price, asOf: settled ? row.settlement != null ? date : null : row.asOf })),
  };
}

function lookbackCurvePrices(ghost: FuturesCurvePayload["ghosts"][number]) {
  const asOf = newestQuote(ghost.points.filter((row) => row.price != null));
  return { asOf, points: ghost.points.map((row) => row.asOf === asOf ? row : { ...row, price: null, asOf: null }) };
}

export function futuresCurveSeries(data: FuturesCurvePayload, palette?: CurvePalette, horizon = DEFAULT_CURVE_HORIZON, now = Date.now()): CurveSeries[] {
  const curve = futuresCurvePrices(data);
  const points = charted(curve.points, horizon, now);
  const point = (row: { symbol: string; expiration: string; price: number | null; asOf: string | null }) => ({
    id: row.symbol, label: curveContractMonth(row.symbol, row.expiration), x: Date.parse(row.expiration), value: row.price, asOf: row.asOf,
  });
  return [{
    id: "current", label: curve.asOf ? `Settle ${formatDay(curve.asOf, "no-year")}` : "Last trades", asOf: curve.asOf, color: palette?.current,
    style: curve.basis === "settle" ? "line" : "points", points: points.map(point),
  },
  ...data.ghosts.map((ghost) => {
    const { points, asOf } = lookbackCurvePrices(ghost);
    return {
      id: ghost.label, label: asOf ? ghost.label : `${ghost.label} unavailable`, asOf, color: palette?.ghosts[ghost.label], chartVisible: ghost.label !== "1Y",
      points: charted(points, horizon, now).map(point),
    };
  })];
}

type CurveLookback = "1W" | "1M";
export type CurveContractChanges = ReadonlyMap<string, Readonly<Record<CurveLookback, number | null>>>;

/**
 * How far each contract moved since the week- and month-back curves, by
 * symbol, using the same prices as the plot. A leg missing either side
 * stays null rather than reading as no move.
 */
export function curveContractChanges(data: FuturesCurvePayload): CurveContractChanges {
  const past = new Map(data.ghosts.map((ghost) => [ghost.label, new Map(lookbackCurvePrices(ghost).points.map((point) => [point.symbol, point.price]))]));
  return new Map(futuresCurvePrices(data).points.map((row) => {
    const change = (label: CurveLookback) => {
      const then = past.get(label)?.get(row.symbol);
      return row.price == null || then == null ? null : row.price - then;
    };
    return [row.symbol, { "1W": change("1W"), "1M": change("1M") }];
  }));
}

const CHANGE_COLUMNS: Readonly<Record<string, CurveLookback>> = { change1w: "1W", change1m: "1M" };

type CurveSortKey = "symbol" | "expiration" | "price" | "settlement" | "firstNotice" | "change" | "openInterest" | "openInterestAsOf" | "volume" | "percentile" | "asOf";

const BASIS_COLUMNS: Readonly<Record<string, "vsSpotPct" | "annualisedBasisPct">> = { vsSpot: "vsSpotPct", annBasis: "annualisedBasisPct" };

export function sortCurveContracts(rows: readonly FuturesContract[], id: string, direction: SortDirection,
  changes?: CurveContractChanges, basis?: CurveBasisRows): FuturesContract[] {
  const keys: Record<string, CurveSortKey> = { symbol: "symbol", expiry: "expiration", price: "price", settle: "settlement", notice: "firstNotice",
    change: "change", oi: "openInterest", oiDate: "openInterestAsOf", volume: "volume", percentile: "percentile", asOf: "asOf" };
  const key = keys[id] ?? "expiration";
  const lookback = CHANGE_COLUMNS[id];
  const basisKey = BASIS_COLUMNS[id];
  const value = (row: FuturesContract) => lookback ? changes?.get(row.symbol)?.[lookback] ?? null
    : basisKey ? basis?.get(row.symbol)?.[basisKey] ?? null : row[key] ?? null;
  return [...rows].sort((a, b) => compareSortValues(value(a), value(b), direction));
}

const DAY_MS = 86_400_000;

/** Spot USD pairs used for crypto futures basis (not the CME reference rate). */
const BASIS_SPOT_SYMBOLS: ReadonlyMap<string, string> = new Map([
  ["BTC", "BTC-USD"], ["ETH", "ETH-USD"], ["SOL", "SOL-USD"], ["XRP", "XRP-USD"],
]);

export function basisSpotSymbol(root: string): string | null {
  return BASIS_SPOT_SYMBOLS.get(root) ?? null;
}

const SPOT_STALE_MS = 10 * 60_000;
const DELAYED_SPOT_MS = 15 * 60_000;

const SPOT_VENUE_LABELS: Readonly<Record<string, string>> = { CCC: "crypto composite price" };

/** Latest spot quote displayed in the footer (basis instead pairs each contract against same-minute spot bars). */
export interface CurveSpot {
  symbol: string;
  price: number | null;
  asOf: string | null;
  status: "ok" | "stale" | "missing";
  reason: string | null;
  venue?: string;
  feed?: "real-time" | "delayed";
}

export interface SpotQuote {
  price: number;
  lastUpdated: number;
  stale?: boolean;
  dataSource?: string;
  listingExchangeName?: string;
  exchangeName?: string;
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function quoteAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** Judges one spot quote at `now`: usable, older than the rule allows, or absent. */
export function curveSpot(symbol: string, quote: SpotQuote | null | undefined, now: number): CurveSpot {
  if (!quote || !positive(quote.price)) return { symbol, price: null, asOf: null, status: "missing", reason: `no ${symbol} quote` };
  // What the quote path says about the quote itself, kept beside the price so the footer can name it.
  const code = (quote.listingExchangeName || quote.exchangeName)?.trim();
  const venue = code ? SPOT_VENUE_LABELS[code.toUpperCase()] ?? code : undefined;
  const feed: CurveSpot["feed"] = quote.dataSource === "live" ? "real-time" : quote.dataSource === "delayed" ? "delayed" : undefined;
  const source = { ...venue ? { venue } : {}, ...feed ? { feed } : {} };
  const time = quote.lastUpdated;
  if (!Number.isFinite(time) || time <= 0) {
    return { symbol, price: quote.price, asOf: null, status: "stale", reason: `${symbol} quote has no time`, ...source };
  }
  const asOf = new Date(time).toISOString().replace(".000Z", "Z");
  const age = now - time;
  const limit = SPOT_STALE_MS + (quote.dataSource === "delayed" ? DELAYED_SPOT_MS : 0);
  if (age > limit) return { symbol, price: quote.price, asOf, status: "stale", reason: `${symbol} quote is ${quoteAge(age)} old`, ...source };
  if (quote.stale === true) return { symbol, price: quote.price, asOf, status: "stale", reason: `${symbol} quote is stale`, ...source };
  return { symbol, price: quote.price, asOf, status: "ok", reason: null, ...source };
}

const MINUTE_MS = 60_000;
const minuteOf = (time: number) => Math.floor(time / MINUTE_MS) * MINUTE_MS;
const isoMinute = (time: number) => new Date(time).toISOString().replace(":00.000Z", ":00Z");

/** The spot in one UTC minute: the close of the spot pair's one-minute bar that opened then. */
export interface SpotBar {
  /** Epoch milliseconds of the minute's start. */
  minute: number;
  price: number;
}

/** Merges 1m history spot bars with server-provided per-contract print-minute spots (server wins). */
export function curveSpotBars(bars: readonly SpotBar[] | null, contracts: readonly Pick<FuturesContract, "spot">[]): SpotBar[] | null {
  if (!bars && !contracts.some(row => row.spot)) return null;
  const byMinute = new Map((bars ?? []).map((bar) => [bar.minute, bar.price]));
  for (const { spot } of contracts) {
    const time = spot ? Date.parse(spot.minute) : Number.NaN;
    if (spot && Number.isFinite(time) && positive(spot.price)) byMinute.set(minuteOf(time), spot.price);
  }
  return [...byMinute].sort((a, b) => a[0] - b[0]).map(([minute, price]) => ({ minute, price }));
}

export function spotBarsFromHistory(points: readonly { date: Date | string | number; close: number }[]): SpotBar[] {
  const byMinute = new Map<number, number>();
  for (const point of points) {
    const time = new Date(point.date).getTime();
    if (Number.isFinite(time) && positive(point.close)) byMinute.set(minuteOf(time), point.close);
  }
  return [...byMinute].sort((a, b) => a[0] - b[0]).map(([minute, price]) => ({ minute, price }));
}

const SPOT_INDEX_SYMBOLS: ReadonlyMap<string, { symbol: string; label: string }> = new Map([
  ["VX", { symbol: "^VIX", label: "Spot VIX" }],
]);

export function spotIndexSymbol(root: string): string | null {
  return SPOT_INDEX_SYMBOLS.get(root)?.symbol ?? null;
}

/** Front-contract settlement premium over the cash index close on the same settlement session. */
export interface CurveSpotPremium {
  symbol: string;
  label: string;
  close: number | null;
  date: string | null;
  frontSymbol: string | null;
  premium: number | null;
  reason: string | null;
}

/** The front contract's settlement less the index's close on the curve's settlement session. */
export function curveSpotPremium(data: Pick<FuturesCurvePayload, "root" | "contracts" | "slope" | "settlementDate">,
  closes: readonly { date: Date | string | number; close: number }[]): CurveSpotPremium | null {
  const index = SPOT_INDEX_SYMBOLS.get(data.root);
  if (!index) return null;
  const front = data.contracts.find((row) => row.symbol === data.slope.frontSymbol)
    ?? [...data.contracts].filter((row) => row.settlement != null).sort((a, b) => a.expiration.localeCompare(b.expiration))[0];
  const date = data.settlementDate ?? null;
  const bar = date ? closes.find((point) => {
    const time = new Date(point.date).getTime();
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date && positive(point.close);
  }) : undefined;
  const close = bar ? bar.close : null;
  const settle = front ? front.settlement ?? front.price : null;
  const premium = close != null && positive(settle) ? curveRoundedPrice(settle - close, data.root) : null;
  const reason = !date ? "the curve has no settlement date" : close == null ? `no ${index.symbol} close on ${date}`
    : premium == null ? "no front settlement" : null;
  return { symbol: index.symbol, label: index.label, close, date, frontSymbol: front?.symbol ?? null, premium, reason };
}

/** The bar in `minute`, else the one nearest it; null when there are none. */
function nearestSpotBar(bars: readonly SpotBar[], minute: number): SpotBar | null {
  let low = 0;
  let high = bars.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const bar = bars[middle]!;
    if (bar.minute === minute) return bar;
    if (bar.minute < minute) low = middle + 1;
    else high = middle - 1;
  }
  const before = bars[high];
  const after = bars[low];
  if (!before) return after ?? null;
  if (!after) return before;
  return minute - before.minute <= after.minute - minute ? before : after;
}

/** How far a contract trades over (positive) or under spot, in percent. */
function vsSpotPct(futures: number | null | undefined, spot: number | null | undefined): number | null {
  return positive(futures) && positive(spot) ? (futures / spot - 1) * 100 : null;
}

/** CME crypto futures settle at 16:00 London time on their last trading day. */
const FINAL_SETTLEMENT = { timeZone: "Europe/London", hour: 16 } as const;

function finalSettlementTime(expiration: string): number | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiration);
  if (!date) return null;
  const time = zonedWallClockToUtcMs(FINAL_SETTLEMENT.timeZone, Number(date[1]), Number(date[2]), Number(date[3]), FINAL_SETTLEMENT.hour, 0, 0);
  return Number.isFinite(time) ? time : null;
}

function daysToExpiry(from: number, expiration: string): number | null {
  const settles = finalSettlementTime(expiration);
  return settles == null || !Number.isFinite(from) ? null : (settles - from) / DAY_MS;
}

function annualisedBasisPct(futures: number | null | undefined, spot: number | null | undefined, days: number | null): number | null {
  if (!positive(futures) || !positive(spot) || days == null || !Number.isFinite(days) || days <= 0) return null;
  return (futures / spot - 1) * 365 / days * 100;
}

export interface ContractBasis {
  vsSpotPct: number | null;
  annualisedBasisPct: number | null;
  spot: number | null;
  spotTime: string | null;
  daysToExpiry: number | null;
  /** Non-null when a priced non-stale contract lacked a same-minute spot bar (or print time). */
  unpaired: { print: number | null; spot: number | null } | null;
}

const NO_BASIS: ContractBasis = { vsSpotPct: null, annualisedBasisPct: null, spot: null, spotTime: null, daysToExpiry: null, unpaired: null };

/** Computes basis against the spot bar in the exact UTC minute of the contract's last print. */
function contractBasis(row: Pick<FuturesContract, "price" | "stale" | "expiration" | "asOf">, bars: readonly SpotBar[] | null): ContractBasis {
  if (!bars || row.stale || !positive(row.price)) return NO_BASIS;
  const printed = parseReportTime(row.asOf);
  if (!printed || printed.dateOnly) return { ...NO_BASIS, unpaired: { print: null, spot: null } };
  const minute = minuteOf(printed.time);
  const bar = nearestSpotBar(bars, minute);
  if (!bar || bar.minute !== minute) return { ...NO_BASIS, unpaired: { print: printed.time, spot: bar?.minute ?? null } };
  const days = daysToExpiry(printed.time, row.expiration);
  return { vsSpotPct: vsSpotPct(row.price, bar.price), annualisedBasisPct: annualisedBasisPct(row.price, bar.price, days),
    spot: bar.price, spotTime: isoMinute(minute), daysToExpiry: days, unpaired: null };
}

/** A basis in percent, signed; one that rounds to zero stays unsigned. */
export function curveBasisPercent(value: number | null, decimals: number): string {
  if (value == null) return MISSING_VALUE;
  const text = Math.abs(value).toFixed(decimals);
  return /[1-9]/.test(text) ? `${value > 0 ? "+" : "-"}${text}%` : `${text}%`;
}

/** The footer's spot: `spot BTC-USD 67,250.10 · 15:25 SGT` on the reader's clock, with the date when the quote is not from today. */
export function curveSpotLabel(spot: CurveSpot, root: string, now: number): string {
  const decimals = curvePriceDecimals(root);
  const price = spot.price == null ? MISSING_VALUE : spot.price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const at = spot.asOf ? parseInstant(spot.asOf) : Number.NaN;
  return `spot ${spot.symbol} ${price} · ${Number.isFinite(at) ? formatReaderAt(at, now) : MISSING_VALUE}`;
}

/** The basis columns' sort values, which live beside the contract rather than on it. */
export type CurveBasisRows = ReadonlyMap<string, ContractBasis>;

export function curveBasisRows(rows: readonly FuturesContract[], bars: readonly SpotBar[] | null): CurveBasisRows {
  return new Map(rows.map((row) => [row.symbol, contractBasis(row, bars)]));
}

/** The contracts a known set of spot bars left blank for timing: no time of day, or no bar in their minute. */
export function unpairedContractCount(basis: Iterable<ContractBasis>): number {
  let count = 0;
  for (const row of basis) if (row.unpaired) count += 1;
  return count;
}

/** What the quote path reports of the spot itself, as the footer names it: `crypto composite price, real-time`. Null when it reports neither. */
export function curveSpotSource(spot: Pick<CurveSpot, "venue" | "feed">): string | null {
  const parts = [spot.venue, spot.feed].filter((part): part is string => !!part);
  return parts.length ? parts.join(", ") : null;
}

/** What Ann Basis is: Vs Spot is the same ratio before it is annualised. */
export const BASIS_FORMULA = "(futures price / spot - 1) × 365 / days to expiry";
/** The two basis columns' convention in one line. */
export const BASIS_CONVENTION = `Ann Basis = ${BASIS_FORMULA}: simple actual/365, Last or, without a newer trade, Settle against spot in the same minute, `
  + "with days counted to final settlement at 16:00 London on the last trading day.";

/** A gap in whole minutes as a reader counts it: `5 min`, `3 h`, `2 days`. */
function gapText(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

/** The minutes a blank names, on the reader's clock, the date only when the two fall on different days. */
function pairTimes(print: number, spot: number): string {
  return readerDate(print) === readerDate(spot) ? `print ${formatReaderClock(print)}, nearest spot ${formatReaderClockLabel(spot)}`
    : `print ${readerDate(print)} ${formatReaderClock(print)}, nearest spot ${formatReaderTime(spot)}`;
}

/**
 * A curve the server served from a copy it kept, because its source failed:
 * when that copy was read, and the clock its age is measured against.
 */
export interface CurveCache {
  fetchedAt: string;
  now: number;
}

/** The cache a curve was served from, when the server says it was; null for a curve read now. */
export function curveCache(data: Pick<FuturesCurvePayload, "cached" | "fetchedAt">, now: number): CurveCache | null {
  return data.cached === true && Number.isFinite(Date.parse(data.fetchedAt)) ? { fetchedAt: data.fetchedAt, now } : null;
}

/** `cached curve read 05:55 SGT, 9 h old` on the reader's clock, with the date when the copy is not from the clock's day. */
function cachedCurveReason(cache: CurveCache): string {
  const read = parseInstant(cache.fetchedAt);
  const minutes = Math.max(0, Math.floor((cache.now - read) / MINUTE_MS));
  return `cached curve read ${formatReaderAt(read, cache.now)}, ${gapText(minutes)} old`;
}

/** Why one priced-or-not contract has no basis against known spot bars, in the order `contractBasis` decides it. */
function blankReason(row: Pick<FuturesContract, "price" | "stale">, basis: ContractBasis, cache: CurveCache | null): string | null {
  if (basis.vsSpotPct != null) return null;
  if (!positive(row.price)) return "no price";
  // A cached copy marks every contract stale for being a copy, not for its prices' age.
  if (row.stale) return cache ? cachedCurveReason(cache) : "price over two sessions old";
  const unpaired = basis.unpaired;
  if (!unpaired) return null;
  if (unpaired.print == null) return "price has no time of day";
  if (unpaired.spot == null) return "no one-minute spot prices";
  const minutes = Math.round(Math.abs(minuteOf(unpaired.print) - unpaired.spot) / MINUTE_MS);
  return `spot and print ${gapText(minutes)} apart: ${pairTimes(unpaired.print, unpaired.spot)}`;
}

/**
 * The contracts whose basis cells are blank against known spot bars, grouped by cause and named, so a blank is
 * never unexplained: the far months of a curve print rarely, and a trade no spot bar shares a minute with is not read.
 */
export function blankBasisNote(rows: readonly Pick<FuturesContract, "symbol" | "price" | "stale">[], basis: CurveBasisRows,
  cache: CurveCache | null = null): string | null {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const cell = basis.get(row.symbol);
    const reason = cell ? blankReason(row, cell, cache) : null;
    if (reason) groups.set(reason, [...groups.get(reason) ?? [], curveContractCode(row.symbol)]);
  }
  return groups.size ? `Basis blank for ${[...groups].map(([reason, codes]) => `${codes.join(", ")} (${reason})`).join("; ")}.` : null;
}

/** Under this many days to expiry a few basis points of spot move the annualised rate by whole points: Vs Spot leads and the rate is greyed. */
const SHORT_DATED_DAYS = 7;
/** The noise the note sizes the swing against: ten basis points of spot, a CME trade's usual gap to a composite price in the same minute. */
const SPOT_NOISE_PCT = 0.1;

/** A contract whose annualised basis is shown inside `SHORT_DATED_DAYS` of final settlement, where spot noise swamps it. */
export function shortDatedBasis(basis: ContractBasis | null | undefined): boolean {
  return basis?.annualisedBasisPct != null && basis.daysToExpiry != null && basis.daysToExpiry < SHORT_DATED_DAYS;
}

/** The note for contracts showing an annualised basis inside `SHORT_DATED_DAYS`: what 10 bp of spot noise does to each. */
export function shortDatedBasisNote(rows: readonly Pick<FuturesContract, "symbol">[], basis: CurveBasisRows): string | null {
  const near = rows.flatMap((row) => {
    const cell = basis.get(row.symbol);
    if (!shortDatedBasis(cell)) return [];
    const days = cell!.daysToExpiry!;
    return [`${curveContractCode(row.symbol)} (${days.toFixed(1)} days) by ±${(SPOT_NOISE_PCT * 365 / days).toFixed(1)} points`];
  });
  return near.length ? `Ann Basis is noisy under ${SHORT_DATED_DAYS} days to expiry, so read Vs Spot there: 10 bp of spot noise moves ${near.join(", ")}.` : null;
}

/** Validates an as-of date (`""` / `"latest"` for live, else `YYYY-MM-DD` <= today in NY archive time). */
export function curveAsOfDate(value: unknown, now = new Date(), option = ""): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.toLowerCase() === "latest") return "";
  const date = readCalendarDate(text);
  if (!date) throw new Error(dateOptionError(text, option, { now, subject: "an as-of date", formats: dateOptionFormatsOr("latest") }));
  if (date > zonedDateKey(now.getTime(), ARCHIVE_ZONE)) throw new Error("A futures curve cannot use a future date.");
  return date;
}

const ARCHIVE_ZONE = "America/New_York";
const ARCHIVED_MINUTES = 17 * 60 + 30;

/** Explains why an archived curve served an earlier session than requested (weekend, holiday, pre-17:30 ET). */
export function curveSessionNote(
  requested: string | null | undefined,
  served: string | null | undefined,
  root?: string | null,
  now = new Date(),
): string | null {
  if (!requested || !served || served >= requested) return null;
  const day = (date: string) => formatUtcDayTime({ time: Date.parse(`${date}T00:00:00Z`), dateOnly: true }, now.getTime());
  const showing = `showing ${day(served)}.`;
  const weekday = new Date(`${requested}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return `No settle for ${day(requested)}; ${showing}`;
  const venue = root ? futuresRootVenue(root) : null;
  if (venue && isPublishedFuturesClosure(venue, requested)) return `No settle for ${day(requested)}, a holiday; ${showing}`;
  const clock = zonedDateTimeParts(now.getTime(), ARCHIVE_ZONE);
  if (requested === zonedDateKey(now.getTime(), ARCHIVE_ZONE) && clock.hour * 60 + clock.minute < ARCHIVED_MINUTES) {
    return `Today's settle reaches the archive after 17:30 ET; ${showing}`;
  }
  return `No settle for ${day(requested)} in the archive; ${showing}`;
}

export function curveLookbackDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
}

type ArchivedRow = FuturesCurveAsOfPayload["contracts"][number];

/** True when an archived row's price is older than the served curve session (avoids false stale on fallback dates). */
function archivedRowStale(row: ArchivedRow, curve: FuturesCurveAsOfPayload): boolean {
  const session = curve.asOf;
  if (!session || session >= curve.date) return row.stale;
  return row.tradeDate < session || row.asOf.slice(0, 10) < row.tradeDate;
}

/** Replaces listed `expiration` with `lastTrade` across contracts/ghosts and rescales annualized roll yield. */
export function withTradedExpirations(data: FuturesCurvePayload): FuturesCurvePayload {
  const traded = new Map(data.contracts.map((row) => [row.symbol, row.lastTrade ?? row.expiration]));
  if (data.contracts.every((row) => traded.get(row.symbol) === row.expiration)
    && data.ghosts.every((ghost) => ghost.points.every((point) => (traded.get(point.symbol) ?? point.expiration) === point.expiration))) return data;
  const expiry = (symbol: string, listed: string) => traded.get(symbol) ?? listed;
  const front = data.contracts.find((row) => row.symbol === data.slope.frontSymbol);
  const next = data.contracts.find((row) => row.symbol === data.slope.nextSymbol);
  const spacing = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS;
  const listedDays = front && next ? spacing(front.expiration, next.expiration) : 0;
  const tradedDays = front && next ? spacing(expiry(front.symbol, front.expiration), expiry(next.symbol, next.expiration)) : 0;
  const roll = data.slope.annualizedRollYield;
  return {
    ...data,
    contracts: data.contracts.map((row) => ({ ...row, expiration: expiry(row.symbol, row.expiration) })),
    ghosts: data.ghosts.map((ghost) => ({ ...ghost, points: ghost.points.map((point) => ({ ...point, expiration: expiry(point.symbol, point.expiration) })) })),
    slope: { ...data.slope, annualizedRollYield: roll != null && listedDays > 0 && tradedDays > 0 ? roll * listedDays / tradedDays : roll },
  };
}

/** CME sessions open at 18:00 NY the prior evening; +6h maps prints to their NY trade date. */
const NEXT_SESSION_SHIFT_MS = 6 * 3_600_000;

function curveSessionDate(asOf: string): string {
  return asOf.length === 10 ? asOf : zonedDateKey(Date.parse(asOf) + NEXT_SESSION_SHIFT_MS, "America/New_York");
}

/** Returns `settlementDate` if a non-Cboe contract has no trade since that settlement, else null. */
export function curveNoTradeSince(row: Pick<FuturesContract, "price" | "settlement" | "asOf">,
  data: Pick<FuturesCurvePayload, "source" | "settlementDate">): string | null {
  const session = data.settlementDate;
  if (data.source === "cboe" || !session || row.price == null || row.settlement == null || !row.asOf) return null;
  return curveSessionDate(row.asOf) <= session ? session : null;
}

/** Keep the timed price for basis. Only a separate trade belongs in Last. */
export function curveLastTrade(row: Pick<FuturesContract, "price" | "settlement" | "priceIsSettlement">, past: boolean): number | null {
  return row.settlement != null && (past || row.priceIsSettlement) ? null : row.price;
}

/** Returns `settlementDate` when a non-Cboe contract displays settlement instead of last trade. */
export function curveSettleShown(row: Pick<FuturesContract, "price" | "settlement" | "asOf">,
  data: Pick<FuturesCurvePayload, "source" | "settlementDate">): string | null {
  if (data.source === "cboe" || !data.settlementDate || row.settlement == null) return null;
  return row.price == null || (row.price === row.settlement && row.asOf === data.settlementDate) ? data.settlementDate : null;
}

export function curveInterestDate(row: Pick<FuturesContract, "openInterest" | "openInterestAsOf">): string {
  if (row.openInterest == null) return MISSING_VALUE;
  return row.openInterestAsOf ?? "n/a";
}

/** Recomputes non-Cboe `change` as `price - settlement` (null if no trade since `settlementDate`). */
export function withSettleChanges(data: FuturesCurvePayload): FuturesCurvePayload {
  if (data.source === "cboe") return data;
  return { ...data, contracts: data.contracts.map((row) => {
    const change = row.price != null && row.settlement != null && data.settlementDate && row.asOf && !curveNoTradeSince(row, data)
      ? row.price - row.settlement : null;
    return change === (row.change ?? null) ? row : { ...row, change };
  }) };
}

function tradeDateBefore(session: string, venue: string | null | undefined): string {
  let time = Date.parse(`${session}T00:00:00Z`);
  for (let step = 0; step < 10; step += 1) {
    time -= DAY_MS;
    const date = new Date(time).toISOString().slice(0, 10);
    const weekday = new Date(time).getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !(venue && isPublishedFuturesClosure(venue, date))) return date;
  }
  return new Date(time).toISOString().slice(0, 10);
}

/** Returns `settlementDate` when it lags behind the prior trading day of the newest trade (non-Cboe). */
export function curveSettleBehind(
  data: Pick<FuturesCurvePayload, "root" | "source" | "settlementDate"> & { contracts: readonly Pick<FuturesContract, "asOf">[] },
): string | null {
  const session = data.settlementDate;
  const newest = newestQuote(data.contracts);
  if (data.source === "cboe" || !session || !newest || newest.length === 10) return null;
  return session < tradeDateBefore(curveSessionDate(newest), futuresRootVenue(data.root)) ? session : null;
}

export function settleBehindNote(session: string): string {
  return `Settle is the ${session} session's; later settlements are missing, so Change runs from ${session}.`;
}

export function noTradeChangeNote(rows: readonly Pick<FuturesContract, "symbol" | "price" | "settlement" | "asOf">[],
  data: Pick<FuturesCurvePayload, "source" | "settlementDate">, options: { count?: boolean } = {}): string | null {
  const untraded = rows.filter((row) => curveNoTradeSince(row, data) != null).map((row) => curveContractCode(row.symbol));
  if (!untraded.length) return null;
  const named = options.count ? `on ${untraded.length} contract${untraded.length === 1 ? "" : "s"}` : `for ${untraded.join(", ")}`;
  return `Change blank ${named} (no trade since ${data.settlementDate})${options.count ? "" : "."}`;
}

const NAMED_INCOMPLETE_CONTRACTS = 6;

/** Lists unresolved and unquoted contracts for a partial curve's status line, or null if none. */
export function curveIncompleteDetail(data: Pick<FuturesCurvePayload, "catalogue" | "contracts">): string | null {
  const codes = (symbols: readonly string[]) => {
    const named = symbols.map(curveContractCode);
    return named.length > NAMED_INCOMPLETE_CONTRACTS
      ? `${named.slice(0, NAMED_INCOMPLETE_CONTRACTS).join(", ")} and ${named.length - NAMED_INCOMPLETE_CONTRACTS} more`
      : named.join(", ");
  };
  const unresolved = data.catalogue.unresolved ?? [];
  const unquoted = data.contracts.filter((row) => row.price == null).map((row) => row.symbol);
  return [
    unresolved.length ? `${codes(unresolved)} not resolved` : null,
    unquoted.length ? `${codes(unquoted)} unquoted` : null,
  ].filter((part): part is string => part != null).join(", ") || null;
}

/** Normalizes an archived as-of curve and its 1W/1M lookbacks into `FuturesCurvePayload`. */
export function archivedFuturesCurve(root: string, curve: FuturesCurveAsOfPayload,
  lookbacks: { "1W": FuturesCurveAsOfPayload | null; "1M": FuturesCurveAsOfPayload | null }, fetchedAt: string): FuturesCurvePayload {
  const rowDate = (row: ArchivedRow, stale: boolean) => stale ? row.asOf.slice(0, 10) : row.tradeDate;
  // A contract expires on its last trading day, as on the live curve (withTradedExpirations).
  const expiration = (row: ArchivedRow) => row.lastTrade ?? row.expiration;
  const contracts: FuturesContract[] = curve.contracts.flatMap((row) => {
    if (!row.expiration) return [];
    const stale = archivedRowStale(row, curve);
    return [{
      symbol: row.symbol, label: row.label, expiration: expiration(row)!, price: row.price, change: null, asOf: rowDate(row, stale),
      currency: curve.currency ?? "USD", quoteUnit: curve.quoteUnit ?? curve.currency ?? "USD", volume: row.volume,
      // The archive keeps each session's own open interest, never a carried one.
      openInterest: row.openInterest, openInterestAsOf: row.openInterest != null ? row.tradeDate : null,
      delayMinutes: null, stale, percentile: null, samples: 0, historyStart: null, historyEnd: null,
      // Only a row the archive confirms is a settlement; an unconfirmed one is that session's last trade.
      settlement: !stale && row.settled === true ? row.price : null,
      lastTrade: row.lastTrade ?? row.expiration, firstNotice: row.firstNotice ?? null,
      inDelivery: row.inDelivery ?? (row.firstNotice != null && row.firstNotice <= (curve.asOf ?? curve.date)),
    }];
  }).sort((a, b) => a.expiration.localeCompare(b.expiration));
  const ghosts = (["1W", "1M"] as const).map((label) => {
    const past = lookbacks[label];
    return { label, requestedDate: curveLookbackDate(curve.date, label === "1W" ? 7 : 30), asOf: past?.asOf ?? null,
      points: past ? past.contracts.flatMap((row) => row.expiration && row.settled === true && !archivedRowStale(row, past)
        ? [{ symbol: row.symbol, expiration: expiration(row)!, price: row.price, asOf: row.tradeDate }] : []) : [] };
  });
  const outsideDelivery = contracts.filter((row) => !row.inDelivery);
  const useVolume = outsideDelivery.every((row) => row.openInterest == null) && outsideDelivery.some((row) => !row.stale && row.volume != null);
  const activity = (row: FuturesContract) => useVolume ? row.stale ? null : row.volume : row.openInterest;
  const eligible = outsideDelivery.filter((row) => useVolume ? (activity(row) ?? 0) > 0 : row.openInterest !== 0);
  const peak = Math.max(0, ...eligible.map((row) => activity(row) ?? 0));
  const held = (row: FuturesContract, minimum: number) => (activity(row) ?? Infinity) >= minimum;
  const frontIndex = eligible.findIndex((row) => held(row, peak * 0.1));
  const front = eligible[frontIndex];
  const later = front ? eligible.slice(frontIndex + 1).filter((row) => held(row, peak * 0.01)) : [];
  const next = later.find((row) => held(row, (front ? activity(front) ?? 0 : 0) * 0.1)) ?? later[0];
  const skippedSymbols = next ? contracts.slice(0, contracts.indexOf(next)).filter((row) => row !== front).map((row) => row.symbol) : [];
  const basis = front && next && !front.stale && !next.stale && front.expiration < next.expiration
    ? front.settlement != null && next.settlement != null ? "settle"
      : front.settlement == null && next.settlement == null ? "last" : null
    : null;
  const value = basis && front && next ? next.price! - front.price! : null;
  // A leg that traded under THIN_SPREAD_LOTS lots that session gets no slope call, as on the live curve.
  const thin = [front, next].find((row) => row?.volume != null && row.volume < THIN_SPREAD_LOTS)?.symbol ?? null;
  const days = front && next ? (Date.parse(next.expiration) - Date.parse(front.expiration)) / DAY_MS : 0;
  const roll = value != null && front && next && front.price! > 0 && next.price! > 0 && days > 0 ? (front.price! / next.price! - 1) * 365 / days * 100 : null;
  // The server says its caveats in `gaps` too, for a client that reads no `notes`: they are notes, not what the curve lacks.
  const notes = curve.notes ?? [];
  const gaps = curve.gaps.filter((gap) => !notes.includes(gap));
  if (contracts.length > 1 && !next) gaps.push(`No front spread: fewer than two eligible contract months outside delivery with sufficient ${useVolume ? "session volume" : "open interest"}.`);
  else if (front && next && !basis) gaps.push(`No front spread: ${curveContractCode(front.symbol)} and ${curveContractCode(next.symbol)} have no comparable prices for this session.`);
  return {
    root, name: curve.name, source: root === "VX" ? "cboe" : "gloom", currency: curve.currency, quoteUnit: curve.quoteUnit,
    asOf: curve.asOf, fetchedAt, status: !contracts.length ? "unavailable" : gaps.length ? "partial" : "available", stale: false,
    ...notes.length ? { notes } : {},
    catalogue: { method: "provider", complete: true, horizonEnd: null }, contracts, ghosts,
    slope: { frontSymbol: front?.symbol ?? null, nextSymbol: next?.symbol ?? null, value, annualizedRollYield: roll, percentile: null,
      rollPercentile: null, samples: 0, historyStart: null, historyEnd: null, asOf: basis ? curve.asOf : null,
      basis, skippedSymbols, thinSymbol: value == null ? null : thin,
      state: value == null ? "unavailable" : thin ? "thin" : Math.abs(value) < 1e-10 ? "flat" : value > 0 ? "contango" : "backwardation" },
    gaps, spec: curve.spec ?? null, settlementDate: contracts.some((row) => row.settlement != null) ? curve.asOf : null,
  };
}

/** Freshness metadata for `fn CTM`, panes, and captures (archive, Cboe daily settle, or live contract quotes). */
export function curveReportFreshness(data: Pick<FuturesCurvePayload, "source" | "contracts" | "asOf">, date?: string | null): HeadlessPaneFreshness {
  // A past curve is dated by the session it shows, Friday's for a Sunday asked for (curveSessionNote says so).
  if (date) return { status: "not-a-feed", basis: "settlement archive", asOf: data.asOf ?? date };
  const quoted = data.contracts.map((row) => row.asOf);
  return { ...(data.source === "cboe" ? { source: "Cboe", publisher: "Cboe", status: "not-a-feed", basis: "daily settlement", cadence: "daily" } as const : {}),
    asOf: newestReportTime(quoted), oldest: oldestReportTime(quoted) };
}

/** Each contract's quote as a capture dates the curve from it: its time, the delay its source states, and whether it is stale. */
export function curveFreshnessObservations(contracts: readonly FuturesContract[]): Array<Record<string, unknown>> {
  return contracts.flatMap((row) => row.asOf ? [{ symbol: row.symbol, asOf: row.asOf,
    ...(row.delayMinutes != null ? { delayMinutes: row.delayMinutes } : {}), stale: row.stale }] : []);
}

export interface LiveCurveQuote {
  price: number;
  lastUpdated: number;
  volume?: number;
  stale?: boolean;
  dataSource?: string;
}

const CME_LIVE_CURVE_VENUES = new Set(["CME", "CBT", "NYM", "CMX"]);

/** Whether a futures curve root trades on a venue with real-time contract streaming. */
export function isRealtimeCurveRoot(root: string): boolean {
  const venue = futuresRootVenue(root);
  return venue != null && CME_LIVE_CURVE_VENUES.has(venue);
}

/**
 * Overlays newer real-time contract quotes from the shared WebSocket onto a
 * loaded live futures curve, preserving settlement-anchored change and keeping
 * referential identity when no row changes.
 */
export function withLiveCurveQuotes(
  data: FuturesCurvePayload,
  liveQuotes: ReadonlyMap<string, LiveCurveQuote | null | undefined>,
): { data: FuturesCurvePayload; liveCount: number } {
  if (data.source === "cboe" || liveQuotes.size === 0) return { data, liveCount: 0 };
  let changed = false;
  let liveCount = 0;
  const contracts = data.contracts.map((row) => {
    const quote = liveQuotes.get(row.symbol);
    if (!quote || quote.dataSource !== "live" || quote.stale === true) return row;
    if (!positive(quote.price) || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0) return row;
    const rowTime = row.asOf ? Date.parse(row.asOf) : Number.NaN;
    if (Number.isFinite(rowTime) && quote.lastUpdated < rowTime) return row;
    liveCount += 1;
    const nextAsOf = new Date(quote.lastUpdated).toISOString();
    const nextVolume = typeof quote.volume === "number" && Number.isFinite(quote.volume) && quote.volume >= 0
      ? quote.volume : row.volume;
    const nextRow: FuturesContract = {
      ...row,
      price: quote.price,
      priceIsSettlement: false,
      asOf: nextAsOf,
      delayMinutes: 0,
      stale: false,
      volume: nextVolume,
    };
    const nextChange = row.settlement != null && data.settlementDate && !curveNoTradeSince(nextRow, data)
      ? quote.price - row.settlement : row.change;
    if (
      !row.priceIsSettlement && row.price === nextRow.price
      && row.asOf === nextRow.asOf
      && row.delayMinutes === 0
      && row.stale === false
      && row.volume === nextRow.volume
      && row.change === nextChange
    ) {
      return row;
    }
    changed = true;
    return { ...nextRow, change: nextChange };
  });
  return { data: changed ? { ...data, contracts } : data, liveCount };
}
