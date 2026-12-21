import { apiClient } from "../../../../api-client";
import { getSharedMarketDataCoordinator, MarketDataCoordinator, resolveEntryValue } from "../../../../market-data/coordinator";
import type { ChartRequest, InstrumentRef } from "../../../../market-data/request-types";
import type { QueryEntry } from "../../../../market-data/result-types";
import type { DataProvider } from "../../../../types/data-provider";
import type { PricePoint, Quote } from "../../../../types/financials";
import { loadIvHistory, type ImpliedVolatilityApi, type IvHistoryPayload, type IvMethod } from "../iv-history/client";
import { staleness } from "../iv-history/model";
import { createSurfaceDependencies, loadVolatilitySurface, type SurfaceLoaderDependencies } from "../vol-surface/client";
import type { SurfaceSnapshot } from "../vol-surface/model";
import { closeSurfaceTag, loadLatestCloseSurfaceAtmIv } from "../vol-surface/stored";
import { projectCurrentAtmIv, type CurrentAtmIvSnapshot } from "./model";
import { abortable, abortError } from "../../../../utils/async-deadline";
import { errorMessage } from "../../../../utils/errors";

export interface RealizedVolatilityDependencies {
  loadChart(request: ChartRequest, options?: { forceRefresh?: boolean }): Promise<QueryEntry<PricePoint[]>>;
  now?: () => number;
}

export function createRealizedVolatilityDependencies(marketData?: DataProvider): RealizedVolatilityDependencies {
  const coordinator = marketData ? new MarketDataCoordinator(marketData) : getSharedMarketDataCoordinator();
  return { loadChart: (request, options) => coordinator
    ? coordinator.loadChart(request, options)
    : Promise.reject(new Error("Market data coordinator unavailable")) };
}

export interface RealizedHistoryRequest {
  instrument: InstrumentRef;
  signal?: AbortSignal;
  forceRefresh?: boolean;
}

export interface RealizedHistorySnapshot {
  symbol: string;
  /** Complete daily buffer. Projection owns warmup and visible lookback clipping. */
  history: PricePoint[];
  source: string | null;
  stale: boolean;
  error: string | null;
  fetchedAt: number;
}

const CANCELLED = "Volatility history load was cancelled";

export async function loadRealizedVolatilityHistory(
  request: RealizedHistoryRequest,
  dependencies: RealizedVolatilityDependencies = createRealizedVolatilityDependencies(),
): Promise<RealizedHistorySnapshot> {
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const now = dependencies.now?.() ?? Date.now();
  const symbol = request.instrument.symbol.trim().toUpperCase();
  try {
    // 5Y supplies a 2Y cone plus 260-session warmup; range-only 5Y can be weekly.
    const entry = await abortable(dependencies.loadChart({ instrument: request.instrument,
      bufferRange: "5Y", granularity: "resolution", resolution: "1d" }, { forceRefresh: request.forceRefresh }), request.signal, CANCELLED);
    if (request.signal?.aborted) throw abortError(CANCELLED);
    const history = resolveEntryValue(entry) ?? [];
    return { symbol, history, source: entry.source,
      stale: !!entry.error || (entry.staleAt != null && entry.staleAt <= now),
      error: entry.error?.message ?? (history.length === 0 ? "Daily price history unavailable" : null),
      fetchedAt: entry.fetchedAt ?? now };
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError(CANCELLED);
    return { symbol, history: [], source: null, stale: false, error: errorMessage(error), fetchedAt: now };
  }
}

export interface CurrentAtmIvRequest extends RealizedHistoryRequest {
  spot: number;
  spotAsOf?: string | number | null;
  /** Underlying quote so closed option chains value at the matching regular-session close rather than extended prints. */
  quote?: Quote | null;
  /** Optional IV history client for stored close IV30 fallback when live option quotes yield no clean ATM IV. */
  ivApi?: ImpliedVolatilityApi;
}

function latestStoredIv30(payload: IvHistoryPayload): { value: number; date: string; method: IvMethod } | null {
  const ranked = payload.stats?.iv30;
  const rankedChoice = ranked && Number.isFinite(ranked.value) && ranked.value > 0
    ? { value: ranked.value, date: ranked.date, method: ranked.method }
    : null;
  const newestRow = [...(payload.series ?? [])].reverse().find((point) => point.iv30 != null && Number.isFinite(point.iv30) && point.iv30 > 0);
  const seriesChoice = newestRow
    ? { value: newestRow.iv30!, date: newestRow.sessionDate, method: newestRow.method }
    : null;
  if (rankedChoice && seriesChoice) {
    return seriesChoice.date > rankedChoice.date ? seriesChoice : rankedChoice;
  }
  return rankedChoice ?? seriesChoice;
}

/**
 * Re-read the current reference's own expiry at the live spot: that one chain is refetched and
 * refitted, the catalogue comes from cache, and the other slices of the full load are not touched.
 */
export async function refreshCurrentAtmIv(
  request: CurrentAtmIvRequest,
  previous: CurrentAtmIvSnapshot,
  dependencies: SurfaceLoaderDependencies = createSurfaceDependencies(),
): Promise<CurrentAtmIvSnapshot> {
  const reference = previous.reference;
  if (!reference || reference.basis === "stored-close" || reference.basis === "close-surface" || !(reference.expiration > 0) || !(request.spot > 0) || !Number.isFinite(request.spot)) return previous;
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const notRefreshed = (reason: string) => new Error(`${reference.label} not refreshed: ${reason}`);
  let surface: SurfaceSnapshot;
  try {
    surface = await loadVolatilitySurface({ ...request, forceRefresh: true, expiries: [reference.expiration],
      settings: { ivSource: reference.ivSource } }, dependencies);
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError(CANCELLED);
    throw notRefreshed(errorMessage(error));
  }
  const next = projectCurrentAtmIv(surface);
  if (next.reference?.expiration === reference.expiration) return { ...previous, reference: next.reference };
  const reasons = [...new Set(surface.failures.map((failure) => failure.message))];
  throw notRefreshed(reasons.join("; ") || "no clean quote at the money");
}

/** Options are independent of daily history and use the existing surface chain cache. */
export async function loadCurrentAtmIv(
  request: CurrentAtmIvRequest,
  dependencies: SurfaceLoaderDependencies = createSurfaceDependencies(),
): Promise<CurrentAtmIvSnapshot> {
  if (request.signal?.aborted) throw abortError(CANCELLED);
  if (!(request.spot > 0) || !Number.isFinite(request.spot)) {
    return { reference: null, error: "Current ATM IV needs a valid underlying quote", warnings: [] };
  }
  try {
    const projected = projectCurrentAtmIv(await loadVolatilitySurface(request, dependencies));
    if (projected.reference || projected.noOptionChain || request.signal?.aborted) return projected;
    // Thin ETFs and pre-market chains often have no cleaned two-sided ATM quotes outside active hours;
    // fall back to the stored close surface first (matching OMON/DES/OVDV), else stored close IV30.
    const ivApi = request.ivApi ?? apiClient;
    const today = new Date(dependencies.now?.() ?? Date.now()).toISOString().slice(0, 10);
    const [surfaceResult, historyResult] = await Promise.allSettled([
      loadLatestCloseSurfaceAtmIv(request.instrument.symbol, { targetDays: 30, today, signal: request.signal, api: ivApi }),
      loadIvHistory(request.instrument.symbol, { signal: request.signal, days: 40 }, ivApi),
    ]);
    if (request.signal?.aborted) throw abortError(CANCELLED);
    const surfaceAtm = surfaceResult.status === "fulfilled" ? surfaceResult.value : null;
    if (surfaceAtm) {
      return {
        reference: {
          value: surfaceAtm.value,
          date: new Date(`${surfaceAtm.sessionDate}T00:00:00Z`),
          label: `ATM IV (${closeSurfaceTag(surfaceAtm.sessionDate)})`,
          daysToExpiry: surfaceAtm.daysToExpiry,
          expiration: surfaceAtm.expiration,
          source: "Gloom Cloud",
          stale: false,
          ivSource: "recomputed",
          spot: request.spot,
          spotAsOf: request.spotAsOf ?? null,
          basis: "close-surface",
          closeDate: surfaceAtm.sessionDate,
        },
        error: null,
        warnings: [`Live option quotes had no clean ATM IV; showing ${closeSurfaceTag(surfaceAtm.sessionDate, "iso")}`],
      };
    }
    const history = historyResult.status === "fulfilled" ? historyResult.value : null;
    const stored = history ? latestStoredIv30(history) : null;
    if (stored && !staleness(stored.date, today).stale) {
      return {
        reference: {
          value: stored.value,
          date: new Date(`${stored.date}T00:00:00Z`),
          label: "IV30 (stored close)",
          daysToExpiry: 30,
          expiration: 0,
          source: "Gloom Cloud",
          stale: false,
          ivSource: "recomputed",
          spot: request.spot,
          spotAsOf: request.spotAsOf ?? null,
          basis: "stored-close",
          closeDate: stored.date,
          method: stored.method,
        },
        error: null,
        warnings: [`Live option quotes had no clean ATM IV; showing stored close IV30 (${stored.date})`],
      };
    }
    return projected;
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError(CANCELLED);
    return { reference: null, error: errorMessage(error), warnings: [] };
  }
}
