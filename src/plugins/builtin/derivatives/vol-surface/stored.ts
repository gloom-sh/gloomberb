import { MISSING_VALUE } from "../../../../utils/format";
import type { OptionContract } from "../../../../types/financials";
import type { HeadlessPaneFreshness } from "../../../../types/headless";
import { logForwardMoneyness, type ExpectedMove, type SkewMetrics, type SmileFit } from "../../shared/volatility";
import { ivSymbol, loadStoredSurface, loadSurfaceDates, type ImpliedVolatilityApi, type StoredSurfacePayload } from "../iv-history/client";
import { ApiRequestError } from "../../../../api-client/errors";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../../api-client/plan-rules";
import {
  evaluateSurfaceSmile, normalizeSurfaceSettings, surfaceExpirySkew, withSurfaceTermSlopes,
  type SurfaceExpiry, type SurfaceFilterCounts, type SurfaceSnapshot,
} from "./model";
import { isFiniteNumber } from "../../../../utils/guards";
import { dateOptionError, readCalendarDate } from "../../../../utils/calendar-date";
import { formatShortDate } from "../../../../utils/datetime-format";
import { listingAbroadVenue } from "../../../../utils/sec";
import { listedCoinOptions } from "../../../../market-data/options-alternatives";
import { staleness } from "../iv-history/model";

/** The platform's compact expiry: fit, forward, rate and the quoted OTM points of one close capture. */
interface StoredExpiry {
  expiration: number;
  years: number;
  rate: number | null;
  rateMethod: SurfaceExpiry["rateMethod"];
  rateAsOf: string[];
  forward: number | null;
  dividendYield: number | null;
  atmIV: number | null;
  termSlope: number | null;
  skew: SkewMetrics;
  expectedMove: ExpectedMove;
  fit: SmileFit | null;
  filterCounts: SurfaceFilterCounts;
  warnings: string[];
  asOf: string | null;
  /** [strike, side (0 put, 1 call), iv, mid, bid, ask, open interest, contract] */
  points: [number, 0 | 1, number | null, number | null, number | null, number | null, number | null, string][];
}
interface StoredSurface {
  version: 1;
  symbol: string;
  spot: number;
  spotAsOf: string | null;
  capturedAt: string;
  source: string | null;
  expiries: StoredExpiry[];
  failures: string[];
}

interface StoredSurfaceInfo { sessionDate: string; capturedAt: string }
export type DatedSurfaceSnapshot = SurfaceSnapshot & { stored?: StoredSurfaceInfo };

/** A stored close as every line dates it: its session, and no feed. */
export function storedSurfaceFreshness(sessionDate: string): HeadlessPaneFreshness {
  return { status: "not-a-feed", basis: "stored close capture", asOf: sessionDate };
}

function storedExpiry(entry: StoredExpiry, spot: number, capturedAt: number, source: string | null): SurfaceExpiry {
  const expiry: SurfaceExpiry = {
    expiration: entry.expiration, years: entry.years, state: "ready", asOf: entry.asOf, source: source ?? "stored close capture",
    dataSource: null, feed: null, realtimeEligible: null, delayMinutes: null, stale: false,
    rate: entry.rate, rateMethod: entry.rateMethod, rateAsOf: entry.rateAsOf ?? [], forward: entry.forward, dividendYield: entry.dividendYield,
    // Parity pairs are not stored; the forward and yield they produced are.
    parity: { forward: entry.forward, dividendYield: entry.dividendYield, pairs: [], method: entry.forward == null ? "unavailable" : "put-call-parity", warnings: [] },
    points: [], fit: entry.fit, atmIV: entry.atmIV, expectedMove: entry.expectedMove, skew: entry.skew, filterCounts: entry.filterCounts,
    warnings: entry.warnings ?? [], error: null, termSlope: entry.termSlope,
  };
  for (const [strike, sideCode, iv, mid, bid, ask, openInterest, contractSymbol] of entry.points ?? []) {
    if (!isFiniteNumber(strike) || !isFiniteNumber(iv) || !isFiniteNumber(mid) || !(mid > 0) || !isFiniteNumber(entry.forward)) continue;
    const side = sideCode === 1 ? "call" as const : "put" as const;
    const contract: OptionContract = { contractSymbol, strike, currency: "USD", lastPrice: mid, change: 0, percentChange: 0,
      openInterest: isFiniteNumber(openInterest) ? openInterest : undefined, bid: bid ?? 0, ask: ask ?? 0, impliedVolatility: iv,
      inTheMoney: side === "call" ? strike < spot : strike > spot, expiration: entry.expiration, lastTradeDate: Math.floor(capturedAt / 1000) };
    const spread = isFiniteNumber(bid) && isFiniteNumber(ask) ? ask - bid : 0;
    expiry.points.push({ contract, side, strike, moneyness: strike / spot, logMoneyness: logForwardMoneyness(strike, entry.forward)!,
      mid, price: mid, spread, spreadRatio: spread / mid, openInterest: isFiniteNumber(openInterest) ? openInterest : null, providerIV: null, volatility: iv, fitResidual: null });
  }
  expiry.points.sort((a, b) => a.strike - b.strike);
  for (const point of expiry.points) point.fitResidual = point.volatility - (evaluateSurfaceSmile(expiry, point.strike) ?? point.volatility);
  // The skew is read off the stored fit as the live surface reads it, not taken as stored: a capture
  // that searched the far wings for its 25-delta strikes left a quoted monthly blank, and an older one
  // measured its fly from the spot.
  if (expiry.fit) expiry.skew = surfaceExpirySkew(expiry, spot);
  return expiry;
}

const CAPTURE_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** A capture's New York clock time, "15:47", as the pane and the report both say it. */
export function formatCaptureTime(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? CAPTURE_TIME.format(time) : MISSING_VALUE;
}

/** A session date as `--date` takes it: YYYY-MM-DD, a day the calendar has. */
export function storedSurfaceDate(value: string, now = new Date()): string {
  const date = readCalendarDate(value);
  if (!date) throw new Error(dateOptionError(value, "--date", { now, subject: "a session date" }));
  return date;
}

/** Past this many stored dates, a miss names the nearest ones and the span. */
const LISTED_DATES = 30;
const NEAREST_DATES = 10;

/** Why there is no stored surface to show for `date`. */
function storedSurfaceMiss(symbol: string, date: string, dates: readonly string[]): string {
  if (dates.includes(date)) {
    return `The ${symbol} ${date} close capture is not shown yet: without real-time data a capture shows ${CLOUD_QUOTE_DELAY_MINUTES} minutes after it is taken.`;
  }
  const stored = [...new Set(dates)].sort().reverse();
  if (!stored.length) return `No stored ${symbol} close surface for ${date}: ${symbol} has none stored.`;
  if (stored.length <= LISTED_DATES) return `No stored ${symbol} close surface for ${date}. Stored dates: ${stored.join(", ")}.`;
  const target = Date.parse(`${date}T00:00:00Z`);
  const distance = (entry: string) => Math.abs(Date.parse(`${entry}T00:00:00Z`) - target);
  const nearest = [...stored].sort((a, b) => distance(a) - distance(b) || b.localeCompare(a)).slice(0, NEAREST_DATES).sort().reverse();
  return `No stored ${symbol} close surface for ${date}. Nearest stored dates: ${nearest.join(", ")}; `
    + `${stored.length} stored from ${stored.at(-1)} to ${stored[0]}.`;
}

/**
 * The stored close surface of one session, for `fn OVDV --date`. The date
 * list and the surface are asked for together; the list only matters when
 * the surface is not there.
 */
export async function loadDatedSurface(symbol: string, date: string, options: { signal?: AbortSignal; api?: ImpliedVolatilityApi } = {}): Promise<DatedSurfaceSnapshot> {
  const bare = ivSymbol(symbol);
  const request = { ...options.signal ? { signal: options.signal } : {} };
  const [surface, dates] = await Promise.allSettled([loadStoredSurface(bare, date, request, options.api),
    loadSurfaceDates(bare, request, options.api)]);
  if (surface.status === "fulfilled") return storedSurfaceSnapshot(surface.value);
  if (!(surface.reason instanceof ApiRequestError && surface.reason.status === 404)) throw surface.reason;
  if (dates.status === "rejected") throw dates.reason;
  throw new Error(storedSurfaceMiss(bare, date, dates.value.dates));
}

/** A figure to the decimals a stored close keeps it at. */
const toDecimals = (value: number | null, digits: number) => value == null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));

/**
 * A live surface at the precision a stored close keeps its figures (the
 * platform's compact capture: years to 8 decimals, forwards and mids to 4,
 * rates, yields, IVs and the term slope to 6), so a report of the live chain
 * and one of a stored close (`--date`) export the same digits. The fit and
 * the skew are kept whole, as a capture keeps them; residuals are measured
 * again from the rounded IVs, as a stored close measures them.
 */
export function atCapturePrecision(snapshot: SurfaceSnapshot): SurfaceSnapshot {
  return { ...snapshot, expiries: snapshot.expiries.map((expiry) => {
    const rounded: SurfaceExpiry = { ...expiry, years: toDecimals(expiry.years, 8) ?? expiry.years, rate: toDecimals(expiry.rate, 6),
      forward: toDecimals(expiry.forward, 4), dividendYield: toDecimals(expiry.dividendYield, 6), atmIV: toDecimals(expiry.atmIV, 6),
      termSlope: toDecimals(expiry.termSlope, 6),
      points: expiry.points.map((point) => ({ ...point, volatility: toDecimals(point.volatility, 6) ?? point.volatility, mid: toDecimals(point.mid, 4) ?? point.mid })) };
    for (const point of rounded.points) {
      if (point.fitResidual != null) point.fitResidual = point.volatility - (evaluateSurfaceSmile(rounded, point.strike) ?? point.volatility);
    }
    return rounded;
  }) };
}

/** A stored close surface in the shape the live OVDV views render: mid quotes, recomputed IV. */
export function storedSurfaceSnapshot(payload: StoredSurfacePayload): DatedSurfaceSnapshot {
  const surface = payload.surface as unknown as StoredSurface;
  if (!surface || surface.version !== 1 || !Array.isArray(surface.expiries)) throw new Error("Unsupported stored surface format");
  const capturedAt = Date.parse(payload.capturedAt);
  const expiries = withSurfaceTermSlopes(surface.expiries.map((entry) => storedExpiry(payload.symbol === "^VIX" ? { ...entry, dividendYield: null } : entry, payload.spot, capturedAt, surface.source))
    .filter((entry) => entry.points.length > 0));
  const rateDates = expiries.flatMap((entry) => entry.rateAsOf).sort();
  return {
    symbol: payload.symbol, spot: payload.spot, spotAsOf: surface.spotAsOf ?? payload.capturedAt, phase: "ready",
    settings: normalizeSurfaceSettings({}), catalogue: expiries.map((entry) => entry.expiration),
    requested: expiries.length, loaded: expiries.length, failed: surface.failures?.length ?? 0, expiries,
    failures: (surface.failures ?? []).map((message) => ({ expiration: null, message })), warnings: [],
    rateAsOf: rateDates.at(-1) ?? null, fetchedAt: capturedAt,
    stored: { sessionDate: payload.sessionDate, capturedAt: payload.capturedAt },
  };
}

/** Stored close-surface ATM IV fallback shared across options and volatility views. */
export interface CloseSurfaceAtmIv {
  /** Decimal annualized ATM implied volatility. */
  value: number;
  /** Session date of the stored close surface (YYYY-MM-DD). */
  sessionDate: string;
  /** Capture timestamp (ISO). */
  capturedAt: string;
  /** Underlying spot recorded on the stored close surface, or null when missing. */
  spot: number | null;
  /** Expiration Unix seconds of the chosen close-surface slice. */
  expiration: number;
  /** Model days to expiry on the capture date. */
  daysToExpiry: number;
  /** True when the chosen slice matches the requested expiration exactly. */
  matchedExpiry: boolean;
}

/** Consistent label for a close-surface ATM IV fallback everywhere: "close surface 15 Dec" or "close surface 2026-12-15". */
export function closeSurfaceTag(sessionDate: string, format: "short" | "iso" = "short"): string {
  return format === "iso"
    ? `close surface ${sessionDate}`
    : `close surface ${formatShortDate(sessionDate, { year: false, utc: true })}`;
}

/** Formats a close-surface ATM IV value together with its standard dated label ("6.8% · close surface 15 Dec"). */
export function formatCloseSurfaceAtmIv(
  atm: Pick<CloseSurfaceAtmIv, "value" | "sessionDate">,
  formatValue: (value: number) => string,
  dateFormat: "short" | "iso" = "short",
): string {
  return `${formatValue(atm.value)} · ${closeSurfaceTag(atm.sessionDate, dateFormat)}`;
}

const usableAtmVol = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value < 5;

/**
 * Extracts ATM IV from a stored close-surface payload when live chain quotes
 * yield none. Prefers an exact match on `expiration` when supplied, else the
 * fitted slice nearest `expiration` (or `targetDays`, default 30d). Rejects
 * stale captures (over 5 US sessions behind `today`).
 */
export function extractCloseSurfaceAtmIv(
  payload: StoredSurfacePayload | null | undefined,
  options: { expiration?: number; targetDays?: number; today?: string } = {},
): CloseSurfaceAtmIv | null {
  if (!payload || typeof payload.sessionDate !== "string" || !payload.sessionDate) return null;
  const raw = payload.surface as unknown as Partial<StoredSurface> | null | undefined;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.expiries) || raw.expiries.length === 0) return null;
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  if (staleness(payload.sessionDate, today).stale) return null;
  let snapshot: DatedSurfaceSnapshot;
  try {
    snapshot = storedSurfaceSnapshot(payload);
  } catch {
    return null;
  }
  const candidates = snapshot.expiries.flatMap((expiry) => {
    const value = usableAtmVol(expiry.atmIV) ? expiry.atmIV
      : usableAtmVol(expiry.skew?.atm) ? expiry.skew.atm : null;
    return value != null && expiry.years > 0 ? [{ expiry, value }] : [];
  });
  if (!candidates.length) return null;
  const spot = isFiniteNumber(payload.spot) && payload.spot > 0 ? payload.spot : null;
  if (options.expiration != null) {
    const exact = candidates.find(({ expiry }) => expiry.expiration === options.expiration);
    if (exact) {
      return {
        value: exact.value,
        sessionDate: payload.sessionDate,
        capturedAt: payload.capturedAt,
        spot,
        expiration: exact.expiry.expiration,
        daysToExpiry: exact.expiry.years * 365,
        matchedExpiry: true,
      };
    }
    const nearest = [...candidates].sort((a, b) =>
      Math.abs(a.expiry.expiration - options.expiration!) - Math.abs(b.expiry.expiration - options.expiration!)
      || a.expiry.expiration - b.expiry.expiration)[0]!;
    return {
      value: nearest.value,
      sessionDate: payload.sessionDate,
      capturedAt: payload.capturedAt,
      spot,
      expiration: nearest.expiry.expiration,
      daysToExpiry: nearest.expiry.years * 365,
      matchedExpiry: false,
    };
  }
  const targetDays = options.targetDays ?? 30;
  const nearest = [...candidates].sort((a, b) =>
    Math.abs(a.expiry.years * 365 - targetDays) - Math.abs(b.expiry.years * 365 - targetDays)
    || a.expiry.expiration - b.expiry.expiration)[0]!;
  return {
    value: nearest.value,
    sessionDate: payload.sessionDate,
    capturedAt: payload.capturedAt,
    spot,
    expiration: nearest.expiry.expiration,
    daysToExpiry: nearest.expiry.years * 365,
    matchedExpiry: false,
  };
}

/**
 * Loads the latest stored close-surface ATM IV for a US option underlying.
 * Returns null for coins, abroad listings, missing/stale captures, or request errors.
 */
export async function loadLatestCloseSurfaceAtmIv(
  symbol: string,
  options: { expiration?: number; targetDays?: number; today?: string; signal?: AbortSignal; api?: ImpliedVolatilityApi } = {},
): Promise<CloseSurfaceAtmIv | null> {
  if (!symbol || listedCoinOptions(symbol) != null || listingAbroadVenue(symbol) != null) return null;
  try {
    const payload = await loadStoredSurface(symbol, undefined, { signal: options.signal }, options.api);
    return extractCloseSurfaceAtmIv(payload, options);
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    return null;
  }
}
