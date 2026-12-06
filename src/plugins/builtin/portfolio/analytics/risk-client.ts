import { apiClient } from "../../../../api-client";
import { isAccessDenied } from "../../../../api-client/errors";
import type {
  CloudFredSeriesPayload,
  CloudMarketResponse,
  CloudPricePointPayload,
  CloudQuotePayload,
} from "../../../../api-client/types";
import { createPluginCache } from "../../../../data/plugin-cache";
import { loadCloudResource } from "../../shared/cloud-resource";
import { canonicalExchange, normalizeSymbol, storedKeyListing } from "../../../../utils/exchanges";
import { parseOptionTicker } from "../../../../utils/options";
import type { TickerRecord } from "../../../../types/ticker";
import { resolveCurrencyUnit } from "../../../../utils/currency-units";
import type { PricePoint } from "../../../../types/financials";
import { resolveDatedReturns, type DatedReturn } from "../../../../portfolio/return-metrics";
import { qualifySharpeCadence } from "./sharpe-cadence";
import type { RiskEpisodeState } from "./risk-episodes";
import { evidenceDay } from "./risk-evidence";
import { rollAdjustedHistory } from "../../../../market-data/futures-roll-returns";
import { regularSessionCloseOn } from "../../../../market-data/market/freshness";
import { FX_LIVE_RATE_MAX_DEVIATION } from "../../../../market-data/coordinator/fx-legs";
import {
  accountFxPair,
  accountFxReason,
  bridgedFxClose,
  convertClosesToUsd,
  FX_DISAGREES,
  FX_NO_PAIR,
  FX_UNAVAILABLE,
  riskConversion,
  validateFxHistory,
  type AccountFx,
  type FxCloses,
  type RiskConversion,
} from "./risk-fx";

export interface RiskInstrument {
  symbol: string;
  exchange: string;
}
/** A holding to load: what ranks it by value before any daily history is requested. */
export interface RiskHoldingRequest extends RiskInstrument {
  estimate?: boolean;
  estimateStart?: string;
  /** Signed quantity; with a USD quote it ranks the holding by current value. */
  quantity?: number;
  /** The currency the position is recorded in, for the rate that values it when it is left out. */
  currency?: string | null;
  /** USD value from the broker's own snapshot, ranking a holding no USD quote values. */
  snapshotValue?: number | null;
  /** Outside the basket model whatever its history says (a short, a derivative): quoted, never history-requested. */
  unsupported?: boolean;
  /** Option leg: priced separately from basket eligibility when no current batch quote arrives (or when estimating daily value). */
  option?: boolean;
}
interface RiskMarketHistory {
  instrument: RiskInstrument;
  currency: string | null;
  quote: CloudQuotePayload | null;
  returns: DatedReturn[];
  closes?: Array<{ date: string; close: number }>;
  asOf: string | null;
  /** Latest completed close, used as the mark when no current quote arrived. */
  closeMark?: { price: number; date: string; currency: string; fxClose?: { date: string; rate: number } } | null;
  /** The listing's own price when it does not quote in USD: it values a left-out holding, never a return. */
  listing?: { price: number; currency: string } | null;
  /** Set when the listing quotes in another currency and its closes were restated in USD at same-date daily FX closes. */
  converted?: {
    currency: string;
    fxAsOf: string;
    /** US sessions converted at the FX close before them, the pair having none that day (bridgedFxClose). */
    fxBridged?: string[];
  } | null;
  error: string | null;
  /** Set when its daily closes did not load (the service failed or did not answer), which asked again they may. */
  loadFailed?: true;
}
export interface RiskMarketSnapshot {
  histories: RiskMarketHistory[];
  yields: CloudFredSeriesPayload | null;
  volatility: CloudFredSeriesPayload | null;
  fetchedAt: string;
  warnings: string[];
  brokerOptions?: import("./risk-options").PortfolioOptionBook;
  /** USD per unit of the account currency, of each listing or position currency of the holdings and of each currency of cash, at load time. */
  fxRates?: Record<string, number>;
  fxRateTimes?: Record<string, { asOf: string | null; stale: boolean }>;
  /** For an account not in USD: the daily closes its returns convert at, or why they cannot. */
  accountFx?: AccountFx;
  /** The closes the Stress view's historical episodes replay, loaded apart from the rest and only for that view. */
  episodes?: RiskEpisodeState;
}
/** The most holdings one load requests daily history for, largest current USD value first. */
export const RISK_HISTORY_LIMIT = 150;
/** Holdings quoted in one load, 50 to a batch request. */
const RISK_QUOTE_LIMIT = 500;
/** Histories asked at once. */
const HISTORY_CONCURRENCY = 64;
const MAX_FX_CURRENCIES = 24;
const BEYOND_SIZE_REASON = `Beyond the supported size: only the ${RISK_HISTORY_LIMIT} largest holdings by value are modelled`;
// Listing venues as the quotes report them; MTUM and QUAL list on Cboe BZX and IEF on Nasdaq, not Arca. A first guess
// only: each proxy is quoted by its symbol alone, and its closes are read on the venue that quote names
// (fetchPortfolioRiskMarket), since a daily history asked on another venue comes back without its latest close.
export const RISK_FACTOR_INSTRUMENTS: RiskInstrument[] = [
  ["SPY", "ARCA"],
  ["IWM", "ARCA"],
  ["IWD", "ARCA"],
  ["IWF", "ARCA"],
  ["MTUM", "BATS"],
  ["QUAL", "BATS"],
  ["IEF", "NASDAQ"],
  ["HYG", "ARCA"],
].map(([symbol, exchange]) => ({ symbol: symbol!, exchange: exchange! }));
/** US equity venues quote only in USD, so the listing venue alone establishes currency. */
const US_LISTING_VENUES = new Set(["NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "CBOE"]);
/** US equity/ETF/index option venues quote in USD and map to one OPRA market. */
const US_OPTION_VENUES = new Set(["OPTIONS", "OPR", "OPRA"]);
const sameRiskExchange = (left: string, right: string) =>
  left === right || (US_OPTION_VENUES.has(left) && US_OPTION_VENUES.has(right));
/** A held row as the listing its history is read for: `ES3:XSES` is ES3 on SGX, never a symbol the service does not know. */
export const riskInstrumentOf = (ticker: Pick<TickerRecord, "metadata">): RiskInstrument =>
  storedKeyListing(ticker.metadata.ticker, ticker.metadata.exchange);
export const riskInstrumentId = (instrument: RiskInstrument) =>
  `${canonicalExchange(instrument.exchange)}:${normalizeSymbol(instrument.symbol)}`;
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Cloud source unavailable";
export const portfolioRiskCache = createPluginCache<RiskMarketSnapshot>({
  kind: "portfolio-risk",
  source: "gloom-cloud",
  schemaVersion: 4,
  policy: { staleMs: 2 * 60_000, expireMs: 24 * 60 * 60_000 },
});
type RiskCloudClient = Pick<
  typeof apiClient,
  "getCloudHistory" | "getCloudQuotesBatch" | "getCloudFredSeries" | "getCloudExchangeRate"
>;

function validateRiskQuote(
  quote: CloudQuotePayload | null,
  instrument: RiskInstrument,
  now = new Date(),
  currency = "USD",
): asserts quote is CloudQuotePayload {
  // A stale quote still establishes listing identity; it is not used as a mark.
  if (!quote || quote.currency !== currency)
    throw new Error(currency === "USD" ? "Current USD listing identity unavailable" : "Current listing identity unavailable");
  if (normalizeSymbol(quote.symbol) !== normalizeSymbol(instrument.symbol))
    throw new Error("Quote symbol differs from the requested holding");
  const exchange = canonicalExchange(
    instrument.exchange || quote.listingExchangeName || "",
  );
  if (
    !exchange ||
    (quote.listingExchangeName &&
      !sameRiskExchange(canonicalExchange(quote.listingExchangeName), exchange))
  )
    throw new Error("Quote listing differs from the requested holding");
  if (
    !Number.isFinite(quote.price) ||
    quote.price <= 0 ||
    !Number.isFinite(quote.lastUpdated) ||
    quote.lastUpdated <= 0 ||
    quote.lastUpdated > now.getTime() + 300_000 ||
    now.getTime() - quote.lastUpdated > 7 * 86_400_000
  )
    throw new Error("Current quote price or timestamp unavailable");
}

/**
 * Daily Cloud observations, currency and listing metadata must agree before
 * risk math. With a conversion the listing quotes in that currency and its
 * closes are restated in USD at same-date FX closes on the basket's calendar.
 */
/** Whether the venue's regular session on `today` (a UTC day) has closed by `now`, so its bar is final. */
function finalCloseToday(exchange: string, today: string, now: Date): boolean {
  if (!exchange) return false;
  const close = regularSessionCloseOn(exchange, today);
  return close != null && close <= now.getTime();
}

function validateRiskHistory(
  response: CloudMarketResponse<CloudPricePointPayload[]>,
  instrument: RiskInstrument,
  quote: CloudQuotePayload | null,
  now = new Date(),
  conversion?: { listingCurrency: string; divisor: number; fx: FxCloses },
  options: { estimate?: boolean; returnsSince?: string } = {},
): {
  returns: DatedReturn[];
  closes: Array<{ date: string; close: number }>;
  cadenceError: string | null;
  asOf: string;
  closeMark: { price: number; date: string; currency: string } | null;
  /** Latest completed close in the returns' currency, whatever marks the holding. */
  latestClose: { price: number; date: string };
  /** With a conversion, the US sessions converted at the FX close before them (bridgedFxClose). */
  fxBridged?: string[];
} {
  if (
    response.status !== "success" ||
    !Array.isArray(response.data) ||
    response.data.length < 2
  )
    throw new Error(response.reasonCode ?? "Daily history unavailable");
  // Without a current quote the history must carry its own USD identity.
  const historyCurrency =
    response.currency ??
    response.providerMeta?.currency ??
    quote?.currency ??
    (US_LISTING_VENUES.has(canonicalExchange(instrument.exchange)) ? "USD" : null);
  const expectedCurrency = conversion?.listingCurrency ?? "USD";
  if (quote) validateRiskQuote(quote, instrument, now, expectedCurrency);
  else if (historyCurrency !== expectedCurrency)
    throw new Error(conversion ? "Current listing identity unavailable" : "Current USD listing identity unavailable");
  const exchange = canonicalExchange(
    instrument.exchange || quote?.listingExchangeName || "",
  );
  if (response.stale || response.providerMeta?.stale)
    throw new Error("Daily history is stale");
  const meta = response.providerMeta;
  if (meta?.servedResolution && !["1d", "1day"].includes(meta.servedResolution))
    throw new Error("Cloud returned non-daily history");
  if (
    meta?.normalizedSymbol &&
    normalizeSymbol(meta.normalizedSymbol) !==
      normalizeSymbol(instrument.symbol)
  )
    throw new Error("History symbol differs from the requested holding");
  if (
    meta?.normalizedExchange &&
    !sameRiskExchange(canonicalExchange(meta.normalizedExchange), exchange)
  )
    throw new Error("History listing differs from the requested holding");
  if (
    [response.currency, meta?.currency].some(
      (currency) => currency != null && currency !== (quote?.currency ?? historyCurrency),
    )
  )
    throw new Error("History and quote currencies differ");
  if (response.data.length > (options.estimate ? 10_000 : 1500))
    throw new Error("Cloud daily history exceeds the supported buffer");
  const today = now.toISOString().slice(0, 10);
  // Today's bar is still trading until the listing's session ends; after its close it is final (PORT at 23:10Z
  // on 11 Nov runs through the 11 Nov close). A venue whose hours are unknown keeps waiting for tomorrow.
  const todayClosed = finalCloseToday(exchange, today, now);
  const dated = new Map<string, CloudPricePointPayload>();
  for (const row of response.data) {
    if (
      !row ||
      typeof row.date !== "string" ||
      !Number.isFinite(Date.parse(row.date)) ||
      !evidenceDay(row.date.slice(0, 10)) ||
      !Number.isFinite(row.close) ||
      row.close <= 0
    )
      throw new Error("Cloud daily history contains invalid observations");
    const date = new Date(row.date).toISOString().slice(0, 10);
    if (date > today || (date === today && !todayClosed)) continue;
    const previous = dated.get(date);
    if (
      previous &&
      (previous.date !== row.date || previous.close !== row.close)
    )
      throw new Error(
        "Cloud history contains contradictory daily observations",
      );
    dated.set(date, row);
  }
  const points = [...dated.values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const last = points.at(-1)?.date.slice(0, 10);
  if (!last || Date.parse(today) - Date.parse(last) > 7 * 86_400_000)
    throw new Error("Daily history has no recent completed observation");
  const prices: PricePoint[] = points.map((point) => ({
    ...point,
    date: new Date(point.date),
  }));
  // Continuous-futures returns stay within one contract across rolls while the newest contract keeps traded closes.
  const returnPrices = rollAdjustedHistory(prices, instrument.symbol).points;
  const local = resolveDatedReturns(returnPrices);
  if (local.integrity)
    throw new Error("Daily history has contradictory prices");
  // A converted series is on the NYSE calendar the basket and SPY share.
  const usd = conversion
    ? convertClosesToUsd(
        returnPrices.map((point) => ({ date: new Date(point.date).toISOString().slice(0, 10), close: point.close })),
        conversion.fx,
        conversion.divisor,
      )
    : null;
  const series = usd ? usd.points : returnPrices;
  const returns = (conversion ? resolveDatedReturns(series).returns : local.returns)
    .filter((point) => !options.returnsSince || point.startDateKey >= options.returnsSince);
  const cadence = qualifySharpeCadence(returns, [
    { symbol: instrument.symbol, exchange: conversion ? "NYSE" : exchange, history: series },
  ]);
  if (!cadence.supported && !options.estimate)
    throw new Error(cadence.reason ?? "Daily session cadence unavailable");
  const lastPoint = series.at(-1)!;
  const latestClose = {
    price: lastPoint.close,
    date: lastPoint.date.toISOString().slice(0, 10),
  };
  return {
    returns: cadence.supported ? returns : [],
    cadenceError: cadence.supported ? null : cadence.reason ?? "Daily session cadence unavailable",
    closes: series.map((point) => ({ date: point.date.toISOString().slice(0, 10), close: point.close })),
    ...(usd?.bridged.length ? { fxBridged: usd.bridged } : {}),
    asOf: latestClose.date,
    // A missing or stale quote is not a current mark; the latest dated close is.
    closeMark:
      quote && !quote.stale
        ? null
        : { ...latestClose, currency: conversion ? "USD" : historyCurrency! },
    latestClose,
  };
}

/**
 * Validate a completed daily close for an option leg outside the equity return basket.
 * Options are priced separately from basket eligibility so a missing or stale batch quote
 * can still mark the leg by its latest completed daily close without requiring 60-day
 * equity return cadence.
 */
function validateOptionCloseMark(
  response: CloudMarketResponse<CloudPricePointPayload[]>,
  instrument: RiskInstrument,
  quote: CloudQuotePayload | null,
  now = new Date(),
  conversion?: { listingCurrency: string; divisor: number; fx: FxCloses },
): {
  closes: Array<{ date: string; close: number }>;
  asOf: string;
  closeMark: { price: number; date: string; currency: string; fxClose?: { date: string; rate: number } };
} {
  if (response.status !== "success" || !Array.isArray(response.data) || response.data.length < 1)
    throw new Error(response.reasonCode ?? "Option close history unavailable");
  if (response.stale || response.providerMeta?.stale)
    throw new Error("Daily history is stale");
  const exchange = canonicalExchange(instrument.exchange || quote?.listingExchangeName || "");
  const isUsOption = US_OPTION_VENUES.has(exchange)
    || (!exchange && parseOptionTicker(instrument.symbol) !== null);
  const historyCurrency =
    response.currency ??
    response.providerMeta?.currency ??
    quote?.currency ??
    (isUsOption || US_LISTING_VENUES.has(exchange) ? "USD" : null);
  const expectedCurrency = conversion?.listingCurrency ?? "USD";
  if (historyCurrency !== expectedCurrency)
    throw new Error(conversion ? "Current listing identity unavailable" : "Current USD listing identity unavailable");
  const meta = response.providerMeta;
  if (meta?.servedResolution && !["1d", "1day"].includes(meta.servedResolution))
    throw new Error("Cloud returned non-daily history");
  if (meta?.normalizedSymbol && normalizeSymbol(meta.normalizedSymbol) !== normalizeSymbol(instrument.symbol))
    throw new Error("History symbol differs from the requested holding");
  if (meta?.normalizedExchange && exchange && !sameRiskExchange(canonicalExchange(meta.normalizedExchange), exchange))
    throw new Error("History listing differs from the requested holding");
  if ([response.currency, meta?.currency].some((currency) => currency != null && currency !== historyCurrency))
    throw new Error("History and quote currencies differ");
  const today = now.toISOString().slice(0, 10);
  const todayClosed = finalCloseToday(isUsOption ? "OPTIONS" : exchange, today, now);
  const dated = new Map<string, CloudPricePointPayload>();
  for (const row of response.data) {
    if (
      !row ||
      typeof row.date !== "string" ||
      !Number.isFinite(Date.parse(row.date)) ||
      !evidenceDay(row.date.slice(0, 10)) ||
      !Number.isFinite(row.close) ||
      row.close <= 0
    )
      throw new Error("Cloud daily history contains invalid observations");
    const date = new Date(row.date).toISOString().slice(0, 10);
    if (date > today || (date === today && !todayClosed)) continue;
    const previous = dated.get(date);
    if (previous && (previous.date !== row.date || previous.close !== row.close))
      throw new Error("Cloud history contains contradictory daily observations");
    dated.set(date, row);
  }
  const points = [...dated.values()].sort((a, b) => a.date.localeCompare(b.date));
  const last = points.at(-1)?.date.slice(0, 10);
  if (!last || Date.parse(today) - Date.parse(last) > 7 * 86_400_000)
    throw new Error("Daily history has no recent completed observation");
  if (conversion) {
    const usd = convertClosesToUsd(
      points.map((point) => ({ date: new Date(point.date).toISOString().slice(0, 10), close: point.close })),
      conversion.fx,
      conversion.divisor,
    );
    const latest = usd.points.at(-1);
    if (!latest) throw new Error("Daily history has no recent completed observation");
    const latestDate = latest.date.toISOString().slice(0, 10);
    const fxClose = bridgedFxClose((day) => conversion.fx.closes.get(day), latestDate);
    return {
      closes: usd.points.map((point) => ({ date: point.date.toISOString().slice(0, 10), close: point.close })),
      asOf: latestDate,
      closeMark: { price: latest.close, date: latestDate, currency: "USD", ...(fxClose ? { fxClose } : {}) },
    };
  }
  const latest = points.at(-1)!;
  return {
    closes: points.map((point) => ({ date: new Date(point.date).toISOString().slice(0, 10), close: point.close })),
    asOf: last,
    closeMark: { price: latest.close, date: last, currency: historyCurrency },
  };
}
function validateFred(
  data: CloudFredSeriesPayload,
  id: string,
): CloudFredSeriesPayload {
  if (
    !data ||
    !Array.isArray(data.observations) ||
    data.info?.id !== id ||
    data.stale ||
    data.observations.length > 2000 ||
    new Set(data.observations.map((row) => row.date)).size !==
      data.observations.length ||
    data.observations.some(
      (row) =>
        !evidenceDay(row.date) ||
        (row.value !== null && !Number.isFinite(row.value)),
    )
  )
    throw new Error(`${id} history is unavailable or invalid`);
  if (
    (id === "DGS10" && !/percent/i.test(data.info.units)) ||
    (id === "VIXCLS" && !/index/i.test(data.info.units))
  )
    throw new Error(`${id} units are unverified`);
  return data;
}

/** The USD value a holding ranks by before its history loads; unknown ranks last. */
function rankValue(request: RiskHoldingRequest, quote: CloudQuotePayload | null): number {
  if (quote && request.quantity != null && Number.isFinite(request.quantity))
    return Math.abs(request.quantity * quote.price);
  const snapshot = request.snapshotValue;
  return snapshot != null && Number.isFinite(snapshot) ? Math.abs(snapshot) : -1;
}
const largestFirst = (
  left: { rank: number; order: number },
  right: { rank: number; order: number },
) => right.rank - left.rank || left.order - right.order;

/**
 * Quotes every holding, then requests daily history only for the factor
 * proxies and the largest holdings by current USD value that can enter the
 * basket, up to RISK_HISTORY_LIMIT. A holding that quotes in another currency
 * competes at its value at the current rate and, when requested, also loads
 * its currency's daily FX history once per currency, so its closes convert to
 * USD. Holdings with no FX pair, positions the caller marks unsupported and
 * holdings past the limit get no history request; their entry says why. An
 * account in another currency than USD also loads that currency's current
 * rate and daily FX history, which the model converts every return with, and
 * each currency of the book's cash its current rate, which values it. The
 * signal stops the fetch: no request starts once it
 * aborts, the ones in flight are cancelled, and the call rejects instead of
 * returning a partial snapshot nobody is waiting for.
 */
const listingKey = (row: { symbol: string; exchange?: string }) => `${canonicalExchange(row.exchange ?? "")}:${normalizeSymbol(row.symbol)}`;

/**
 * Each answer of a quote batch with the requested rows it answers. An answer
 * under the key it was asked by answers every row asked so. A row asked by its
 * symbol alone (a factor proxy, and a holding of the same listing) comes back
 * under the venue the service found for it (HYG as NASDAQ): it is matched by
 * symbol when no other row of the batch asked that symbol and only one venue
 * answered for it, as the quote source matches its batches
 * (cloudResponseTargetKey), never by guessing between two listings.
 */
function answeredTargets<Row, Item extends { symbol: string; exchange?: string }>(
  requested: readonly Row[],
  asked: ReadonlyArray<{ symbol: string; exchange?: string }>,
  items: readonly Item[],
): Array<{ item: Item; target: Row }> {
  const askedKeys = asked.map(listingKey);
  const answered = items.map(listingKey);
  return items.flatMap((item, index) => {
    let key = answered[index]!;
    if (!askedKeys.includes(key)) {
      const symbol = normalizeSymbol(item.symbol);
      const bare = listingKey({ symbol, exchange: "" });
      const askedOfSymbol = new Set(askedKeys.filter((asking, at) => normalizeSymbol(asked[at]!.symbol) === symbol));
      const venuesAnswered = new Set(answered.filter((answer, at) => !askedKeys.includes(answer) && normalizeSymbol(items[at]!.symbol) === symbol));
      if (askedOfSymbol.size !== 1 || !askedOfSymbol.has(bare) || venuesAnswered.size !== 1) return [];
      key = bare;
    }
    return requested.flatMap((target, at) => askedKeys[at] === key ? [{ item, target }] : []);
  });
}

export async function fetchPortfolioRiskMarket(
  holdings: readonly RiskHoldingRequest[],
  client: RiskCloudClient = apiClient,
  now = new Date(),
  signal?: AbortSignal,
  accountCurrency = "USD",
  cashCurrencies: readonly string[] = [],
): Promise<RiskMarketSnapshot> {
  signal?.throwIfAborted();
  const normalized = (row: RiskInstrument): RiskInstrument => ({
    symbol: normalizeSymbol(row.symbol),
    exchange: canonicalExchange(row.exchange),
  });
  const factors = new Map(
    RISK_FACTOR_INSTRUMENTS.map((row) => [riskInstrumentId(row), normalized(row)]),
  );
  const entries = new Map<
    string,
    { id: string; instrument: RiskInstrument; request: RiskHoldingRequest; order: number; rank: number }
  >();
  for (const request of holdings) {
    const id = riskInstrumentId(request);
    if (!entries.has(id))
      entries.set(id, {
        id,
        instrument: normalized(request),
        request,
        order: entries.size,
        rank: rankValue(request, null),
      });
  }
  const quoted = [...entries.values()].sort(largestFirst).slice(0, RISK_QUOTE_LIMIT);
  const targets = [
    ...new Map([
      ...quoted.map((row) => [row.id, row.instrument] as const),
      ...factors,
    ]).values(),
  ];
  const start = new Date(now);
  start.setUTCMonth(start.getUTCMonth() - 18);
  start.setUTCDate(1);
  const today = now.toISOString().slice(0, 10);
  const startDate = start.toISOString().slice(0, 10),
    endDate = new Date(Date.parse(today) - 86_400_000)
      .toISOString()
      .slice(0, 10);
  const estimateStart = holdings.map((row) => row.estimateStart).filter((date): date is string => !!date && evidenceDay(date)).sort()[0];
  const estimate = holdings.some((row) => row.estimate);
  const historyStart = estimateStart && estimateStart < startDate ? estimateStart : startDate;
  const historyParams = {
    interval: "1day",
    startDate: historyStart,
    // validateRiskHistory keeps today's bar only once its session closed; ending on
    // yesterday loses yesterday's close for most listings.
    endDate: today,
    outputsize: estimate ? 10_000 : 1000,
    rangeKey: "2Y",
  } as const;
  const account = accountCurrency === "USD" ? null : accountCurrency;
  // Every daily history is read once per listing, under one key: a factor proxy's is the holding's of the same
  // listing however the book names its venue (SPY, ARCA:SPY), and the account currency's pair is its FX leg's.
  const dailyHistories = new Map<string, ReturnType<RiskCloudClient["getCloudHistory"]>>();
  const historyOf = (symbol: string, exchange: string) => {
    const key = `${canonicalExchange(exchange)}:${normalizeSymbol(symbol)}`;
    let loading = dailyHistories.get(key);
    if (!loading) {
      // Read over the window every holding shares, so they go out together; the signal stops the wait, not a batch others share.
      dailyHistories.set(key, loading = client.getCloudHistory(symbol, exchange, historyParams, { batch: true, sharedWindow: true, ...(signal ? { signal } : {}) }));
      loading.catch(() => {
        // Intentional ignore: the failure is raised where the history is read.
      });
    }
    return loading;
  };
  // What needs no quote goes out with the quotes, not after them: the factor proxies' histories, and the account
  // currency's rate and daily closes.
  for (const instrument of factors.values()) void historyOf(instrument.symbol, instrument.exchange || "");
  const accountConversion = account ? riskConversion(account) : null;
  if (accountConversion && accountConversion.divisor === 1)
    void historyOf(accountConversion.leg.instrument.symbol, accountConversion.leg.instrument.exchange ?? "");
  const accountRate = account ? client.getCloudExchangeRate(account) : null;
  accountRate?.catch(() => {
    // Intentional ignore: the failure is raised where the rate is read.
  });
  // The Treasury yield and the VIX, which settle rather than fail.
  const fredWork = Promise.allSettled(
    ["DGS10", "VIXCLS"].map(async (id) =>
      validateFred(
        await client.getCloudFredSeries(id, {
          startDate,
          endDate,
          limit: 1000,
          sortOrder: "asc",
        }, signal ? { signal } : undefined),
        id,
      ),
    ),
  );
  const quotes = new Map<string, CloudQuotePayload>();
  /** A factor proxy listed elsewhere than RISK_FACTOR_INSTRUMENTS guessed: the US venue its quote names, which its closes are read on. */
  const factorVenues = new Map<string, string>();
  const listings = new Map<string, { price: number; currency: string }>();
  // Listings quoted in another currency that convert to USD, and why the others do not.
  const conversions = new Map<string, RiskConversion>();
  const foreignReasons = new Map<string, string>();
  const warnings: string[] = [];
  for (let start = 0; start < targets.length; start += 50) {
    signal?.throwIfAborted();
    const requested = targets.slice(start, start + 50);
    // A factor proxy is asked by its symbol alone, so its quote names the venue the fund lists on now (factorVenues).
    const asked = requested.map((row) => factors.has(riskInstrumentId(row)) ? { symbol: row.symbol, exchange: "" } : row);
    try {
      const response = await client.getCloudQuotesBatch(
        asked,
        "cache-first",
        signal ? { signal } : undefined,
      );
      const items = response.data?.items ?? [];
      for (const { item, target } of answeredTargets(requested, asked, items)) {
        if (
          item.status !== "success" ||
          !item.data ||
          normalizeSymbol(item.data.symbol) !== normalizeSymbol(target.symbol)
        )
          continue;
        const id = riskInstrumentId(target);
        // A holding quoted in another currency enters the USD basket only
        // through its daily closes restated at same-date FX closes.
        if (!factors.has(id) && item.data.currency && item.data.currency !== "USD") {
          if (Number.isFinite(item.data.price) && item.data.price > 0)
            listings.set(id, { price: item.data.price, currency: item.data.currency });
          if (entries.get(id)?.request.unsupported && !entries.get(id)?.request.estimate) continue;
          const conversion = riskConversion(item.data.currency);
          if (!conversion) {
            foreignReasons.set(id, FX_NO_PAIR);
            continue;
          }
          try {
            validateRiskQuote(item.data, target, now, item.data.currency);
            quotes.set(id, item.data);
            conversions.set(id, conversion);
          } catch (error) {
            foreignReasons.set(id, message(error));
          }
          continue;
        }
        try {
          if (factors.has(id)) {
            validateRiskQuote(item.data, { symbol: target.symbol, exchange: "" }, now);
            const venue = canonicalExchange(item.data.listingExchangeName ?? "");
            if (venue && venue !== canonicalExchange(target.exchange) && US_LISTING_VENUES.has(venue)) factorVenues.set(id, venue);
          } else validateRiskQuote(item.data, target, now);
          quotes.set(id, item.data);
        } catch (error) {
          warnings.push(`${target.symbol}: ${message(error)}`);
        }
      }
    } catch (error) {
      if (isAccessDenied(error) || signal?.aborted) throw error;
      warnings.push(`Holding marks: ${message(error)}`);
    }
  }
  // Current rates value a foreign holding: its rank, its mark, and its size when left out.
  // The account currency's comes first: it values every holding.
  const fxCurrencies = [
    ...new Set(
      [...(account ? [account] : []), ...[...entries.values()].flatMap((row) => {
        const currency = resolveCurrencyUnit(
          listings.get(row.id)?.currency ?? (quotes.has(row.id) ? null : row.request.currency),
        ).currency;
        return currency && currency !== "USD" ? [currency] : [];
      }), ...cashCurrencies.flatMap((code) => {
        const currency = resolveCurrencyUnit(code).currency;
        return currency && currency !== "USD" ? [currency] : [];
      })],
    ),
  ].slice(0, MAX_FX_CURRENCIES);
  const fx = await Promise.allSettled(
    fxCurrencies.map(async (currency) => {
      const response = await (currency === account && accountRate ? accountRate : client.getCloudExchangeRate(currency));
      const rate = response.status === "success" || response.status === "partial"
        ? response.data?.rate
        : undefined;
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0)
        throw new Error(response.reasonCode ?? "Rate unavailable");
      return [currency, rate, { asOf: response.data?.asOf ?? response.asOf ?? null, stale: response.data?.stale ?? response.stale ?? false }] as const;
    }),
  );
  signal?.throwIfAborted();
  const fxRates: Record<string, number> = {};
  const fxRateTimes: NonNullable<RiskMarketSnapshot["fxRateTimes"]> = {};
  for (const [index, result] of fx.entries()) {
    if (result.status === "fulfilled") {
      const [currency, rate, time] = result.value;
      fxRates[currency] = rate;
      fxRateTimes[currency] = time;
    }
    else {
      if (isAccessDenied(result.reason)) throw result.reason;
      warnings.push(`${fxCurrencies[index]} exchange rate: ${message(result.reason)}`);
    }
  }
  /** The listing's quote in USD at the current rate; null when no rate converts it. */
  const usdQuote = (id: string): CloudQuotePayload | null => {
    const quote = quotes.get(id) ?? null,
      conversion = conversions.get(id);
    if (!quote || !conversion) return quote;
    const rate = fxRates[conversion.currency];
    return rate
      ? { ...quote, currency: "USD", price: (quote.price * rate) / conversion.divisor }
      : null;
  };
  const candidates = quoted
    .filter(
      (row) =>
        !factors.has(row.id) &&
        (!listings.has(row.id) || conversions.has(row.id)),
    )
    .map((row) => ({ ...row, rank: rankValue(row.request, usdQuote(row.id)) }))
    .sort(largestFirst);
  const requestedIds = new Set([
    ...factors.keys(),
    ...candidates.filter((row) => !row.request.unsupported).slice(0, RISK_HISTORY_LIMIT).map((row) => row.id),
    ...candidates.filter((row) => row.request.estimate && !row.request.option).slice(0, RISK_HISTORY_LIMIT).map((row) => row.id),
  ]);
  // Price option legs separately from basket eligibility: even when excluded from the equity return
  // basket (unsupported), an option with no fresh batch quote (or needing daily closes for estimate)
  // still fetches a completed close mark so it does not drop out of book value.
  const optionMarkIds = new Set(
    quoted
      .filter((row) =>
        row.request.option
        && !requestedIds.has(row.id)
        && (!quotes.has(row.id) || quotes.get(row.id)!.stale === true || row.request.estimate),
      )
      .slice(0, RISK_HISTORY_LIMIT)
      .map((row) => row.id),
  );
  const instruments = [
    ...new Map([...factors, ...[...entries.values()].map((row) => [row.id, row.instrument] as const)]).entries(),
  ];
  const histories: RiskMarketHistory[] = instruments.map(([id, instrument]) => {
    const quote = quotes.get(id) ?? null,
      listing = listings.get(id) ?? null;
    return {
      instrument,
      quote,
      listing,
      currency: quote?.currency ?? listing?.currency ?? null,
      returns: [],
      asOf: null,
      error: requestedIds.has(id)
        ? null
        : listing && !conversions.has(id)
          ? (foreignReasons.get(id) ??
            (entries.get(id)?.request.unsupported ? "Outside the long USD equity basket" : FX_UNAVAILABLE))
          : entries.get(id)?.request.unsupported
            ? "Outside the long USD equity basket"
            : BEYOND_SIZE_REASON,
    };
  });
  // One daily FX history per currency, shared by every holding that converts with it.
  const fxHistories = new Map<string, Promise<FxCloses>>();
  const fxHistory = (conversion: RiskConversion) => {
    let loading = fxHistories.get(conversion.currency);
    if (!loading) {
      loading = (async () => {
        const { symbol, exchange } = conversion.leg.instrument;
        let closes: FxCloses;
        try {
          closes = validateFxHistory(
            await historyOf(symbol, exchange ?? ""),
            conversion.leg,
            now,
          );
        } catch (error) {
          if (isAccessDenied(error) || signal?.aborted) throw error;
          throw new Error(message(error).startsWith("Foreign holdings") ? message(error) : FX_UNAVAILABLE);
        }
        // A latest close far from the current rate is a wrong or inverted pair, not a move.
        const rate = fxRates[conversion.currency];
        const latest = closes.closes.get(closes.asOf)!;
        if (rate && Math.abs(latest / rate - 1) > FX_LIVE_RATE_MAX_DEVIATION)
          throw new Error(FX_DISAGREES);
        return closes;
      })();
      fxHistories.set(conversion.currency, loading);
    }
    return loading;
  };
  // The account currency's daily closes, shared with any listing that converts from it.
  const accountWork: Promise<AccountFx | undefined> = (async () => {
    if (!account) return undefined;
    const failed = (error: string): AccountFx =>
      ({ currency: account, pair: accountFxPair(account), closes: {}, first: null, asOf: null, error });
    const conversion = riskConversion(account);
    if (!conversion || conversion.divisor !== 1) return failed(accountFxReason(account, FX_NO_PAIR));
    try {
      const closes = await fxHistory(conversion);
      return { currency: account, pair: accountFxPair(account), closes: Object.fromEntries(closes.closes),
        first: closes.first, asOf: closes.asOf, error: null };
    } catch (error) {
      if (isAccessDenied(error) || signal?.aborted) throw error;
      return failed(accountFxReason(account, message(error)));
    }
  })();
  const pending = instruments.flatMap(([id], index) =>
    requestedIds.has(id) || optionMarkIds.has(id) ? [index] : [],
  );
  let next = 0;
  const historyWork = Promise.all(
    Array.from({ length: Math.min(HISTORY_CONCURRENCY, pending.length) }, async () => {
      while (next < pending.length) {
        signal?.throwIfAborted();
        const index = pending[next++]!,
          id = instruments[index]![0],
          entry = histories[index]!,
          conversion = conversions.get(id),
          { instrument, quote } = entry;
        if (optionMarkIds.has(id) && !requestedIds.has(id)) {
          try {
            const fxCloses = conversion ? await fxHistory(conversion) : null;
            const response = await historyOf(instrument.symbol, instrument.exchange || quote?.listingExchangeName || "");
            const resolved = validateOptionCloseMark(
              response,
              instrument,
              quote,
              now,
              conversion && fxCloses
                ? { listingCurrency: conversion.listingCurrency, divisor: conversion.divisor, fx: fxCloses }
                : undefined,
            );
            const hasFreshQuote = Boolean(quote && !quote.stale);
            histories[index] = {
              ...entry,
              currency: quote?.currency ?? resolved.closeMark.currency,
              closes: resolved.closes,
              asOf: resolved.asOf,
              closeMark: hasFreshQuote ? null : resolved.closeMark,
            };
          } catch (error) {
            if (isAccessDenied(error) || signal?.aborted) throw error;
          }
          continue;
        }
        // A factor proxy keeps its id, which the model looks it up by, and is read on the venue its quote named.
        const venue = factorVenues.get(id);
        const listing = venue ? { ...instrument, exchange: venue } : instrument;
        // Whether its closes' request failed, which asked again may answer; an answer without them, or a pair's FX, is a reason.
        let requesting = false;
        try {
          const fxCloses = conversion ? await fxHistory(conversion) : null;
          requesting = true;
          const response = await historyOf(listing.symbol, listing.exchange || quote?.listingExchangeName || "");
          requesting = false;
          const { latestClose, fxBridged, cadenceError, ...resolved } = validateRiskHistory(
            response,
            listing,
            quote,
            now,
            conversion && fxCloses
              ? { listingCurrency: conversion.listingCurrency, divisor: conversion.divisor, fx: fxCloses }
              : undefined,
            { estimate, returnsSince: startDate },
          );
          if (conversion && fxCloses) {
            // A current quote marks at the current rate; without one, or without
            // a rate, the latest close at its own date's FX close does.
            const current = quote && !quote.stale ? usdQuote(instruments[index]![0]) : null;
            const fxClose = current ? null : bridgedFxClose((day) => fxCloses.closes.get(day), latestClose.date);
            histories[index] = {
              ...entry,
              ...resolved,
              quote: current,
              currency: "USD",
              closeMark: current ? null : { ...latestClose, currency: "USD", ...(fxClose ? { fxClose } : {}) },
              converted: {
                currency: conversion.listingCurrency, fxAsOf: fxCloses.asOf, ...(fxBridged?.length ? { fxBridged } : {}),
              },
              error: cadenceError,
            };
            continue;
          }
          histories[index] = {
            ...entry,
            currency: quote?.currency ?? resolved.closeMark?.currency ?? null,
            ...resolved,
            error: cadenceError,
          };
        } catch (error) {
          if (isAccessDenied(error) || signal?.aborted) throw error;
          histories[index] = { ...entry, error: message(error), ...(requesting ? { loadFailed: true as const } : {}) };
        }
      }
    }),
  );
  const [, fred, accountFx] = await Promise.all([
    historyWork,
    fredWork,
    accountWork,
  ]);
  signal?.throwIfAborted();
  for (const [index, result] of fred.entries()) {
    if (result.status === "rejected") {
      if (isAccessDenied(result.reason)) throw result.reason;
      warnings.push(
        `${index ? "Volatility" : "Treasury yield"}: ${message(result.reason)}`,
      );
    }
  }
  return {
    histories,
    yields: fred[0]!.status === "fulfilled" ? fred[0]!.value : null,
    volatility: fred[1]!.status === "fulfilled" ? fred[1]!.value : null,
    fetchedAt: now.toISOString(),
    warnings,
    fxRates,
    fxRateTimes,
    ...(accountFx ? { accountFx } : {}),
  };
}
/**
 * What changes the requests: identity, size, whether a holding can enter the
 * basket, and an account currency other than USD (whose daily FX the load adds).
 */
const cacheKey = (holdings: readonly RiskHoldingRequest[], accountCurrency: string, cashCurrencies: readonly string[]) =>
  [
    ...new Set(
      holdings.map(
        (row) => `${riskInstrumentId(row)}|${row.quantity ?? ""}|${row.currency ?? ""}|${row.unsupported ? 1 : 0}|${row.option ? 1 : 0}|${row.estimate ? 1 : 0}|${row.estimateStart ?? ""}`,
      ),
    ),
  ].sort().join(",") + (accountCurrency === "USD" ? "" : `@${accountCurrency}`)
  + (cashCurrencies.length ? `+${[...new Set(cashCurrencies)].sort().join(",")}` : "");
export async function loadPortfolioRiskMarket(
  holdings: readonly RiskHoldingRequest[],
  force = false,
  accountCurrency = "USD",
  cashCurrencies: readonly string[] = [],
) {
  const { payload, stale, refreshError } = await loadCloudResource(
    portfolioRiskCache,
    cacheKey(holdings, accountCurrency, cashCurrencies),
    () => fetchPortfolioRiskMarket(holdings, undefined, undefined, undefined, accountCurrency, cashCurrencies),
    { force },
  );
  return {
    ...payload,
    warnings: [
      ...payload.warnings,
      ...(stale ? ["Cached portfolio risk market observations are stale."] : []),
      ...(refreshError ? [refreshError] : []),
    ],
  };
}
