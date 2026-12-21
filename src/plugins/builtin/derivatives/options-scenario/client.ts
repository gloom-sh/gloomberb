import { loadFuturesCurve } from "../../commodities/futures-curve/client";
import { apiClient } from "../../../../api-client";
import { entryFailedTransiently, getSharedMarketDataCoordinator, MarketDataCoordinator, resolveEntryValue } from "../../../../market-data/coordinator";
import type { InstrumentRef, OptionsRequest } from "../../../../market-data/request-types";
import type { QueryEntry } from "../../../../market-data/result-types";
import type { DataProvider } from "../../../../types/data-provider";
import type { CorporateActionsData, OptionsChain, Quote, TickerFinancials } from "../../../../types/financials";
import { canonicalExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { numberErrorMessage, readTypedNumber } from "../../../../utils/decimal-comma";
import {
  expiredExpiryText, expiryChoiceText, expiryDayLabel, expiryIsoDate, findListedExpiry, isLiveOptionExpiry, liveDefaultExpiry, liveOptionExpiries,
  missingExpiryText, nextLiveExpiry,
} from "../../../../utils/option-expiry";
import { surfaceTreasuryRate } from "../vol-surface/model";
import { loadLatestCloseSurfaceAtmIv, type CloseSurfaceAtmIv } from "../vol-surface/stored";
import type { ImpliedVolatilityApi } from "../iv-history/client";
import { daysToExpiryFrom, extractImpliedForward, optionDelta, optionMid, solveImpliedVolatility, valueOption } from "../../shared/volatility";
import type { YieldPoint } from "../../macro/yield-curve/treasury-data";
import { optionExpirationClose, parseLegs, scenarioCurrency, validatePosition, type ScenarioControls, type ScenarioLeg, type ScenarioPosition } from "./model";
import { loadModelDividendYield, type ModelDividendYield } from "../../../../market-data/model-dividend-yield";
import { atRegularSessionPrice } from "../../../../market-data/quotes/regular-session-valuation";
import { abortable, abortError } from "../../../../utils/async-deadline";
import { extendedSession, latestOptionSpot, modelSpotStamp, modelSpotStampVariants, isVixOptionUnderlying, optionChainValuationTime, optionModelSpot, vixOptionModelSpot, type OptionModelSpot } from "../options/model-spot";
import { isOptionsChainEntryStale } from "../../shared/volatility/option-snapshot";
import { isUsOptionsClosed } from "../../shared/volatility/live-session";
import { errorMessage } from "../../../../utils/errors";
import { optionsListingCoverageTitle } from "../../../../market-data/options-alternatives";
import { isTransientFailure } from "../../../../api-client/errors";
import { isTransientSourceFailure, serviceDidNotAnswerMessage } from "../../../../sources/provider-errors";
import { DATA_SERVICE_UNREACHABLE_MESSAGE, isNetworkFailure } from "../../../../utils/network-failure";
import { dateOptionError, dateOptionFormatsOr, readCalendarDate } from "../../../../utils/calendar-date";

export interface ScenarioMarketSnapshot {
  symbol: string;
  exchange?: string;
  spot: number | null;
  currency: string;
  asOf: number;
  chain: OptionsChain | null;
  expirationDates: number[];
  rate: number | null;
  dividendYield: number | null;
  /** Where `dividendYield` is from: the fundamentals, a distribution history with none paid, or one that stopped. Absent from older snapshots. */
  dividendYieldBasis?: ModelDividendYield["basis"] | null;
  /** The last distribution's ex-date of a dividend that stopped (basis `stopped`). */
  dividendLastPaid?: string | null;
  /** The last ex-date of a monthly payer's history that ends there, beside a stated yield (ModelDividendYield.historyEnds). */
  dividendHistoryEnds?: string | null;
  source: string | null;
  underlyingQuote: Quote | null;
  /** Unified model spot basis resolved with `optionModelSpot` (regular close when options are closed). */
  modelSpot?: OptionModelSpot | null;
  /** True when US listed options are outside their regular trading session at load time. */
  optionsClosed?: boolean;
  /** Latest stored close-surface ATM IV fallback when chain quotes yield no IV. */
  closeSurfaceAtm?: CloseSurfaceAtmIv | null;
  rateAsOf: string[];
  warnings: string[];
  /** Why the requested expiry has no chain, naming the listed dates nearest it. */
  missingExpiry?: string;
  /**
   * Why the chain read failed: the data service did not answer, with when to
   * ask again, or none is listed (`chainReadFailure`). Absent from older snapshots.
   */
  chainUnavailable?: string;
  /**
   * The chain read failed in a way asking again may get past (the service could not be reached, did not
   * answer, or asked to wait), so `chainUnavailable` is no word on whether a chain is listed.
   */
  chainRetry?: boolean;
}

export interface ScenarioLoaderDependencies {
  loadQuote(instrument: InstrumentRef, options?: { forceRefresh?: boolean }): Promise<QueryEntry<Quote>>;
  loadSnapshot(instrument: InstrumentRef, options?: { forceRefresh?: boolean }): Promise<QueryEntry<TickerFinancials>>;
  /**
   * `current`: the chain is valued, so a stored copy past its stale time is read again before it
   * answers, joining a refresh already running (`MarketDataCoordinator.loadOptions`).
   */
  loadOptions(request: OptionsRequest, options?: { forceRefresh?: boolean; current?: boolean }): Promise<QueryEntry<OptionsChain>>;
  loadVxCurve?: typeof loadFuturesCurve;
  loadYieldCurve(): Promise<YieldPoint[]>;
  /** The distribution history, read when the fundamentals state no dividend yield or a forward one that may have stopped. */
  loadCorporateActions?(instrument: InstrumentRef): Promise<CorporateActionsData | null>;
  /** Optional stored close-surface ATM IV fallback when quoted contracts lack solvable or provider IV. */
  loadCloseSurfaceAtm?(symbol: string, options?: { expiration?: number; today?: string; signal?: AbortSignal }): Promise<CloseSurfaceAtmIv | null>;
  now?: () => number;
}

export function createScenarioDependencies(
  marketData?: DataProvider,
  cloudApi: { getCloudYieldCurve(): Promise<YieldPoint[]>; impliedVolatility?: ImpliedVolatilityApi["impliedVolatility"] } = apiClient,
): ScenarioLoaderDependencies {
  const coordinator = marketData ? new MarketDataCoordinator(marketData) : getSharedMarketDataCoordinator();
  const unavailable = () => Promise.reject(new Error("Market data coordinator unavailable"));
  return {
    loadQuote: (instrument, options) => coordinator?.loadQuote(instrument, options) ?? unavailable(),
    loadSnapshot: (instrument, options) => coordinator?.loadSnapshot(instrument, options) ?? unavailable(),
    loadOptions: (request, options) => coordinator?.loadOptions(request, options) ?? unavailable(),
    loadVxCurve: loadFuturesCurve,
    loadYieldCurve: () => cloudApi.getCloudYieldCurve(),
    loadCorporateActions: (instrument) => coordinator?.loadCorporateActions(instrument) ?? unavailable(),
    ...(cloudApi.impliedVolatility ? {
      loadCloseSurfaceAtm: (symbol: string, options?: { expiration?: number; today?: string; signal?: AbortSignal }) =>
        loadLatestCloseSurfaceAtmIv(symbol, { ...options, api: cloudApi as ImpliedVolatilityApi }),
    } : {}),
  };
}

export interface ScenarioMarketRequest {
  instrument: InstrumentRef;
  expiration?: number;
  /** A typed position can use a different valuation tenor from the chain picker. */
  rateExpiration?: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const symbolMatches = (actual: string | undefined, expected: string) => actual?.trim().toUpperCase() === expected;
const CANCELLED = "Scenario load was cancelled";

/** Quotes, fundamentals and the selected chain fail independently. Missing inputs remain missing. */
export async function loadScenarioMarket(
  request: ScenarioMarketRequest,
  dependencies: ScenarioLoaderDependencies = createScenarioDependencies(),
): Promise<ScenarioMarketSnapshot> {
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const now = dependencies.now?.() ?? Date.now();
  const symbol = request.instrument.symbol.trim().toUpperCase();
  // A typed VIX leg needs its own chain timestamp as well as its own future.
  if (isVixOptionUnderlying(symbol) && request.rateExpiration != null) request = { ...request, expiration: request.rateExpiration };
  const options = { forceRefresh: request.forceRefresh };
  // A chain past its stale time is read again before it is valued, never stood in while the app reads it in the background.
  const chainOptions = { ...options, current: true };
  const warnings: string[] = [];
  const exchange = request.instrument.exchange;
  const coverageTitle = !request.instrument.instrument ? optionsListingCoverageTitle(symbol, exchange) : null;
  // An expiry whose last session has closed has no chain: the default one lists the live expiries to name instead.
  const expired = request.expiration != null && !isLiveOptionExpiry(request.expiration, now, exchange);
  const vix = isVixOptionUnderlying(symbol);
  const settled = await abortable(Promise.allSettled([
    dependencies.loadQuote(request.instrument, options),
    vix ? null : dependencies.loadSnapshot(request.instrument, options),
    coverageTitle ? null : dependencies.loadOptions({ instrument: request.instrument, expirationDate: expired ? undefined : request.expiration }, chainOptions),
    dependencies.loadYieldCurve(),
    vix ? dependencies.loadVxCurve?.("VX", request.forceRefresh) : null,
  ]), request.signal, CANCELLED);
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const [quoteResult, financialsResult, chainResult, curveResult, vxResult] = settled;
  const entry = <T>(result: PromiseSettledResult<QueryEntry<T> | null>, label: string): QueryEntry<T> | null => {
    if (result.status === "rejected") { warnings.push(`${label}: ${errorMessage(result.reason)}`); return null; }
    if (result.value?.error) warnings.push(`${label}: ${result.value.error.message}`);
    return result.value;
  };
  const quoteEntry = entry(quoteResult, "Underlying quote");
  const quote = quoteEntry ? resolveEntryValue(quoteEntry) : null;
  const quoteCurrent = quote != null && symbolMatches(quote.symbol, symbol) && positive(quote.price)
    && !quote.stale && !quoteEntry?.error && (quoteEntry?.staleAt == null || quoteEntry.staleAt > now);
  if (quote && !symbolMatches(quote.symbol, symbol)) warnings.push("Underlying quote does not match the requested ticker");
  else if (!quoteCurrent) warnings.push("Current underlying quote unavailable");
  const financialsEntry = entry(financialsResult, "Dividend yield");
  const financials = financialsEntry ? resolveEntryValue(financialsEntry) : null;
  const financialsSymbol = financials?.quote?.symbol ?? financials?.quoteMetadata?.symbol;
  const fundamentals = financials?.fundamentals;
  // Only a current yield stated for this symbol; reprice to the regular-session close when quoting outside
  // regular hours so dividend yield uses the same price basis as spot (DES, DVD, OMON).
  const rawStated = symbolMatches(financialsSymbol, symbol) && !fundamentals?.stale && !financialsEntry?.error
    ? fundamentals : null;
  const stated = rawStated
    ? atRegularSessionPrice({ quote: (quoteCurrent ? quote : financials?.quote) ?? undefined, fundamentals: rawStated }).fundamentals
    : null;
  const dividend = vix ? null : await loadModelDividendYield(stated, symbol,
    dependencies.loadCorporateActions ? () => dependencies.loadCorporateActions!(request.instrument) : null,
    { now, signal: request.signal }).catch((error: unknown) => {
    if (request.signal?.aborted) throw abortError(CANCELLED);
    throw error;
  });
  if (request.signal?.aborted) throw abortError(CANCELLED);
  if (!vix && !dividend) warnings.push("Dividend yield unavailable; supply an explicit assumption");
  let chainRejection: unknown = chainResult.status === "rejected" ? chainResult.reason ?? new Error("Options chain read failed") : undefined;
  let chainEntry = entry(chainResult, "Options chain");
  let chain = chainEntry ? resolveEntryValue(chainEntry) : null;
  if (chain && !symbolMatches(chain.underlyingSymbol, symbol)) {
    warnings.push("Options chain does not match the requested ticker"); chain = null;
  }
  const expirationDates = liveOptionExpiries(chain?.expirationDates ?? [], now, exchange);
  // A typed date is that day's UTC midnight; the chain's own stamp for the
  // expiry is matched by calendar date, as OMON matches it.
  const listedExpiration = request.expiration == null || expired ? undefined : findListedExpiry(request.expiration, expirationDates);
  const onExpiry = (value: OptionsChain, expiration: number) => [...value.calls, ...value.puts]
    .every((contract) => expiryIsoDate(contract.expiration) === expiryIsoDate(expiration));
  // A default chain on the expiry that lapsed at the last close gives way to the nearest live one.
  const liveDefault = request.expiration == null && chain ? liveDefaultExpiry(chain, now, exchange) : undefined;
  const reload = liveDefault ?? (chain && listedExpiration != null && listedExpiration !== request.expiration
    && !chain.calls.length && !chain.puts.length ? listedExpiration : undefined);
  if (reload != null) {
    // Or a source that keys chains by its exact stamp answered the midnight request empty.
    chainRejection = undefined;
    chainEntry = await abortable(dependencies.loadOptions({ instrument: request.instrument, expirationDate: reload }, chainOptions)
      .catch((error: unknown) => { warnings.push(`Options chain: ${errorMessage(error)}`); chainRejection = error ?? new Error("Options chain read failed"); return null; }), request.signal, CANCELLED);
    if (request.signal?.aborted) throw abortError(CANCELLED);
    if (chainEntry?.error) warnings.push(`Options chain: ${chainEntry.error.message}`);
    chain = chainEntry ? resolveEntryValue(chainEntry) : null;
  }
  let missingExpiry: string | undefined;
  if (expired && !coverageTitle) {
    missingExpiry = sentence(`expiry ${expiryIsoDate(request.expiration!)} for ${symbol} `
      + expiredExpiryText(request.expiration!, expirationDates, now, { exchange, flag: "expiration" }));
    warnings.push(missingExpiry); chain = null;
  } else if (chain && request.expiration != null && listedExpiration == null) {
    missingExpiry = sentence(missingExpiryText(request.expiration, expirationDates, symbol));
    warnings.push(missingExpiry); chain = null;
  } else if (liveDefault === null) {
    missingExpiry = `No live expiry listed for ${symbol}`;
    warnings.push(missingExpiry); chain = null;
  } else if (chain && (listedExpiration ?? liveDefault) != null && !onExpiry(chain, (listedExpiration ?? liveDefault)!)) {
    warnings.push("Selected expiration unavailable in the returned options chain"); chain = null;
  }
  // A read that failed says why: a service that did not answer is asked again, a chain none lists is not.
  const failure = !coverageTitle && !missingExpiry && (!chain || chainEntry?.error)
    // A chain that answered with no expiry lists none; only one that lists some is kept.
    ? chainReadFailure(symbol, exchange, chainRejection, chainEntry, chain != null && chain.expirationDates.length > 0) : undefined;
  const chainUnavailable = coverageTitle ?? failure?.text;
  if (chainUnavailable && chainUnavailable !== noChainListed(symbol, request.instrument.exchange)) {
    // The router's "No options provider available" of a read that timed out reads as no chain at all.
    for (let index = warnings.length - 1; index >= 0; index -= 1) if (warnings[index]!.startsWith("Options chain: ")) warnings.splice(index, 1);
    warnings.push(chainUnavailable);
  }
  const sessionInstrument = {
    symbol,
    exchange: request.instrument.exchange ?? quote?.listingExchangeName ?? quote?.exchangeName,
    instrumentType: quote?.instrumentType ?? financials?.quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType,
  };
  if (!chain) warnings.push(coverageTitle ?? "Options chain unavailable");
  else if (isOptionsChainEntryStale(chainEntry, chain, now, request.instrument.exchange, sessionInstrument)) warnings.push("Options chain is stale");
  const optionsClosed = isUsOptionsClosed(now, request.instrument.exchange, chain?.venue, sessionInstrument);
  let modelSpot = quoteCurrent ? optionModelSpot(quote, chain, now, request.instrument.exchange, sessionInstrument) : null;
  if (vix) {
    const expiry = request.rateExpiration ?? listedExpiration ?? chain?.calls[0]?.expiration ?? chain?.puts[0]?.expiration;
    modelSpot = vixOptionModelSpot(null, expiry ?? null, vxResult.status === "fulfilled" ? vxResult.value : null,
      optionChainValuationTime(chain, now, exchange, sessionInstrument));
    if (!modelSpot) warnings.push("No VX future matched to this expiry at the option quote time");
  }
  let spot: number | null = vix ? modelSpot?.price ?? null : modelSpot ? modelSpot.price : (quoteCurrent ? latestOptionSpot(quote!).price : null);
  // Outside the regular US options session, never silently substitute an extended-hours underlying print.
  if (!vix && optionsClosed && modelSpot?.basis !== "close" && (modelSpot?.session != null || (quoteCurrent && extendedSession(quote!) != null))) {
    modelSpot = null;
    spot = null;
    warnings.push("US options are closed and no regular-session close is available; extended-hours print not substituted");
  }
  const closedBasis = optionsClosed && modelSpot?.basis === "close";
  const asOf = closedBasis || modelSpot?.basis === "future" ? modelSpot!.valuationTime
    : optionsClosed ? (alignedOptionQuoteTime(chain, modelSpot) ?? (quoteCurrent && positive(quote!.lastUpdated) ? quote!.lastUpdated : now))
    : (quoteCurrent && positive(quote!.lastUpdated) ? quote!.lastUpdated : now);
  const rateExpiration = request.rateExpiration ?? listedExpiration ?? chain?.calls[0]?.expiration ?? chain?.puts[0]?.expiration ?? expirationDates[0];
  const curve = curveResult.status === "fulfilled" ? curveResult.value : [];
  if (curveResult.status === "rejected") warnings.push(`Treasury: ${errorMessage(curveResult.reason)}`);
  const rate = surfaceTreasuryRate(curve, rateExpiration == null ? NaN : daysToExpiryFrom(rateExpiration, asOf) / 365);
  warnings.push(...rate.warnings);
  // A currency does not go stale with its quote: the listing's quote, its snapshot, or its contracts name it.
  const currency = [symbolMatches(quote?.symbol, symbol) ? quote?.currency : undefined,
    symbolMatches(financialsSymbol, symbol) ? financials?.quote?.currency : undefined,
    chain?.calls[0]?.currency, chain?.puts[0]?.currency].find((value) => !!value?.trim())?.trim().toUpperCase() ?? "";
  // Load stored close-surface ATM IV only when at least one two-sided contract on the chain
  // lacks usable provider IV and cannot solve midpoint IV, so healthy chains make zero extra requests.
  const chainContracts = chain ? [...chain.calls, ...chain.puts] : [];
  const twoSidedContracts = chainContracts.filter((contract) => positive(contract.strike) && optionMid(contract) != null);
  let needsSurfaceFallback = false;
  if (dependencies.loadCloseSurfaceAtm && chain && twoSidedContracts.some((contract) => !usableVolatility(contract.impliedVolatility))) {
    if (spot != null && rate.rate != null) {
      const probePricing: StrategyPricing = {
        spot, asOf, rate: rate.rate, dividendYield: vix ? rate.rate : (dividend?.value ?? 0),
        closedBasis: modelSpot?.basis === "future" || optionsClosed || modelSpot?.basis === "close",
      };
      const quotedWithoutFallback = quoteStrategyChain(chain, spot, probePricing);
      needsSurfaceFallback = quotedWithoutFallback.calls.length + quotedWithoutFallback.puts.length < twoSidedContracts.length;
    } else {
      needsSurfaceFallback = true;
    }
  }
  const closeSurfaceAtm = needsSurfaceFallback
    ? await dependencies.loadCloseSurfaceAtm!(symbol, {
      expiration: rateExpiration,
      today: new Date(now).toISOString().slice(0, 10),
      signal: request.signal,
    }).catch(() => null)
    : null;
  if (request.signal?.aborted) throw abortError(CANCELLED);
  return {
    symbol, exchange: request.instrument.exchange, spot, currency,
    asOf,
    chain, expirationDates, rate: rate.rate, dividendYield: dividend?.value ?? null, dividendYieldBasis: dividend?.basis ?? null,
    ...(dividend?.basis === "stopped" ? { dividendLastPaid: dividend.lastPaid ?? null } : {}),
    ...(dividend?.historyEnds ? { dividendHistoryEnds: dividend.historyEnds } : {}),
    source: quoteCurrent ? quoteEntry?.source ?? quote!.providerId ?? null : null,
    underlyingQuote: quoteCurrent ? quote : null, modelSpot, optionsClosed,
    ...(closeSurfaceAtm ? { closeSurfaceAtm } : {}),
    rateAsOf: rate.asOf, warnings: [...new Set(warnings)],
    ...(missingExpiry ? { missingExpiry } : {}),
    ...(chainUnavailable ? { chainUnavailable } : {}),
    ...(failure?.retry ? { chainRetry: true } : {}),
  };
}

/**
 * Why a chain read that failed left no current chain: the data service could
 * not be reached or did not answer in time, which asking again may get past
 * and is said with that advice, or it answered with none it lists. `kept` is
 * a chain an earlier read left, which only a failure worth retrying explains.
 * `retry` marks a failure asking again may get past. Undefined when the read
 * did not fail.
 */
function chainReadFailure(
  symbol: string,
  exchange: string | undefined,
  rejection: unknown,
  entry: QueryEntry<OptionsChain> | null,
  kept: boolean,
): { text: string; retry: boolean } | undefined {
  if (rejection === undefined && !entry?.error) return undefined;
  const what = `the ${symbol} options chain`;
  const message = rejection !== undefined ? errorMessage(rejection) : entry!.error!.message;
  if (isNetworkFailure(rejection) || message === DATA_SERVICE_UNREACHABLE_MESSAGE || isNetworkFailure(message)) {
    return { text: `${DATA_SERVICE_UNREACHABLE_MESSAGE} for ${what}. Try again in a moment.`, retry: true };
  }
  // A rate limit, or a read the service failed twice, already says when to ask again.
  if (/\btry again\b/i.test(message)) return { text: message, retry: true };
  const transient = rejection !== undefined ? isTransientFailure(rejection) || isTransientSourceFailure(rejection) : entryFailedTransiently(entry);
  if (transient) return { text: serviceDidNotAnswerMessage(what), retry: true };
  return kept ? undefined : { text: noChainListed(symbol, exchange), retry: false };
}

/**
 * What a read that found no chain says: none is listed, or for a listing on a
 * venue abroad that lists options (0700 on HKEX), that Gloom does not serve
 * them, never that none is listed.
 */
function noChainListed(symbol: string, exchange: string | undefined): string {
  return optionsListingCoverageTitle(symbol, exchange) ?? `No options chain is listed for ${symbol}.`;
}

/** What a strategy seed says when the market holds no current chain to seed it from. */
function seedChainError(market: Pick<ScenarioMarketSnapshot, "missingExpiry" | "chainUnavailable"> | null | undefined): Error {
  return new Error(market?.missingExpiry ?? market?.chainUnavailable ?? "A current options chain is required to seed a strategy");
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const cents = (value: number) => value.toFixed(2);

/**
 * What the scenario's spot is, in words, for the labels that name it: `typed`
 * for a what-if, `implied by option quotes` for a seeded strategy whose quote
 * mids imply another spot than the last print, else the last price and its
 * session (`pre-market`, `after hours`), or `input` without a market.
 */
export function scenarioSpotBasis(
  settings: Record<string, unknown>,
  position: Pick<ScenarioPosition, "spot" | "legs">,
  market: Pick<ScenarioMarketSnapshot, "spot" | "underlyingQuote" | "modelSpot" | "optionsClosed"> | null | undefined,
): string {
  if (supplied(settings.spot) && !(market?.modelSpot?.basis === "future" && settings.seedLeg)) return "typed";
  const marketSpot = market?.spot;
  if (marketSpot == null) return "input";
  if (market?.modelSpot?.basis === "future") {
    return position.legs.every((leg) => expiryIsoDate(leg.expiration) === market.modelSpot?.futureExpiry)
      ? `${market.modelSpot.futureSymbol} future` : "input";
  }
  if (market?.modelSpot?.basis === "close") return "regular close";
  if (market?.optionsClosed) return "last price";
  if (position.legs.some((leg) => leg.volatilitySource === "mid") && cents(marketSpot) !== cents(position.spot)) return "implied by option quotes";
  return (market?.underlyingQuote ? extendedSession(market.underlyingQuote) : null) ?? "last price";
}

const EXTENDED_BASES: readonly string[] = ["pre-market", "after hours", "overnight"];

/**
 * A spot basis as the pane and report name it: regular close or an extended-session
 * print carries its date/time, stamped as every options pane stamps its spot
 * (`modelSpotStamp`); any other basis as it is.
 */
export function scenarioSpotStamp(basis: string, observedAt: number): string {
  if (basis === "regular close") {
    const stamped = modelSpotStamp({ basis: "close", session: null, observedAt });
    return stamped ? `regular ${stamped}` : basis;
  }
  if (!EXTENDED_BASES.includes(basis)) return basis;
  return modelSpotStamp({ basis: "last", session: basis as OptionModelSpot["session"], observedAt }) ?? basis;
}

/** That stamp's shorter forms, longest first (`modelSpotStampVariants`). */
export function scenarioSpotStampVariants(basis: string, observedAt: number): string[] {
  if (basis === "regular close") return ["regular close", "close"];
  if (!EXTENDED_BASES.includes(basis)) return [];
  return modelSpotStampVariants({ basis: "last", session: basis as OptionModelSpot["session"], observedAt });
}

function supplied(value: unknown): boolean { return value != null && value !== ""; }

/** A position typed whole: its legs and the spot, rate and dividend yield they are valued at, so no market data is read. */
export function suppliedScenarioInputs(settings: Record<string, unknown>): boolean {
  return !!settings.legs && ["spot", "rate", "dividendYield"].every((key) => supplied(settings[key]));
}

function numericSetting(settings: Record<string, unknown>, key: string): number | undefined {
  const value = settings[key];
  if (!supplied(value)) return undefined;
  const number = typeof value === "number" ? value : readTypedNumber(value, key);
  if (!Number.isFinite(number)) throw new Error(numberErrorMessage(`${key} must be a finite number, e.g. 1.5`, value));
  return number;
}

/** Dates are explicit UTC ISO timestamps or UTC calendar dates, written as a date option takes them. Milliseconds are accepted in persisted state. */
function dateSetting(settings: Record<string, unknown>, key: string): number | undefined {
  const value = settings[key];
  if (!supplied(value)) return undefined;
  if (typeof value === "number" && positive(value) && Number.isFinite(new Date(value).getTime())) return value;
  const day = typeof value === "string" ? readCalendarDate(value) : null;
  if (day) return Date.parse(`${day}T00:00:00Z`);
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z)?$/.test(value)) {
    throw new Error(dateOptionError(String(value), key === "asOf" ? "--as-of" : `--${key}`, {
      subject: key === "asOf" ? "a valuation date" : "a scenario date", formats: dateOptionFormatsOr("an ISO timestamp ending in Z"),
    }));
  }
  const date = Date.parse(value);
  if (!positive(date) || new Date(date).toISOString().slice(0, 10) !== value.slice(0, 10)) throw new Error(`${key} is not a valid date`);
  return date;
}

/** Pane settings and CLI flags use percentage units; all model fields use decimals. */
export function scenarioPositionFromSettings(
  settings: Record<string, unknown>, market?: ScenarioMarketSnapshot | null,
): ScenarioPosition | null {
  const target = parsePublicTickerKey(String(settings.symbol ?? market?.symbol ?? ""));
  const symbol = target.symbol;
  const exchange = target.exchange ?? (typeof settings.exchange === "string" ? canonicalExchange(settings.exchange) : undefined);
  const exchangeMismatch = (other: string | undefined) => !!exchange && !!other && canonicalExchange(other) !== canonicalExchange(exchange);
  if (settings.seedPosition && typeof settings.seedPosition === "object") {
    const seed = settings.seedPosition as ScenarioPosition;
    const error = validatePosition(seed);
    if (error) throw new Error(error);
    const seeded = parsePublicTickerKey(seed.symbol);
    if (seeded.symbol !== symbol || exchangeMismatch(seeded.exchange ?? seed.exchange)) throw new Error("Saved position does not match the requested ticker");
    return { ...seed, symbol, exchange: exchange ?? seeded.exchange ?? seed.exchange, legs: seed.legs.map((leg) => ({ ...leg })) };
  }
  if (market && (market.symbol !== symbol || exchangeMismatch(market.exchange))) throw new Error("Market snapshot does not match the requested ticker");
  const whatIfSpot = numericSetting(settings, "spot");
  let spot = whatIfSpot ?? market?.spot;
  const rateValue = numericSetting(settings, "rate");
  const dividendValue = numericSetting(settings, "dividendYield");
  const rate = rateValue == null ? market?.rate : rateValue / 100;
  // Black-76 in the shared spot pricer. Carry must follow even a typed rate override.
  const vix = isVixOptionUnderlying(symbol);
  const dividendYield = vix ? rate : dividendValue == null ? market?.dividendYield : dividendValue / 100;
  const legText = typeof settings.legs === "string" ? settings.legs : "";
  let legs = legText.trim() ? parseLegs(legText) : [];
  const strike = numericSetting(settings, "strike");
  if (strike != null && !(strike > 0)) throw new Error("strike must be positive");
  if (strike != null && !supplied(settings.strategy)) throw new Error("strike picks the strike of --strategy; add --strategy put, csp, vertical or straddle");
  const delta = putDeltaSetting(settings);
  if (delta != null && strike != null) throw new Error("delta and strike each pick the put; give one of them");
  const collarStrikes = { put: numericSetting(settings, "putStrike"), call: numericSetting(settings, "callStrike") };
  if ((collarStrikes.put != null || collarStrikes.call != null) && settings.strategy !== "collar") {
    throw new Error("put-strike and call-strike pick a collar's strikes; add --strategy collar");
  }
  if (settings.strategy === "collar" && strike != null) throw new Error("A collar has two strikes; use --put-strike and --call-strike");
  for (const [side, value] of Object.entries(collarStrikes)) {
    if (value != null && !(value > 0)) throw new Error(`${side}-strike must be positive`);
  }
  if (collarStrikes.put != null && collarStrikes.call != null && collarStrikes.put >= collarStrikes.call) {
    throw new Error("A collar's put strike must be below its call strike");
  }
  const shares = sharesSetting(settings);
  let optionQuotesAt: number | null | undefined;
  let unhedgedShares: number | undefined;
  let stockOnlyExpiry: number | undefined;
  let currency = scenarioCurrency(settings.currency, market?.currency, exchange ?? market?.exchange);
  // Typed legs buy the shares at the position's spot, a typed --spot when given. A seed buys them where its
  // quotes put the spot, else at the market's, and a typed --spot stays a what-if from there.
  let shareEntry: number | null | undefined;
  if (!legs.length && supplied(settings.strategy)) {
    if (!isScenarioStrategy(settings.strategy)) throw new Error("strategy must be vertical, straddle, put, csp or collar");
    if (!market?.chain || market.warnings.includes("Options chain is stale")) throw seedChainError(market);
    if (vix && market.modelSpot?.basis !== "future") throw new Error("No matching VX future for this expiry at the option quote time");
    if (spot == null) throw new Error("A current underlying price or explicit --spot is required");
    // Leg IVs are solved at the market's own spot and time, never at a what-if override.
    const pricing = market.spot != null && rate != null
      ? { spot: market.spot, asOf: market.asOf, rate, dividendYield: dividendYield ?? 0, closedBasis: isClosedOptionsSnapshot(market) }
      : null;
    if (delta != null && !pricing) throw new Error("Choosing the put by delta needs the Treasury rate; supply --rate, or pick it with --strike");
    const seeded = scenarioStrategyLegs(market.chain, spot, settings.strategy, pricing, strike, collarStrikes, delta,
      unusableChainText(market, exchange), market.closeSurfaceAtm);
    legs = seeded.legs;
    currency = seedCurrency(market.chain, legs, market.currency, exchange ?? market.exchange, settings.currency);
    optionQuotesAt = alignedOptionQuoteTime(market.chain, market.modelSpot);
    if (shares && (settings.strategy === "collar" || settings.strategy === "put")) {
      const multiplier = legs[0]!.multiplier;
      const contracts = Math.floor(Math.abs(shares) / multiplier);
      unhedgedShares = Math.abs(shares) % multiplier;
      if (contracts) legs = legs.map((leg) => ({ ...leg, quantity: leg.quantity * contracts }));
      else {
        stockOnlyExpiry = optionExpirationClose(legs[0]!.expiration);
        legs = [];
      }
    }
    shareEntry = market.spot;
    // Mids priced off the parity forward are worth their cost only at the spot
    // that forward implies on the scenario's own rate and dividend yield. The
    // last print can sit away from it when the quotes are older (the close's
    // chain against an after-hours print), so the origin starts there and the
    // print is a what-if from it. A typed spot is a what-if and is kept.
    if (!vix && legs.length && seeded.parity && rate != null && dividendYield != null) {
      const implied = seeded.parity.forward * Math.exp(-(rate - dividendYield) * seeded.parity.daysToExpiry / 365);
      shareEntry = implied;
      if (whatIfSpot == null) spot = implied;
    }
  }
  if (!legs.length && stockOnlyExpiry == null) return null;
  const needsFuture = vix && (whatIfSpot == null || optionQuotesAt !== undefined);
  const futureExpiry = needsFuture && market?.modelSpot?.basis === "future" ? market.modelSpot.futureExpiry : undefined;
  if (needsFuture && !futureExpiry) throw new Error("No matching VX future for this expiry at the option quote time");
  if (spot == null) throw new Error("A current underlying price or explicit --spot is required");
  if (rate == null) throw new Error("Treasury rate unavailable; supply --rate as an annual percentage");
  if (dividendYield == null) throw new Error("Dividend yield unavailable; supply --dividend-yield as an annual percentage");
  // A collar holds the shares its contracts cover unless --shares says otherwise; 0 drops them.
  const heldShares = shares ?? (settings.strategy === "collar"
    ? Math.max(0, ...legs.filter((leg) => leg.side === "put" && leg.quantity > 0).map((leg) => leg.quantity * leg.multiplier)) : 0);
  if (!Number.isSafeInteger(heldShares)) throw new Error("shares must be a whole number of shares");
  const position: ScenarioPosition = {
    symbol, exchange: exchange ?? market?.exchange,
    currency,
    spot, rate, dividendYield, asOf: dateSetting(settings, "asOf") ?? market?.asOf ?? Date.now(), legs,
    optionQuotesAt, unhedgedShares, stockOnlyExpiry, ...(futureExpiry ? { futureExpiry } : {}),
    ...(heldShares ? { underlying: { quantity: heldShares, price: shareEntry ?? spot } } : {}),
  };
  const error = validatePosition(position);
  if (error) throw new Error(error);
  return position;
}

function optionQuoteTime(chain: Pick<OptionsChain, "asOf"> | null | undefined): number | null {
  const time = Date.parse(chain?.asOf ?? "");
  return Number.isFinite(time) ? time : null;
}

/** Option quote time aligned to the closing session when a weekend or off-hours snapshot carries a later stamp. */
export function alignedOptionQuoteTime(
  chain: Pick<OptionsChain, "asOf"> | null | undefined,
  modelSpot?: Pick<OptionModelSpot, "basis" | "valuationTime"> | null,
): number | null {
  const raw = optionQuoteTime(chain);
  if (modelSpot?.basis === "close" && Number.isFinite(modelSpot.valuationTime)) {
    return raw != null && raw <= modelSpot.valuationTime ? raw : modelSpot.valuationTime;
  }
  return raw;
}

/** Whether a loaded market snapshot is in the closed US options session regime. */
function isClosedOptionsSnapshot(
  market: Pick<ScenarioMarketSnapshot, "optionsClosed" | "modelSpot"> | null | undefined,
): boolean {
  return market?.modelSpot?.basis === "future" || market?.optionsClosed === true || market?.modelSpot?.basis === "close";
}

function seedCurrency(chain: OptionsChain, legs: ScenarioLeg[], quoteCurrency: string, exchange?: string, requested?: unknown): string {
  const underlying = scenarioCurrency(undefined, quoteCurrency, exchange);
  const currencies = new Set([...chain.calls, ...chain.puts].filter((contract) => legs.some((leg) => leg.id === contract.contractSymbol))
    .map((contract) => contract.currency?.trim().toUpperCase()).filter(Boolean));
  if (currencies.size > 1) throw new Error(`The selected option contracts have different quote currencies (${[...currencies].join(", ")}).`);
  const chainCurrency = [...currencies][0] || underlying;
  if (supplied(requested) && scenarioCurrency(requested, quoteCurrency, exchange) !== chainCurrency) {
    throw new Error(`The option chain is quoted in ${chainCurrency}. Omit --currency to see totals in your profile base currency.`);
  }
  if (chainCurrency !== underlying) throw new Error(`The option chain is quoted in ${chainCurrency}, but the underlying is quoted in ${underlying}.`);
  return chainCurrency;
}

/**
 * `--delta`: the put a csp or put seed sells or buys, by the absolute delta it
 * is nearest (0.30, or -0.30 as a put's own sign reads it); undefined when not set.
 */
function putDeltaSetting(settings: Record<string, unknown>): number | undefined {
  const value = numericSetting(settings, "delta");
  if (value == null) return undefined;
  if (settings.strategy !== "csp" && settings.strategy !== "put") throw new Error("delta picks the put of --strategy csp or put");
  const delta = Math.abs(value);
  if (!(delta > 0 && delta < 1)) throw new Error(`delta must be a put's delta between 0 and 1, such as 0.30; got ${String(settings.delta)}`);
  return delta;
}

/** `--shares`: a signed whole number of shares of the underlying, or undefined when not set. */
function sharesSetting(settings: Record<string, unknown>): number | undefined {
  const value = settings.shares;
  if (!supplied(value)) return undefined;
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim().replaceAll(",", "") : "";
  if (!/^[+-]?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error(`shares must be a whole number of shares, such as 100, or 0 for none; got "${String(value)}"`);
  }
  return Number(text);
}

/**
 * The seeds `--strategy` builds: a call vertical, a straddle, one long put, one short put (a
 * cash-secured put), or a collar (a long put and a short call on one expiry, with the shares they cover).
 */
export const SCENARIO_STRATEGIES = ["vertical", "straddle", "put", "csp", "collar"] as const;
type ScenarioStrategy = typeof SCENARIO_STRATEGIES[number];
const isScenarioStrategy = (value: unknown): value is ScenarioStrategy => SCENARIO_STRATEGIES.includes(value as ScenarioStrategy);

export interface StrategyPricing { spot: number; asOf: number; rate: number; dividendYield: number; closedBasis?: boolean }

const usableVolatility = (value: unknown): value is number => positive(value) && value <= 5;

export interface StrategyParity { forward: number; daysToExpiry: number }

/**
 * The contracts a strategy seed picks from: every two-sided quote with the IV its midpoint implies
 * against its expiry's parity forward (or directly against the regular close when options are closed,
 * keeping one spot basis across expiries), each side nearest `spot` first.
 */
export interface QuotedChain {
  calls: QuotedContract[];
  puts: QuotedContract[];
  parityFor(expiration: number): StrategyParity | null;
}

/** The quoted chain every seed reads, as `scenarioStrategyLegs` describes it. */
function quoteStrategyChain(
  chain: OptionsChain,
  spot: number,
  pricing: StrategyPricing | null,
  closeSurfaceAtm?: CloseSurfaceAtmIv | null,
): QuotedChain {
  const parity = new Map<number, StrategyParity | null>();
  const parityFor = (expiration: number) => {
    if (!pricing || pricing.closedBasis) return null;
    if (!parity.has(expiration)) {
      const daysToExpiry = daysToExpiryFrom(expiration, pricing.asOf);
      const { forward } = extractImpliedForward(chain.calls.filter((call) => call.expiration === expiration),
        chain.puts.filter((put) => put.expiration === expiration), pricing.spot, daysToExpiry / 365, pricing.rate,
        chain.underlyingSymbol);
      parity.set(expiration, forward == null ? null : { forward, daysToExpiry });
    }
    return parity.get(expiration)!;
  };
  const quoted = (contracts: OptionsChain["calls"], side: ScenarioLeg["side"]) => contracts.flatMap((contract): QuotedContract[] => {
    const mid = optionMid(contract);
    if (!positive(contract.strike) || mid == null) return [];
    const expiry = parityFor(contract.expiration);
    // When options are closed and anchored to regular close, solve IV directly against that single spot basis
    // so BS(spot) === mid and every expiry uses the same spot; otherwise q=r prices off the parity forward.
    const volatility = pricing?.closedBasis
      ? solveImpliedVolatility({
        side, spot: pricing.spot, strike: contract.strike,
        daysToExpiry: daysToExpiryFrom(contract.expiration, pricing.asOf),
        rate: pricing.rate, dividendYield: pricing.dividendYield,
      }, mid).volatility
      : expiry ? solveImpliedVolatility({ side, spot: expiry.forward, strike: contract.strike,
        daysToExpiry: expiry.daysToExpiry, rate: pricing!.rate, dividendYield: pricing!.rate }, mid).volatility : null;
    if (usableVolatility(volatility)) return [{ contract, side, mid, volatility, solved: true }];
    if (usableVolatility(contract.impliedVolatility)) return [{ contract, side, mid, volatility: contract.impliedVolatility, solved: false }];
    // Only apply close-surface ATM IV when the contract's expiry matches the stored surface slice exactly.
    if (closeSurfaceAtm && closeSurfaceAtm.expiration === contract.expiration && usableVolatility(closeSurfaceAtm.value)) {
      return [{ contract, side, mid, volatility: closeSurfaceAtm.value, solved: false, closeSurfaceDate: closeSurfaceAtm.sessionDate }];
    }
    return [];
  });
  const nearest = (a: { contract: { strike: number } }, b: { contract: { strike: number } }) =>
    Math.abs(a.contract.strike - spot) - Math.abs(b.contract.strike - spot);
  return { calls: quoted(chain.calls, "call").sort(nearest), puts: quoted(chain.puts, "put").sort(nearest), parityFor };
}

/**
 * An explicit strategy request uses only two-sided quotes and enters each leg
 * at its quote midpoint, so each leg takes the IV that midpoint implies against
 * the expiry's put-call parity forward, with the time left at the market
 * timestamp OSA values at. This holds even when the chain carries a provider
 * IV measured at another time (a same-day IV solved at the close's quotes,
 * hours before the after-hours print OSA values at). The forward comes from the
 * same quotes, so a spot that moved after they were taken (an after-hours or
 * pre-market print against the close's chain) does not skew the call against
 * the put. A leg whose midpoint cannot be solved (a spot too far from every
 * parity forward to trust the quotes, or a midpoint below intrinsic value)
 * keeps a usable provider IV, and without one it is not eligible. `parity` is
 * the forward a seeded leg was solved against, so the caller can start the
 * scenario at the spot it implies.
 *
 * Each strategy is anchored at the strike nearest spot, or at `strike` when
 * one is given: a long put (a protective put), a short put (a cash-secured
 * put, sold at the midpoint like every seed), a call vertical from the anchor
 * to the next listed strike up, or a straddle at the anchor. A collar buys
 * the put at `collar.put` and sells the call at `collar.call` on the put's
 * expiry, each the quoted strike nearest 10% out of the money when omitted.
 * A put or csp seed given a `delta` takes the put whose spot delta, valued at
 * the IV its own midpoint implies, is nearest that delta's negative.
 */
function scenarioStrategyLegs(
  chain: OptionsChain, spot: number, strategy: ScenarioStrategy, pricing: StrategyPricing | null, strike?: number,
  collar: { put?: number; call?: number } = {}, delta?: number, unusable: UnusableChainText = defaultUnusableChainText,
  closeSurfaceAtm?: CloseSurfaceAtmIv | null,
): { legs: ScenarioLeg[]; parity: StrategyParity | null } {
  const { calls, puts, parityFor } = quoteStrategyChain(chain, spot, pricing, closeSurfaceAtm);
  const anchored = ({ contract }: { contract: { strike: number } }) => strike == null || Math.abs(contract.strike - strike) < 1e-9;
  const missing = (candidates: { contract: { strike: number } }[], at = strike, what: string = strategy === "csp" ? "put to sell" : strategy) => {
    if (at == null) return new Error(unusable("strategy"));
    const listed = [...new Set(candidates.map(({ contract }) => contract.strike))]
      .sort((a, b) => Math.abs(a - at) - Math.abs(b - at)).slice(0, 4).sort((a, b) => a - b);
    // Another strike on this expiry is the nearer fix; with none quoted, the next expiry is.
    return new Error(listed.length ? `${unusable(`${what} at strike ${at}`, false)}; nearest quoted strikes: ${listed.join(", ")}`
      : unusable(`${what} at strike ${at}`));
  };
  if (strategy === "collar") return collarLegs(calls, puts, spot, collar, missing, parityFor, unusable);
  if (strategy === "put" || strategy === "csp") {
    const put = delta == null ? puts.find(anchored) : nearestDeltaContract(puts, -delta, spot, pricing, parityFor);
    if (!put) throw missing(puts);
    return { legs: [seededLeg(put, strategy === "csp" ? -1 : 1)],
    parity: put.solved ? parityFor(put.contract.expiration) : null };
  }
  const first = calls.find((entry) => anchored(entry) && (strategy === "vertical"
    ? calls.some(({ contract: other }) => other.expiration === entry.contract.expiration && other.strike > entry.contract.strike)
    : puts.some(({ contract: put }) => put.expiration === entry.contract.expiration && put.strike === entry.contract.strike)));
  if (!first) throw missing(calls);
  const second = strategy === "vertical"
    ? calls.filter(({ contract }) => contract.expiration === first.contract.expiration && contract.strike > first.contract.strike)
      .sort((a, b) => a.contract.strike - b.contract.strike)[0]!
    : puts.find(({ contract }) => contract.expiration === first.contract.expiration && contract.strike === first.contract.strike)!;
  if (first.contract.currency !== second.contract.currency) throw new Error("Strategy quote currencies differ");
  const legs = [first, second].map((entry, index): ScenarioLeg => ({
    ...seededLeg(entry, index === 1 && strategy === "vertical" ? -1 : 1),
    side: index === 1 && strategy === "straddle" ? "put" : "call",
  }));
  return { legs, parity: first.solved || second.solved ? parityFor(first.contract.expiration) : null };
}

export interface QuotedContract {
  contract: OptionsChain["calls"][number];
  side: ScenarioLeg["side"];
  mid: number;
  volatility: number;
  solved: boolean;
  closeSurfaceDate?: string;
}

/** Why a chain seeds nothing: `what` it has no usable quote for, then the next live expiry to try unless `next` is false. */
export type UnusableChainText = (what: string, next?: boolean) => string;
const defaultUnusableChainText: UnusableChainText = (what) => `The selected chain has no complete quoted ${what} with usable IV`;

/**
 * The seed failure naming the expiry the chain is on and the next live one to
 * ask for: `The 30 Oct chain has no complete quoted strategy with usable IV;
 * try the next expiry, 6 Nov (--expiration 2026-11-06)`.
 */
function unusableChainText(market: ScenarioMarketSnapshot, exchange: string | undefined): UnusableChainText {
  const contracts = market.chain ? [...market.chain.calls, ...market.chain.puts] : [];
  const tried = contracts[0]?.expiration;
  if (tried == null) return defaultUnusableChainText;
  const now = market.asOf;
  const next = nextLiveExpiry(tried, market.expirationDates, now, exchange ?? market.exchange);
  return (what, withNext = true) => `The ${expiryDayLabel(tried, now)} chain has no complete quoted ${what} with usable IV`
    + (withNext && next != null ? `; try the next expiry, ${expiryChoiceText(next, now, "expiration")}` : "");
}

/**
 * An option's spot delta at the IV it trades at: against the parity forward
 * its IV was solved on when it was (forward delta, carried to spot), else at
 * the seed's spot. Null when it cannot be valued.
 */
function quotedDelta(quoted: QuotedContract, spot: number, pricing: StrategyPricing | null, parity: StrategyParity | null): number | null {
  const { contract, side, volatility, solved } = quoted;
  if (!pricing) return null;
  if (solved && parity) {
    // On the forward, with the dividend yield set to the rate so it carries no drift, as the IV was solved.
    const forwardDelta = valueOption({ side, spot: parity.forward, strike: contract.strike, daysToExpiry: parity.daysToExpiry,
      rate: pricing.rate, dividendYield: pricing.rate, volatility }).delta;
    return Number.isFinite(forwardDelta) ? forwardDelta * Math.exp((pricing.rate - pricing.dividendYield) * parity.daysToExpiry / 365) : null;
  }
  const years = daysToExpiryFrom(contract.expiration, pricing.asOf) / 365;
  return optionDelta({ spot, years, volatility, rate: pricing.rate, dividendYield: pricing.dividendYield }, contract.strike, side);
}

/**
 * The contract whose delta is nearest `target` (negative for a put, as its
 * delta reads), the one further out of the money on a tie (the lower strike
 * of two puts, the higher of two calls); null when none can be valued.
 */
export function nearestDeltaContract(
  candidates: readonly QuotedContract[], target: number, spot: number, pricing: StrategyPricing | null,
  parityFor: (expiration: number) => StrategyParity | null,
): QuotedContract | null {
  let best: { quoted: QuotedContract; distance: number } | null = null;
  for (const quoted of candidates) {
    const delta = quotedDelta(quoted, spot, pricing, quoted.solved ? parityFor(quoted.contract.expiration) : null);
    if (delta == null) continue;
    const distance = Math.abs(delta - target);
    const further = quoted.side === "put" ? quoted.contract.strike < (best?.quoted.contract.strike ?? Infinity)
      : quoted.contract.strike > (best?.quoted.contract.strike ?? -Infinity);
    if (!best || distance < best.distance - 1e-12 || (Math.abs(distance - best.distance) <= 1e-12 && further)) {
      best = { quoted, distance };
    }
  }
  return best?.quoted ?? null;
}

/** A seeded leg: `quantity` contracts of a quoted option, entered at its midpoint with the IV that midpoint implies, as every seed enters it. */
export function seededLeg({ contract, side, mid, volatility, solved, closeSurfaceDate }: QuotedContract, quantity: number): ScenarioLeg {
  return {
    id: contract.contractSymbol, side, quantity, strike: contract.strike, expiration: contract.expiration, price: mid,
    priceSource: "mid", volatility, multiplier: 100,
    ...(solved ? { volatilitySource: "mid" as const }
      : closeSurfaceDate ? { volatilitySource: "close-surface" as const, volatilityAsOf: closeSurfaceDate } : {}),
  };
}

/** What a strategy screen picks from a quoted chain: its legs, and the shares it holds with them (a covered call's). */
export interface ScreenSeed { legs: ScenarioLeg[]; shares?: number }

/**
 * A position a strategy screen seeds as OSA seeds `--strategy`: legs picked
 * from the market's chain (or `merged`, a calendar's two expiries together) at
 * their quote midpoints, valued at the market's rate and dividend yield from
 * the spot the first expiry's parity forward implies when a leg's IV was solved
 * against it. Shares are bought at that spot. `pick` reads the quoted chain
 * with its pricing, so a leg can be chosen by delta.
 */
export function seedScreenPosition(
  market: ScenarioMarketSnapshot,
  pick: (quoted: QuotedChain, pricing: StrategyPricing, unusable: UnusableChainText) => ScreenSeed,
  merged?: OptionsChain,
): ScenarioPosition {
  if (!market.chain || market.warnings.includes("Options chain is stale")) throw seedChainError(market);
  const chain = merged ?? market.chain;
  if (market.spot == null) throw new Error("A current underlying price is required");
  if (market.rate == null) throw new Error("Choosing legs by delta needs the Treasury rate");
  const carry = market.modelSpot?.basis === "future" ? market.rate : market.dividendYield;
  if (carry == null) throw new Error("Dividend yield unavailable");
  const pricing = {
    spot: market.spot, asOf: market.asOf, rate: market.rate, dividendYield: carry,
    closedBasis: isClosedOptionsSnapshot(market),
  };
  const quoted = quoteStrategyChain(chain, market.spot, pricing, market.closeSurfaceAtm);
  const { legs, shares } = pick(quoted, pricing, unusableChainText(market, market.exchange));
  const first = Math.min(...legs.map((leg) => leg.expiration));
  const parity = legs.some((leg) => leg.expiration === first && leg.volatilitySource === "mid") ? quoted.parityFor(first) : null;
  const spot = parity ? parity.forward * Math.exp(-(pricing.rate - pricing.dividendYield) * parity.daysToExpiry / 365) : market.spot;
  const position: ScenarioPosition = {
    symbol: market.symbol, exchange: market.exchange, currency: seedCurrency(chain, legs, market.currency, market.exchange),
    optionQuotesAt: alignedOptionQuoteTime(chain, market.modelSpot),
    spot, rate: pricing.rate, dividendYield: pricing.dividendYield, asOf: market.asOf, legs,
    ...(shares ? { underlying: { quantity: shares, price: spot } } : {}),
  };
  const error = validatePosition(position);
  if (error) throw new Error(error);
  return position;
}

/** How far out of the money a collar's put and call sit when their strikes are not given. */
const COLLAR_DEFAULT_DISTANCE = 0.1;

/** A collar: one long put and one short call on the put's expiry, each at its quote midpoint. */
function collarLegs(
  calls: QuotedContract[], puts: QuotedContract[], spot: number, strikes: { put?: number; call?: number },
  missing: (candidates: QuotedContract[], at: number | undefined, what: string) => Error,
  parityFor: (expiration: number) => StrategyParity | null, unusable: UnusableChainText,
): { legs: ScenarioLeg[]; parity: StrategyParity | null } {
  const closest = (candidates: QuotedContract[], target: number) => candidates.toSorted((a, b) =>
    Math.abs(a.contract.strike - target) - Math.abs(b.contract.strike - target) || a.contract.strike - b.contract.strike);
  const at = (candidates: QuotedContract[], value: number) => candidates.filter(({ contract }) => Math.abs(contract.strike - value) < 1e-9);
  const put = strikes.put != null ? at(puts, strikes.put)[0]
    : closest(puts.filter(({ contract }) => strikes.call == null || contract.strike < strikes.call), spot * (1 - COLLAR_DEFAULT_DISTANCE))[0];
  if (!put) throw strikes.put != null ? missing(puts, strikes.put, "put to buy") : new Error(unusable("put to buy"));
  const sameExpiry = calls.filter(({ contract }) => contract.expiration === put.contract.expiration);
  const call = strikes.call != null ? at(sameExpiry, strikes.call)[0]
    : closest(sameExpiry.filter(({ contract }) => contract.strike > put.contract.strike), spot * (1 + COLLAR_DEFAULT_DISTANCE))[0];
  if (!call) throw strikes.call != null ? missing(sameExpiry, strikes.call, "call to sell") : new Error(unusable("call to sell above the put"));
  if (call.contract.strike <= put.contract.strike) throw new Error("A collar's put strike must be below its call strike");
  if (put.contract.currency !== call.contract.currency) throw new Error("Strategy quote currencies differ");
  const legs = [[put, "put", 1], [call, "call", -1]] as const;
  return {
    legs: legs.map(([entry, side, quantity]): ScenarioLeg => ({ ...seededLeg(entry, quantity), side })),
    parity: put.solved || call.solved ? parityFor(put.contract.expiration) : null,
  };
}

export function scenarioControlsFromSettings(settings: Record<string, unknown>, position: ScenarioPosition): ScenarioControls {
  const volShift = (numericSetting(settings, "volShift") ?? 0) / 100;
  const spotRange = (numericSetting(settings, "spotRange") ?? 30) / 100;
  if (volShift < -5 || volShift > 5) throw new Error("volShift must be between -500 and 500 percentage points");
  if (spotRange <= 0 || spotRange > 3) throw new Error("spotRange must be greater than 0 and at most 300 percent");
  return { date: dateSetting(settings, "date") ?? position.asOf, volShift, spotRange };
}
