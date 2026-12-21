import { loadFuturesCurve } from "../../commodities/futures-curve/client";
import { apiClient } from "../../../../api-client";
import { createTtlCache } from "../../../../data/ttl-cache";
import { getSharedMarketDataCoordinator, MarketDataCoordinator, resolveEntryValue, savedCopyEntryAt } from "../../../../market-data/coordinator";
import type { InstrumentRef, OptionsRequest } from "../../../../market-data/request-types";
import type { QueryEntry } from "../../../../market-data/result-types";
import type { DataProvider } from "../../../../types/data-provider";
import type { OptionsChain, Quote } from "../../../../types/financials";
import { daysToExpiryFrom } from "../../shared/volatility";
import type { YieldPoint } from "../../macro/yield-curve/treasury-data";
import { eventExpiries } from "./events";
import {
  buildSurfaceExpiry, normalizeSurfaceSettings, pendingSurfaceExpiry, surfaceCalendarWarnings, withSurfaceTermSlopes,
  type SurfaceExpiry, type SurfaceFailure, type SurfaceSettings, type SurfaceSnapshot,
} from "./model";
import { abortable, abortError } from "../../../../utils/async-deadline";
import { errorMessage } from "../../../../utils/errors";
import { isOptionsChainEntryStale } from "../../shared/volatility/option-snapshot";
import { expiredExpiryText, findListedExpiry, isLiveOptionExpiry, liveOptionExpiries, optionExpiryVenue, unlistedExpiryText } from "../../../../utils/option-expiry";
import { isVixOptionUnderlying, optionChainValuationTime, optionModelSpot, vixOptionModelSpot } from "../options/model-spot";
import { logFailure } from "../../../../utils/log-failure";
import { listedCoinOptions } from "../../../../market-data/options-alternatives";

const DEFAULT_SURFACE_EXPIRY_LIMIT = 18;
/** Expiries read at a time from a source that takes them one by one. */
const SURFACE_LOAD_CONCURRENCY = 4;
/**
 * Expiries asked at once from a source that batches them (`batchesExpiries`): the API client sends one
 * listing's expiries asked in one moment in batch requests of six, side by side.
 */
const SURFACE_BATCHED_CONCURRENCY = 48;
/** Each kept expiry must be at least this much further out than the previous one. */
const SURFACE_TENOR_RATIO = 1.35;

/**
 * Daily and weekly listings are thinned geometrically so a bounded request spans
 * the term structure instead of the front month. Every expiry within the limit is
 * still loaded when the catalogue is short; a larger limit adds the skipped
 * expiries starting from the longest tenor.
 */
function selectSurfaceExpiries(catalogue: readonly number[], limit: number, now: number): number[] {
  const sorted = [...new Set(catalogue)].sort((a, b) => a - b);
  const kept: number[] = [];
  const skipped: number[] = [];
  let lastDays = 0;
  for (const expiration of sorted) {
    const days = daysToExpiryFrom(expiration, now);
    if (kept.length === 0 || days >= lastDays * SURFACE_TENOR_RATIO) {
      kept.push(expiration);
      lastDays = days;
    } else skipped.push(expiration);
  }
  return [...kept, ...skipped.reverse()].slice(0, Math.max(0, limit)).sort((a, b) => a - b);
}

export interface SurfaceLoaderDependencies {
  /** `current`: a stored copy past its freshness waits for its refresh rather than come back as it is. */
  loadOptions(request: OptionsRequest, options?: { forceRefresh?: boolean; batch?: boolean; current?: boolean }): Promise<QueryEntry<OptionsChain>>;
  loadVxCurve?: typeof loadFuturesCurve;
  loadYieldCurve(): Promise<YieldPoint[]>;
  /** Whether `loadOptions` reaches a source that batches expiries asked together; absent, four are read at a time. */
  batchesExpiries?(): boolean | Promise<boolean>;
  now?: () => number;
}

/** The pane and headless path both use the existing coordinator's option-chain loader. */
export function createSurfaceDependencies(
  marketData?: DataProvider,
  cloudApi: { getCloudYieldCurve(): Promise<YieldPoint[]> } = apiClient,
): SurfaceLoaderDependencies {
  const coordinator = marketData ? new MarketDataCoordinator(marketData) : getSharedMarketDataCoordinator();
  return {
    loadOptions: (request, options) => coordinator
      ? coordinator.loadOptions(request, options)
      : Promise.reject(new Error("Market data coordinator unavailable")),
    batchesExpiries: () => coordinator?.batchesOptions() ?? false,
    loadVxCurve: loadFuturesCurve,
    loadYieldCurve: () => cloudApi.getCloudYieldCurve(),
  };
}

/** The Treasury curve is published daily; repeated live reloads read it once per window. */
const TREASURY_CURVE_REUSE_MS = 30 * 60_000;

/** Dependencies whose Treasury curve is loaded once and reused for `reuseMs`, shared by concurrent callers. */
export function withReusedYieldCurve(
  dependencies: SurfaceLoaderDependencies,
  reuseMs = TREASURY_CURVE_REUSE_MS,
): SurfaceLoaderDependencies {
  const curves = createTtlCache<YieldPoint[]>({ ttlMs: reuseMs });
  return { ...dependencies, loadYieldCurve: () => curves.load("curve", () => dependencies.loadYieldCurve()) };
}

export interface SurfaceLoadRequest {
  instrument: InstrumentRef;
  spot: number;
  spotAsOf?: string | number | null;
  /**
   * The underlying's quote, to read the spot from as OMON reads it (`optionModelSpot`): a chain from a
   * closed session is priced at that session's official close, which the quote carries, so the same chain gives the same surface whatever trades before the next open.
   */
  quote?: Quote | null;
  settings?: Partial<SurfaceSettings>;
  limit?: number;
  /** Listed expiries required by a selection, added to the representative sample. */
  requiredExpiries?: readonly number[];
  /**
   * Scheduled release days (New York dates): the listed expiries either side
   * of each are added to the sample, so the term structure has both sides of
   * the next FOMC and CPI whatever the limit thins.
   */
  eventDates?: readonly string[];
  /** Load exactly these listed expiries instead of a representative sample. */
  expiries?: readonly number[];
  signal?: AbortSignal;
  onSnapshot?: (snapshot: SurfaceSnapshot) => void;
  forceRefresh?: boolean;
}

const CANCELLED = "Surface load was cancelled";

/** A chain kept from an earlier load because asking again could not get through: a saved copy, not an error. */
function savedCopyEntry(entry: QueryEntry<OptionsChain> | undefined): entry is QueryEntry<OptionsChain> {
  return savedCopyEntryAt(entry) != null;
}

/**
 * Publishes immutable partial snapshots as each expiry completes. Cancellation
 * stops queued work and emissions, but does not abort a shared OMON request.
 * Increasing limit reuses the same coordinator keys for already-loaded expiries.
 */
export async function loadVolatilitySurface(
  request: SurfaceLoadRequest,
  dependencies: SurfaceLoaderDependencies = createSurfaceDependencies(),
): Promise<SurfaceSnapshot> {
  const now = dependencies.now?.() ?? Date.now();
  const settings = normalizeSurfaceSettings(request.settings);
  const limit = Number.isFinite(request.limit) ? Math.max(1, Math.floor(request.limit!)) : DEFAULT_SURFACE_EXPIRY_LIMIT;
  const symbol = request.instrument.symbol.trim().toUpperCase();
  // A coin's options (Deribit's) are priced at the venue's own rate, 0: the Treasury curve is not read for them,
  // and a chain that does not state the rate is read at 0, so its fit (and an IV alert on it) still reads.
  const vxRead = isVixOptionUnderlying(symbol)
    ? dependencies.loadVxCurve?.("VX", request.forceRefresh).catch(logFailure("vol-surface.client", "Read VX curve failed", null)) : null;
  let vx: Awaited<typeof vxRead>;
  const venueRated = listedCoinOptions(symbol) != null;
  const entries = new Map<number, QueryEntry<OptionsChain>>();
  const errors = new Map<number, string>();
  const models = new Map<number, { entry: QueryEntry<OptionsChain>; curve: readonly YieldPoint[]; value: SurfaceExpiry }>();
  let catalogue: number[] = [];
  let selected: number[] = [];
  let curve: YieldPoint[] = [];
  let curvePending = true;
  let cataloguePending = true;
  let catalogueError: string | null = null;
  let spotError: string | null = null;
  let catalogueReason: string | undefined;
  let requiredFailures: SurfaceFailure[] = [];
  let catalogueExpiration: number | null = null;
  let treasuryError: string | null = null;
  // When the catalogue chain was saved, when it is a saved copy.
  let catalogueSavedAt: number | null = null;
  let finished = false;
  let spot = request.spot;
  let spotAsOf = request.spotAsOf ?? null;
  let spotBasis: SurfaceSnapshot["spotBasis"] = null;
  const checkAbort = () => { if (request.signal?.aborted) throw abortError(CANCELLED); };
  const snapshot = (): SurfaceSnapshot => {
    const failures: SurfaceFailure[] = [];
    if (catalogueError) failures.push({ expiration: null, message: catalogueError, ...catalogueReason ? { reasonCode: catalogueReason } : {} });
    if (spotError) failures.push({ expiration: null, message: spotError });
    failures.push(...requiredFailures);
    if (treasuryError) failures.push({ expiration: null, message: treasuryError });
    const savedAts = catalogueSavedAt != null ? [catalogueSavedAt] : [];
    const projected = selected.map((expiration) => {
      const entry = entries.get(expiration);
      const saved = !errors.has(expiration) && savedCopyEntry(entry);
      if (saved) savedAts.push(entry.fetchedAt!);
      const error = errors.get(expiration) ?? (saved ? null : entry?.error?.message ?? null);
      if (error) failures.push({ expiration, message: error });
      const chain = entry ? resolveEntryValue(entry) : null;
      if (!entry || !chain) {
        const empty = pendingSurfaceExpiry(expiration, now);
        if (entry || error) { empty.state = "error"; empty.error = error ?? "Options chain unavailable"; }
        return empty;
      }
      const cached = models.get(expiration);
      if (cached?.entry === entry && cached.curve === curve) return cached.value;
      const rated = venueRated && !Number.isFinite(chain.rate) ? { ...chain, rate: 0 } : chain;
      const stale = isOptionsChainEntryStale(entry, rated, now, request.instrument.exchange, {
        symbol: request.instrument.symbol,
        exchange: request.instrument.exchange,
        instrumentType: request.quote?.instrumentType,
      });
      const future = vx ? vixOptionModelSpot(null, expiration, vx,
        optionChainValuationTime(chain, now, request.instrument.exchange, { symbol })) : null;
      const value = buildSurfaceExpiry({ chain: rated, expiration, spot, curve, settings, now, vxPrice: future?.price,
        source: entry.source, stale, error });
      models.set(expiration, { entry, curve, value });
      return value;
    });
    const expiries = withSurfaceTermSlopes(projected);
    const loaded = selected.filter((expiration) => entries.has(expiration) || errors.has(expiration)).length;
    const failed = failures.filter((failure) => failure.expiration != null).length;
    const ready = expiries.some((expiry) => expiry.fit != null);
    const pending = cataloguePending || curvePending || loaded < selected.length;
    const phase = pending && !finished ? (loaded > 0 ? "partial" : "loading")
      : failures.length > 0 ? (ready ? "partial" : "error") : "ready";
    const dates = [...new Set(expiries.flatMap((expiry) => expiry.rateAsOf))];
    return {
      symbol, spot, spotAsOf, ...spotBasis ? { spotBasis } : {}, phase, settings, catalogue: [...catalogue],
      requested: selected.length, loaded, failed, expiries, failures,
      warnings: [...new Set([...expiries.flatMap((expiry) => expiry.warnings), ...surfaceCalendarWarnings(expiries)])],
      rateAsOf: dates.length === 1 ? dates[0]! : null, fetchedAt: now,
      ...savedAts.length ? { savedAt: Math.min(...savedAts) } : {},
    };
  };
  const publish = () => {
    if (!request.signal?.aborted) request.onSnapshot?.(snapshot());
  };
  checkAbort();
  publish();
  // Asked while the catalogue loads, so it costs the expiries no wait.
  const batched = Promise.resolve().then(() => dependencies.batchesExpiries?.()).then((answer) => answer === true, logFailure("vol-surface.client", "Read expiry batching support failed", false));
  if (venueRated) curvePending = false;
  const treasury = venueRated ? Promise.resolve()
    : Promise.resolve().then(() => dependencies.loadYieldCurve()).then((value) => {
      if (request.signal?.aborted) return;
      curve = value;
    }).catch((error) => { treasuryError = `Treasury: ${errorMessage(error)}`; }).finally(() => {
      curvePending = false;
      publish();
    });

  // Expiries close on the listing's clock: a coin's options (Deribit) settle at 08:00 UTC on any day.
  const expiryVenue = optionExpiryVenue(request.instrument.symbol, request.instrument.exchange);
  try {
    const [initial, matched] = await abortable(Promise.all([dependencies.loadOptions({ instrument: request.instrument },
      { forceRefresh: request.expiries ? false : request.forceRefresh }), vxRead]), request.signal, CANCELLED);
    vx = matched;
    checkAbort();
    const chain = resolveEntryValue(initial);
    // Every expiry is valued at one spot, read against the catalogue chain's time before any expiry is fitted.
    const sessionInstrument = request.quote ? {
      symbol: request.instrument.symbol,
      exchange: request.instrument.exchange ?? request.quote.listingExchangeName ?? request.quote.exchangeName,
      instrumentType: request.quote.instrumentType,
    } : undefined;
    const modelSpot = request.quote ? optionModelSpot(request.quote, chain, now, request.instrument.exchange, sessionInstrument) : null;
    if (modelSpot) {
      spot = modelSpot.price;
      spotAsOf = modelSpot.observedAt;
      spotBasis = { basis: modelSpot.basis === "close" ? "close" : "last", session: modelSpot.session,
        sessionDate: modelSpot.basis === "close" ? modelSpot.sessionDate ?? request.quote!.regularCloseSessionDate ?? null : null };
    } else if (request.quote) {
      // Outside the US options session, optionModelSpot returns null rather than applying an extended-hours print.
      spot = Number.NaN;
      spotBasis = null;
      spotError = "US options are closed and no matching session close is available; extended-hours print not substituted";
    }
    const initialContracts = chain ? [...chain.calls, ...chain.puts] : [];
    const representedExpiry = initialContracts[0]?.expiration;
    if (representedExpiry != null && initialContracts.every((contract) => contract.expiration === representedExpiry)
      && chain?.expirationDates.includes(representedExpiry)) catalogueExpiration = representedExpiry;
    // A saved catalogue lists the expiries it listed then; the report says when it was saved.
    catalogueSavedAt = savedCopyEntry(initial) ? initial.fetchedAt : null;
    catalogueError = catalogueSavedAt != null ? null : initial.error?.message ?? null;
    catalogueReason = catalogueSavedAt != null ? undefined : initial.error?.reasonCode;
    if (!chain) catalogueError ??= "Options expiry catalogue unavailable";
    catalogue = liveOptionExpiries(chain?.expirationDates ?? [], now, expiryVenue);
    // A typed date is that day's UTC midnight; the catalogue's stamp for the
    // same expiry is matched by calendar date, as OMON matches it.
    const required = [...new Set([...(request.requiredExpiries ?? []), ...(request.expiries ?? [])]
      .filter((expiration) => Number.isFinite(expiration) && expiration > 0)
      .map((expiration) => findListedExpiry(expiration, catalogue) ?? expiration))];
    const listed = new Set(catalogue);
    selected = [...new Set([...request.expiries ? [] : selectSurfaceExpiries(catalogue, limit, now),
      ...request.expiries ? [] : eventExpiries(catalogue, (request.eventDates ?? []).map((date) => ({ date }))),
      ...required.filter((expiration) => listed.has(expiration))])].sort((a, b) => a - b);
    // An expiry whose last session has closed is named as expired, with the nearest live one to pick.
    requiredFailures = required.filter((expiration) => !listed.has(expiration)).map((expiration) => ({
      expiration, message: isLiveOptionExpiry(expiration, now, expiryVenue) ? unlistedExpiryText(expiration, catalogue)
        : expiredExpiryText(expiration, catalogue, now, { exchange: expiryVenue }),
    }));
    if (chain && catalogue.length === 0) catalogueError ??= "No unexpired option expiries available";
  } catch (error) {
    if (request.signal?.aborted) throw abortError(CANCELLED);
    catalogueError = errorMessage(error);
    catalogueReason = undefined;
  } finally {
    cataloguePending = false;
    publish();
  }

  // A source that takes expiries one by one is asked four at a time, and a cancelled load asks for no more.
  const batch = await abortable(batched, request.signal, CANCELLED);
  const concurrency = batch ? SURFACE_BATCHED_CONCURRENCY : SURFACE_LOAD_CONCURRENCY;
  let next = 0;
  const worker = async () => {
    while (!request.signal?.aborted && next < selected.length) {
      const expiration = selected[next++]!;
      try {
        // The catalogue response already refreshed its own slice, unless it came from cache.
        const entry = await dependencies.loadOptions({ instrument: request.instrument, expirationDate: expiration },
          { forceRefresh: !!request.forceRefresh && (!!request.expiries || expiration !== catalogueExpiration), ...(batch ? { batch } : {}) });
        if (request.signal?.aborted) return;
        entries.set(expiration, entry);
        if (!resolveEntryValue(entry) && !entry.error) errors.set(expiration, "Options chain unavailable");
      } catch (error) {
        if (request.signal?.aborted) return;
        errors.set(expiration, errorMessage(error));
      }
      publish();
    }
  };
  await abortable(Promise.all([treasury, ...Array.from({ length: Math.min(concurrency, selected.length) }, worker)]), request.signal, CANCELLED);
  checkAbort();
  finished = true;
  const result = snapshot();
  request.onSnapshot?.(result);
  return result;
}
