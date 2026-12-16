import { MISSING_VALUE } from "../../../../utils/format";
import { apiClient } from "../../../../api-client";
import type { BarsPerYearInstrument } from "../../../../market-data/bars-per-year";
import { isContinuousFuture } from "../../../../market-data/futures-roll-returns";
import { fxVolatilityPair, fxVolatilityProxyFund } from "../../../../market-data/options-alternatives";
import type { PricePoint } from "../../../../types/financials";
import { abortError } from "../../../../utils/async-deadline";
import { errorMessage } from "../../../../utils/errors";
import { loadIvHistory, type ImpliedVolatilityApi, type IvHistoryPayload, type IvReadingMethod } from "../iv-history/client";
import { staleness } from "../iv-history/model";
import { realizedVolatilityResult } from "../../shared/volatility";
import { usOptionsReopen } from "../../shared/volatility/live-session";
import { createSurfaceDependencies, loadVolatilitySurface, type SurfaceLoaderDependencies } from "../vol-surface/client";
import type { SurfaceSnapshot } from "../vol-surface/model";
import { loadLatestCloseSurfaceAtmIv } from "../vol-surface/stored";

/**
 * An FX pair has no option chain here, and OTC FX volatility is not served: the options of a currency
 * fund that holds one side of it (USDJPY: FXY) are the listed proxy.
 */
export interface FxVolProxy {
  /** The pair the symbol is (USDJPY for USDJPY=X or 6J=F). */
  pair: string;
  /** The fund whose options stand in (FXY). */
  fund: string;
  /** The fund's stored 30-day IV on its latest close (or stored close-surface fallback); null when there is none. */
  iv30: { value: number; date: string; method: IvReadingMethod } | null;
  /** The fund's listed expiries that price an ATM IV now, of those read; null when its chains could not be read. */
  expiries: { usable: number; read: number } | null;
  /** What could not be read, said once: the proxy's history or its chains. */
  error: string | null;
}

export interface FxVolProxyDependencies {
  iv: ImpliedVolatilityApi;
  surface: SurfaceLoaderDependencies;
}

const CANCELLED = "FX volatility proxy load was cancelled";
const usableAtm = (value: number | null) => value != null && Number.isFinite(value) && value > 0;

/** The fund's newest 30-day IV, preferring the ranked close on ties and a newer quote-mid reading when fresher. */
function proxyIv30(payload: IvHistoryPayload): FxVolProxy["iv30"] {
  const ranked = payload.stats?.iv30;
  const rankedChoice = ranked && Number.isFinite(ranked.value) && ranked.value > 0
    ? { value: ranked.value, date: ranked.date, method: ranked.method }
    : null;
  const newestRow = [...payload.series ?? []].reverse().find((point) => usableAtm(point.iv30));
  const seriesChoice = newestRow
    ? { value: newestRow.iv30!, date: newestRow.sessionDate, method: newestRow.method }
    : null;
  if (rankedChoice && seriesChoice) {
    return seriesChoice.date > rankedChoice.date ? seriesChoice : rankedChoice;
  }
  return rankedChoice ?? seriesChoice;
}

/** The fund's spot for its chains: the newest stored reading's. */
function proxySpot(payload: IvHistoryPayload): number | null {
  if (payload.latest?.spot && payload.latest.spot > 0) return payload.latest.spot;
  return [...payload.series ?? []].reverse().find((point) => point.spot != null && point.spot > 0)?.spot ?? null;
}

/** How many expiries read price an ATM IV that is not stale or failed. */
function usableExpiries(surface: SurfaceSnapshot): FxVolProxy["expiries"] {
  if (!surface.expiries.length) return null;
  return { usable: surface.expiries.filter((expiry) => usableAtm(expiry.atmIV) && !expiry.stale && !expiry.error).length,
    read: surface.expiries.length };
}

/** Null for a symbol that is no FX pair or currency future, or a pair no single fund stands in for. */
export async function loadFxVolProxy(
  request: { symbol: string; exchange?: string; signal?: AbortSignal; preloadCatalogue?: boolean },
  dependencies: FxVolProxyDependencies = { iv: apiClient, surface: createSurfaceDependencies() },
): Promise<FxVolProxy | null> {
  const pair = fxVolatilityPair(request.symbol, request.exchange);
  const fund = pair ? fxVolatilityProxyFund(pair) : null;
  if (!pair || !fund) return null;
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const instrument = { symbol: fund };
  const catalogue = request.preloadCatalogue ? Promise.resolve().then(() => dependencies.surface.loadOptions({ instrument }))
    .then((entry) => () => entry, (error: unknown) => () => { throw error; }) : null;
  let payload: IvHistoryPayload;
  try {
    payload = await loadIvHistory(fund, { signal: request.signal, days: 40 }, dependencies.iv);
  } catch (error) {
    if (request.signal?.aborted) throw abortError(CANCELLED);
    return { pair, fund, iv30: null, expiries: null, error: `${fund} IV history: ${errorMessage(error)}` };
  }
  let iv30 = proxyIv30(payload);
  const today = new Date(dependencies.surface.now?.() ?? Date.now()).toISOString().slice(0, 10);
  if (!iv30 || staleness(iv30.date, today).stale) {
    const surfaceAtm = await loadLatestCloseSurfaceAtmIv(fund, { targetDays: 30, today, signal: request.signal, api: dependencies.iv });
    if (surfaceAtm && (!iv30 || surfaceAtm.sessionDate > iv30.date)) {
      iv30 = { value: surfaceAtm.value, date: surfaceAtm.sessionDate, method: "close-surface" };
    }
  }
  const spot = proxySpot(payload);
  let expiries: FxVolProxy["expiries"] = null;
  let error: string | null = null;
  if (spot != null) {
    try {
      const surface: SurfaceLoaderDependencies = catalogue ? {
        ...dependencies.surface,
        loadOptions: (query, options) => (
          query.expirationDate == null ? catalogue.then((read) => read()) : dependencies.surface.loadOptions(query, options)
        ),
      } : dependencies.surface;
      expiries = usableExpiries(await loadVolatilitySurface({ instrument, spot, signal: request.signal }, surface));
    } catch (failure) {
      if (request.signal?.aborted) throw abortError(CANCELLED);
      error = `${fund} options: ${errorMessage(failure)}`;
    }
  }
  return { pair, fund, iv30, expiries, error: error ?? (iv30 ? null : `${fund} has no IV30 yet`) };
}

/** The day of a bar, UTC. */
const barDay = (point: PricePoint) => new Date(point.date).toISOString().slice(0, 10);

export interface FxProxyReading {
  /** The pair's close-to-close HV20 on the proxy's IV30 close; null when the IV30 is stale or missing. */
  hv20: number | null;
  /** IV30 less that HV20; null when HV20 is unavailable or an unadjusted continuous-futures window withholds the spread. */
  spread: number | null;
  /**
   * The IV30 is over 5 of the fund's sessions behind the pair's last bar, as HIVG
   * counts a stale reading: FXB's IV30 of 18 May beside a November cone.
   */
  stale: boolean;
  /** What a stale IV30 or unadjusted continuous-futures window says. */
  note: string | null;
  /**
   * Basis of `hv20` on a continuous future: `"roll-adjusted"` when roll coverage spans
   * the full 20-bar window, `"unadjusted"` when bars lack roll coverage across the window
   * (so `spread` is withheld), or `null` for spot pairs.
   */
  hvBasis: "roll-adjusted" | "unadjusted" | null;
}

export interface FxProxyRollAdjustment {
  symbol?: string;
  adjustedFrom?: string | null;
}

/**
 * The proxy's IV30 read against the pair: its age against the pair's last bar
 * (stale over 5 sessions, iv-history's `staleness`), and while it is current,
 * the pair's 20-bar realized volatility on the IV30's close and the IV30 less
 * it, HIVG's IV30 - HV20 with the fund's IV against the pair's own moves.
 * Close to close, whatever the pane's estimator, as HIVG reads it, and over
 * the pair's year (`instrument`: 260 bars for USDJPY=X, 252 for 6J=F). A stale
 * IV30 is no reading of the pair now: IV30 - HV20 is left out. On a continuous
 * future, IV30 - HV20 is shown only when roll adjustment actually covers the
 * full 20-bar return window.
 */
export function fxProxyIvLessRv(
  proxy: FxVolProxy | null,
  history: readonly PricePoint[],
  instrument: BarsPerYearInstrument = {},
  rollAdjustment?: FxProxyRollAdjustment,
): FxProxyReading {
  const continuousSymbol = rollAdjustment?.symbol && isContinuousFuture(rollAdjustment.symbol)
    ? rollAdjustment.symbol.trim().toUpperCase() : null;
  if (!proxy?.iv30) return { hv20: null, spread: null, stale: false, note: null, hvBasis: null };
  const through = proxy.iv30.date;
  const lastBar = history.length ? history.map(barDay).sort().at(-1)! : null;
  if (staleness(through, lastBar).stale) {
    const what = proxy.iv30.method === "close-surface" ? "close-surface ATM IV" : "IV30";
    return { hv20: null, spread: null, stale: true, note: `${proxy.fund} has no ${what} since ${through}`, hvBasis: null };
  }
  const upTo = history
    .filter((point) => barDay(point) <= through)
    .sort((left, right) => barDay(left).localeCompare(barDay(right)));
  const hv20 = upTo.length ? realizedVolatilityResult(upTo, 20, "close-to-close", instrument).value : null;
  if (!continuousSymbol) {
    return { hv20, spread: hv20 == null ? null : proxy.iv30.value - hv20, stale: false, note: null, hvBasis: null };
  }
  // 20 daily log returns span 21 bars; every bar from windowStart through the latest must have roll coverage.
  const windowStart = upTo.length >= 21 ? barDay(upTo[upTo.length - 21]!) : null;
  const adjustedFrom = rollAdjustment?.adjustedFrom ?? null;
  const windowAdjusted = hv20 != null && windowStart != null && adjustedFrom != null && adjustedFrom <= windowStart;
  if (windowAdjusted) {
    return { hv20, spread: proxy.iv30.value - hv20, stale: false, note: null, hvBasis: "roll-adjusted" };
  }
  const spreadWhat = proxy.iv30.method === "close-surface" ? "ATM IV - HV20" : "IV30 - HV20";
  return {
    hv20,
    spread: null,
    stale: false,
    note: hv20 != null ? `${continuousSymbol} HV20 is unadjusted across rolls (no contract coverage for the 20-bar window); ${spreadWhat} withheld` : null,
    hvBasis: hv20 != null ? "unadjusted" : null,
  };
}

/**
 * The fund's chain as its cell says it: how many of its expiries price an ATM
 * IV (`2 of 4`), and outside the options session with none priced, when
 * options reopen (`reopen`). Null when its chains could not be read.
 */
export function fxProxyChain(proxy: Pick<FxVolProxy, "expiries">, now: number):
  { count: string; closed: boolean; reopen: { at: string | null; short: string | null } | null } | null {
  if (!proxy.expiries) return null;
  const reopen = proxy.expiries.usable === 0 ? usOptionsReopen(now) : null;
  return { count: `${proxy.expiries.usable} of ${proxy.expiries.read}`, closed: reopen != null, reopen };
}

/** The report's line for the chain: `2 of 4 expiries with ATM IV`, or outside the session when the surface fills at the open. */
export function fxProxyChainText(proxy: Pick<FxVolProxy, "expiries">, now: number): string {
  const chain = fxProxyChain(proxy, now);
  if (!chain) return MISSING_VALUE;
  if (!chain.reopen) return `${chain.count} expiries with ATM IV`;
  return chain.reopen.at ? `Surface fills at the open (${chain.reopen.at})` : "Options closed; surface fills at the open";
}

/** "FXY chain", the label the fund's chain reads under. */
export const fxProxyChainLabel = (proxy: Pick<FxVolProxy, "fund">) => `${proxy.fund} chain`;

/** "FXY IV30" for stored IV30, or "FXY ATM IV" when the stored close-surface slice stands in. */
export const fxProxyLabel = (proxy: Pick<FxVolProxy, "fund"> & Partial<Pick<FxVolProxy, "iv30">>) =>
  proxy.iv30?.method === "close-surface" ? `${proxy.fund} ATM IV` : `${proxy.fund} IV30`;
/** "IV30 - HV20" for stored IV30, or "ATM IV - HV20" when the stored close-surface slice stands in. */
export const fxProxySpreadLabel = (proxy: Partial<Pick<FxVolProxy, "iv30">>) =>
  proxy.iv30?.method === "close-surface" ? "ATM IV - HV20" : "IV30 - HV20";
/** What the proxy is, said once: "FXY options, a thin ETF proxy". */
export const fxProxyNote = (proxy: Pick<FxVolProxy, "fund">) => `${proxy.fund} options, a thin ETF proxy`;
