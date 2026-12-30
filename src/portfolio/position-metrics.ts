import type { TickerPosition, TickerRecord } from "../types/ticker";
import type { Quote } from "../types/financials";
import type { PriceBasis } from "../types/instrument";
import { resolvePriceBasis } from "../market-data/market/price-basis";
import { getActiveQuoteDisplay, type ActiveQuoteDisplay } from "../market-data/market/status";
import { heldCurrencyUnit, resolveCurrencyUnit } from "../utils/currency-units";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { parseOptionTicker } from "../utils/options";
import { isFuturesTicker } from "./futures-positions";
import { classifyInstrumentType } from "../tickers/instrument-kind";
import { isCurrencyPairListing } from "../utils/fx-market-hours";
import { portfolioExchange } from "./display-ticker";

/** Standard US equity/ETF/index OCC listed option contract multiplier (100 shares per contract). */
const OPTION_STANDARD_MULTIPLIER = 100;

export interface PortfolioPositionMetrics {
  positionCurrency: string;
  positionCount: number;
  hasShorts: boolean;
  totalShares: number;
  totalCost: number;
  /** Every nonzero lot has a finite source cost, independently of FX conversion. */
  hasCostBasis: boolean;
  /** Common source convention for displaying raw cost/mark; null is unknown or mixed. */
  priceBasis: PriceBasis | null;
  /** Signed cost basis, for net market value minus cost P&L. */
  signedCost: number;
  totalCostUnits: number;
  totalPriceUnits: number;
  grossPriceUnits: number;
  multiplierHint: number;
  /** Listed option contracts are valued at the two-sided midpoint when one is quoted. */
  valuesAtMark: boolean;
  /** A listed option contract: valued per contract with its deliverable multiplier (100 for standard OCC contracts). */
  isOption: boolean;
  /** A futures contract: valued per contract, at its settlement on the regular-close basis. */
  isFuture: boolean;
  /**
   * A future, a CFD or a broker's currency pair: its contract value is no money held. Only its P&L is, so that alone
   * moves the account's equity and moves with the currency, never the notional.
   */
  isNotional: boolean;
  /**
   * A futures lot states no contract size, so it has no current value, cost
   * or P&L of its own (a broker's snapshot still values it): never valued at 1x.
   */
  unknownContractSize: boolean;
  brokerMktValue: number;
  brokerNetMktValue: number;
  hasBrokerMktValue: boolean;
  brokerPnl: number;
  hasBrokerPnl: boolean;
  brokerMarkPrice: number | undefined;
  pnlLots: { signedCost: number; priceUnits: number; direction: 1 | -1; brokerMarketValue: number | null; brokerPnl: number | null }[];
}

/** Listed option categories, including options on futures, valued at their mark. */
const OPTION_CATEGORIES = new Set(["OPT", "OPTION", "OPTIONS", "FOP"]);

function isNotionalHolding(ticker: TickerRecord, positions: readonly TickerPosition[]): boolean {
  const { ticker: symbol, assetCategory } = ticker.metadata;
  if (isFuturesTicker(ticker) || assetCategory?.trim().toUpperCase() === "CFD") return true;
  // A pair typed in by hand can stand for the currency itself, such as euros in a bank, which is money held.
  return positions.length > 0 && positions.every(({ broker }) => broker !== "manual")
    && (classifyInstrumentType(assetCategory) === "currency"
      || isCurrencyPairListing(symbol, portfolioExchange(ticker.metadata) ?? undefined));
}

/** Equity/ETF/index option categories eligible for the standard 100-share OCC deliverable default (excludes FOP). */
const STANDARD_OCC_OPTION_CATEGORIES = new Set(["OPT", "OPTION", "OPTIONS"]);

/** Venues on which standard US OCC listed equity/ETF/index options trade (empty when unattributed). */
const STANDARD_OCC_OPTION_VENUES = new Set([
  "OPTIONS", "OPR", "OPRA", "OCC", "SMART", "CBOE", "CBOE2", "PHLX", "ISE", "BOX", "MIAX", "EDGX", "MEMX",
  "NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "PSE", "US",
]);

type OptionIdentityTicker = {
  metadata: Pick<TickerRecord["metadata"], "ticker" | "assetCategory">
    & Partial<Pick<TickerRecord["metadata"], "exchange" | "currency">>;
};

type MultiplierPosition = Pick<
  TickerPosition,
  "multiplier" | "broker" | "brokerContractId" | "brokerInstanceId" | "brokerAccountId" | "marketValue" | "markPrice" | "unrealizedPnl"
>;

/** Whether a lot carries broker identity or broker snapshot fields whose cost/value convention must not be silently rescaled. */
function isBrokerSourcedPosition(position: MultiplierPosition): boolean {
  return Boolean(
    (position.broker && position.broker !== "manual")
    || position.brokerContractId != null
    || position.brokerInstanceId
    || position.brokerAccountId
    || Number.isFinite(position.marketValue)
    || Number.isFinite(position.markPrice)
    || Number.isFinite(position.unrealizedPnl),
  );
}

/** Whether a ticker record represents a listed option contract (by category, OPTIONS/OPRA venue, or uncategorized OCC symbol). */
export function isOptionTicker(ticker: OptionIdentityTicker): boolean {
  const category = ticker.metadata.assetCategory?.trim().toUpperCase() ?? "";
  if (category) return OPTION_CATEGORIES.has(category);
  const { symbol, exchange: keyExchange } = parsePublicTickerKey(ticker.metadata.ticker);
  const exchange = canonicalExchange(portfolioExchange(ticker.metadata) || keyExchange);
  if (exchange === "OPTIONS" || exchange === "OPR" || exchange === "OPRA") return true;
  return parseOptionTicker(symbol) !== null;
}

/**
 * Default contract multiplier for standard US OCC listed equity/ETF/index options (100 shares/contract).
 * Options on futures (FOP), non-option categories, futures/non-US venues, non-USD contracts,
 * adjusted/mini roots ending in a digit (such as AAPL7 or AVGO1), and non-OCC contracts return null
 * so they are never silently scaled to 100 without an explicit multiplier.
 */
export function defaultOptionContractMultiplier(ticker: OptionIdentityTicker): number | null {
  const category = ticker.metadata.assetCategory?.trim().toUpperCase() ?? "";
  if (category && !STANDARD_OCC_OPTION_CATEGORIES.has(category)) return null;
  if (isFuturesTicker(ticker)) return null;
  const { symbol, exchange: keyExchange } = parsePublicTickerKey(ticker.metadata.ticker);
  const saved = portfolioExchange(ticker.metadata);
  if (saved === null) return null;
  const rawExchange = saved.trim() || keyExchange;
  if (rawExchange) {
    const venue = canonicalExchange(rawExchange);
    if (venue && !STANDARD_OCC_OPTION_VENUES.has(venue)) return null;
  }
  const currency = ticker.metadata.currency?.trim().toUpperCase();
  if (currency && currency !== "USD") return null;
  const parsed = parseOptionTicker(symbol);
  if (!parsed || /\d$/.test(parsed.underlying)) return null;
  return OPTION_STANDARD_MULTIPLIER;
}

/** Short deliverable label beside an option contract count, e.g. "100 sh". */
export function optionContractSizeLabel(multiplier: number): string {
  return `${multiplier.toLocaleString("en-US")} sh`;
}

function isListedOption(ticker: TickerRecord): boolean {
  return isOptionTicker(ticker);
}

function hasContractMultiplier(multiplier: number | undefined): multiplier is number {
  return typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier > 0;
}

/**
 * What one unit of a lot is worth in prices: its explicit contract multiplier first; 100 for a
 * manual standard US OCC equity/ETF/index option without an explicit multiplier; 1 for a share,
 * a broker-sourced option without an explicit multiplier (preserving broker per-contract cost
 * semantics), or a non-standard option; and null for a future that states none, which counts
 * contracts of an unknown size and so is never valued at 1x.
 */
export function positionContractMultiplier(
  ticker: OptionIdentityTicker,
  position: MultiplierPosition,
): number | null {
  if (hasContractMultiplier(position.multiplier)) return position.multiplier;
  if (isFuturesTicker(ticker)) return null;
  if (isBrokerSourcedPosition(position)) return 1;
  return defaultOptionContractMultiplier(ticker) ?? 1;
}

/**
 * Whether a future is held, in `activeTab` or anywhere, in a lot with no contract size and no broker
 * value: it is not valued, and readers leave it out by name rather than total it at one unit a contract.
 */
export function hasUnknownFuturesContractSize(ticker: TickerRecord, activeTab: string | undefined): boolean {
  return ticker.metadata.positions.some((position) => (!activeTab || position.portfolio === activeTab) && position.shares !== 0
    && positionContractMultiplier(ticker, position) === null && !Number.isFinite(position.marketValue));
}

/** An option lot without a contract multiplier whose deliverable cannot be inferred from a manual
 * standard US OCC equity/ETF/index contract (such as an adjusted contract, an option on futures,
 * or a broker-sourced lot omitting multiplier) is valued per unit and flagged. */
export function hasUnknownOptionMultiplier(ticker: TickerRecord, activeTab: string | undefined): boolean {
  return isListedOption(ticker) && ticker.metadata.positions.some((position) =>
    (!activeTab || position.portfolio === activeTab) && position.shares !== 0
    && !hasContractMultiplier(position.multiplier)
    && (isBrokerSourcedPosition(position) || defaultOptionContractMultiplier(ticker) === null));
}

/**
 * Whether every held lot is a manual option lot whose contract multiplier is explicit or safely
 * inferred (standard US OCC equity/ETF/index). Broker-sourced lots and options with unknown
 * multipliers return false so fallback close pricing never overrides a broker snapshot or values
 * an unknown contract at 1x.
 */
export function hasManualOptionClosePricing(
  ticker: OptionIdentityTicker,
  lots: readonly MultiplierPosition[],
): boolean {
  if (!isOptionTicker(ticker) || lots.length === 0) return false;
  const inferred = defaultOptionContractMultiplier(ticker);
  return lots.every(
    (lot) => !isBrokerSourcedPosition(lot) && (hasContractMultiplier(lot.multiplier) || inferred !== null),
  );
}

export function signedPositionDirection(position: { shares: number; side?: "long" | "short" }): 1 | -1 {
  if (position.side === "short") return -1;
  if (position.side === "long") return 1;
  return position.shares < 0 ? -1 : 1;
}

function resolvePositionCostMultiplier(position: TickerRecord["metadata"]["positions"][number], priceMultiplier: number): number {
  if (priceMultiplier === 1 || !Number.isFinite(priceMultiplier)) return priceMultiplier;
  if (position.marketValue == null || position.unrealizedPnl == null
    || typeof position.avgCost !== "number" || !Number.isFinite(position.avgCost)) return priceMultiplier;

  const costWithoutMultiplier = Math.abs(position.shares) * position.avgCost;
  const costWithMultiplier = costWithoutMultiplier * priceMultiplier;
  const direction = signedPositionDirection(position);
  const marketValue = Math.abs(position.marketValue);
  const withoutMultiplierError = Math.abs(direction * (marketValue - costWithoutMultiplier) - position.unrealizedPnl);
  const withMultiplierError = Math.abs(direction * (marketValue - costWithMultiplier) - position.unrealizedPnl);
  // Some broker derivative feeds report avgCost already scaled to the contract.
  return withoutMultiplierError < withMultiplierError ? 1 : priceMultiplier;
}

/**
 * The rate a lot's cost converts at when valued in `valuationCurrency`: the one it was bought at
 * (`costFxRate`), when that rate converts into this very currency and the lot is held in another.
 */
export function lotCostFxRate(
  position: Pick<TickerPosition, "costFxRate" | "costFxCurrency">,
  positionCurrency: string,
  valuationCurrency: string,
): number | null {
  const rate = position.costFxRate;
  const into = position.costFxCurrency?.trim();
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || !into) return null;
  return into === valuationCurrency.trim() && !sameCurrency(positionCurrency, into) ? rate : null;
}

/** Two currency codes in one currency, its minor units included: GBp is GBP, USX is USD. */
export function sameCurrency(left: string, right: string): boolean {
  return heldCurrencyUnit(left).currency === heldCurrencyUnit(right).currency;
}

/**
 * Whether a lot's cost, valued in `valuationCurrency`, converts at today's rate: it is held in another
 * currency and no rate from when it was bought applies, so its P&L leaves out the currency's move since.
 */
export function lotCostAtTodaysRate(
  position: Pick<TickerPosition, "costFxRate" | "costFxCurrency">,
  positionCurrency: string,
  valuationCurrency: string,
): boolean {
  return !!positionCurrency.trim() && !sameCurrency(positionCurrency, valuationCurrency)
    && lotCostFxRate(position, positionCurrency, valuationCurrency) === null;
}

export function getPortfolioPositionMetrics(
  ticker: TickerRecord,
  activeTab: string | undefined,
  fallbackCurrency: string,
  valuation?: { currency: string; convert: (value: number, currency: string) => number },
  /** Independent candidate quote: its convention must not come from stored cost/mark. */
  quote?: Quote | null,
): PortfolioPositionMetrics {
  const positions = ticker.metadata.positions.filter((position) =>
    (!activeTab || position.portfolio === activeTab) && position.shares !== 0,
  );
  const currencyFor = (position: typeof positions[number]) =>
    position.priceBasis === "percent-of-par" || ticker.metadata.assetCategory?.trim().toUpperCase() === "BOND"
      ? position.currency?.trim() || ticker.metadata.currency?.trim() || ""
      : position.currency?.trim() || fallbackCurrency;
  const currencies = new Set(positions.map(currencyFor));
  const bases = new Set(positions.map(position => resolvePriceBasis(position.priceBasis, ticker.metadata.assetCategory)));
  const priceBasis = bases.size === 0 ? resolvePriceBasis(undefined, ticker.metadata.assetCategory) : bases.size === 1 ? [...bases][0]! : null;
  const positionCurrency = valuation?.currency ?? (currencies.size > 1 ? "Mixed" : [...currencies][0] ?? fallbackCurrency);
  const isOption = isListedOption(ticker);
  const isFuture = isFuturesTicker(ticker);
  const convert = (value: number, position: typeof positions[number]) => {
    const currency = currencyFor(position);
    if (!currency) return Number.NaN;
    return valuation ? valuation.convert(value, currency) : currencies.size > 1 ? Number.NaN : value;
  };
  // A cost converts at the rate the lot was bought at, when it has one into the valuation's currency.
  const convertCost = (value: number, position: typeof positions[number]) => {
    const bought = valuation ? lotCostFxRate(position, currencyFor(position), valuation.currency) : null;
    return bought !== null ? value * bought : convert(value, position);
  };
  const metrics: PortfolioPositionMetrics = {
    positionCurrency, positionCount: positions.length, hasShorts: false,
    totalShares: 0, totalCost: 0, hasCostBasis: positions.length > 0, priceBasis, signedCost: 0, totalCostUnits: 0,
    totalPriceUnits: 0, grossPriceUnits: 0, multiplierHint: 1,
    valuesAtMark: isOption,
    isOption,
    isFuture,
    isNotional: isNotionalHolding(ticker, positions),
    unknownContractSize: false,
    brokerMktValue: 0, brokerNetMktValue: 0, hasBrokerMktValue: positions.length > 0,
    brokerPnl: 0, hasBrokerPnl: positions.length > 0,
    brokerMarkPrice: positions.length === 1 && priceBasis ? positions[0]?.markPrice : undefined,
    pnlLots: [],
  };
  for (const position of positions) {
    const direction = signedPositionDirection(position);
    const magnitude = Math.abs(position.shares);
    const basis = resolvePriceBasis(position.priceBasis, ticker.metadata.assetCategory);
    // A futures lot counts contracts: without a contract size it has no unit to value.
    const knownMultiplier = positionContractMultiplier(ticker, position);
    const unknownSize = knownMultiplier === null;
    const contractMultiplier = knownMultiplier ?? Number.NaN;
    // Nominal face already includes the amount held. Keep the supplied contract
    // multiplier as metadata; it must not scale percent-of-par money again.
    const priceMultiplier = basis === "percent-of-par" ? .01 : basis === "per-unit" ? contractMultiplier : Number.NaN;
    const costMultiplier = basis === "percent-of-par" ? .01 : basis === "per-unit" ? resolvePositionCostMultiplier(position, contractMultiplier) : Number.NaN;
    const quoteBasis = quote ? resolvePriceBasis(quote.priceBasis,
      basis === "percent-of-par" || ticker.metadata.assetCategory?.toUpperCase() === "BOND" ? "BOND" : quote.instrumentType) : basis;
    const nominalCurrency = resolveCurrencyUnit(currencyFor(position));
    const quoteCurrency = resolveCurrencyUnit(quote?.currency || "");
    const compatiblePar = !quote || quoteBasis !== "percent-of-par"
      || basis === "percent-of-par" && !!nominalCurrency.currency
        && nominalCurrency.currency === quoteCurrency.currency && nominalCurrency.divisor === quoteCurrency.divisor;
    // A broker option lot without an explicit multiplier carries contract-scaled broker totals;
    // keep its broker snapshot instead of rescaling a per-share quote at 1x.
    const brokerOptionWithoutMultiplier =
      isOption && isBrokerSourcedPosition(position) && !hasContractMultiplier(position.multiplier);
    const quoteMultiplier = basis === null || quoteBasis === null || !compatiblePar || brokerOptionWithoutMultiplier ? Number.NaN
      : quoteBasis === "percent-of-par" ? .01 : basis === "percent-of-par" ? 1 : contractMultiplier;
    const hasCost = basis !== null && !!currencyFor(position) && typeof position.avgCost === "number" && Number.isFinite(position.avgCost)
      && Number.isFinite(costMultiplier);
    const cost = hasCost ? magnitude * position.avgCost! * costMultiplier : Number.NaN;
    metrics.hasCostBasis &&= hasCost;
    metrics.hasShorts ||= direction < 0;
    metrics.unknownContractSize ||= unknownSize && !Number.isFinite(position.marketValue);
    if (Number.isFinite(contractMultiplier)) metrics.multiplierHint = Math.max(metrics.multiplierHint, contractMultiplier);
    metrics.totalShares += magnitude * direction;
    metrics.totalCost += convertCost(cost, position);
    metrics.signedCost += direction * convertCost(cost, position);
    metrics.totalCostUnits += magnitude * costMultiplier;
    metrics.totalPriceUnits += magnitude * quoteMultiplier * direction;
    metrics.grossPriceUnits += magnitude * quoteMultiplier;

    // Normalize each lot before summing: broker values may be signed, and a
    // complete snapshot for one account cannot stand in for another missing lot.
    const marketValue = Number.isFinite(position.marketValue) ? Math.abs(position.marketValue!)
      : Number.isFinite(position.markPrice) && Number.isFinite(priceMultiplier) ? magnitude * priceMultiplier * position.markPrice!
      : Number.isFinite(position.unrealizedPnl) && Number.isFinite(cost) ? cost + direction * position.unrealizedPnl!
      : null;
    const pnl = Number.isFinite(position.unrealizedPnl) ? position.unrealizedPnl!
      : marketValue != null && Number.isFinite(cost) ? direction * (marketValue - cost) : null;
    if (marketValue == null || !Number.isFinite(marketValue)) metrics.hasBrokerMktValue = false;
    else {
      metrics.brokerMktValue += convert(marketValue, position);
      metrics.brokerNetMktValue += direction * convert(marketValue, position);
    }
    if (pnl == null || !Number.isFinite(pnl)) metrics.hasBrokerPnl = false;
    else metrics.brokerPnl += convert(pnl, position);
    metrics.pnlLots.push({
      signedCost: direction * convertCost(cost, position),
      priceUnits: magnitude * quoteMultiplier * direction,
      direction,
      brokerMarketValue: marketValue != null && Number.isFinite(marketValue) ? convert(marketValue, position) : null,
      brokerPnl: pnl != null && Number.isFinite(pnl) ? convert(pnl, position) : null,
    });
  }
  return metrics;
}

/** A thin contract's last print can be hours old while its market moves. */
function optionMarkDisplay(quote: Quote, active: ActiveQuoteDisplay): ActiveQuoteDisplay | null {
  const { bid, ask } = quote;
  if (typeof bid !== "number" || typeof ask !== "number" || !Number.isFinite(bid) || !Number.isFinite(ask)
    || bid < 0 || ask <= 0 || ask < bid) return null;
  const printInsideMarket = active.price >= bid && active.price <= ask;
  const printPredatesQuote = typeof quote.lastTradeTime === "number" && Number.isFinite(quote.lastTradeTime)
    && quote.lastTradeTime < quote.lastUpdated;
  if (!printInsideMarket && !printPredatesQuote) return null;
  const mark = (bid + ask) / 2;
  const reference = typeof active.change === "number" && Number.isFinite(active.change)
    ? active.price - active.change : quote.previousClose;
  if (reference == null || !Number.isFinite(reference)) return { price: mark };
  const change = mark - reference;
  return { price: mark, change, changePercent: reference > 0 ? change / reference * 100 : undefined };
}

/** Only a compatible, finite quote may replace independently usable broker
 * totals. This is the valuation price: an option's mark rather than its last. */
export function getPortfolioQuoteDisplay(metrics: PortfolioPositionMetrics, quote: Quote | null | undefined): ActiveQuoteDisplay | null {
  const displayed = getActiveQuoteDisplay(quote);
  const active = displayed && metrics.valuesAtMark ? optionMarkDisplay(quote!, displayed) ?? displayed : displayed;
  return active && Number.isFinite(active.price)
    && (metrics.positionCount === 0 || metrics.pnlLots.some(lot => Number.isFinite(lot.priceUnits))) ? active : null;
}

/** Select compatible current prices or independent snapshot totals per lot. */
export function resolvePortfolioMarketValue(metrics: PortfolioPositionMetrics, currentUnitPrice?: number | null): { gross: number; net: number } | null {
  if (metrics.positionCount === 0) return null;
  let gross = 0;
  let net = 0;
  for (const lot of metrics.pnlLots) {
    const current = currentUnitPrice != null && Number.isFinite(currentUnitPrice)
      ? Math.abs(lot.priceUnits) * currentUnitPrice : Number.NaN;
    const value = Number.isFinite(current) ? current : lot.brokerMarketValue;
    if (value === null || !Number.isFinite(value)) return null;
    gross += value;
    net += lot.direction * value;
  }
  return Number.isFinite(gross) && Number.isFinite(net) ? { gross, net } : null;
}

export interface PortfolioPositionPnl {
  value: number | null;
  basis: "quote-and-cost" | "broker-snapshot" | "mixed" | "unavailable";
}

export function portfolioPnlLabel(bases: Iterable<PortfolioPositionPnl["basis"]>): string {
  const sources = new Set(bases);
  if (sources.has("mixed") || (sources.has("broker-snapshot") && sources.has("quote-and-cost"))) return "Mixed P&L";
  return sources.has("broker-snapshot") ? "Broker P&L" : "P&L";
}

/** A current quote cannot establish missing acquisition cost or refresh a broker P&L snapshot. */
export function resolvePortfolioPositionPnl(
  metrics: PortfolioPositionMetrics,
  currentUnitPrice?: number | null,
): PortfolioPositionPnl {
  if (metrics.pnlLots.length === 0) return { value: null, basis: "unavailable" };
  let total = 0;
  const bases = new Set<"quote-and-cost" | "broker-snapshot">();
  for (const lot of metrics.pnlLots) {
    const currentPnl = typeof currentUnitPrice === "number" && Number.isFinite(currentUnitPrice)
      ? currentUnitPrice * lot.priceUnits - lot.signedCost : Number.NaN;
    if (Number.isFinite(currentPnl)) {
      total += currentPnl;
      bases.add("quote-and-cost");
    } else if (lot.brokerPnl !== null && Number.isFinite(lot.brokerPnl)) {
      total += lot.brokerPnl;
      bases.add("broker-snapshot");
    } else return { value: null, basis: "unavailable" };
  }
  return Number.isFinite(total)
    ? { value: total, basis: bases.size > 1 ? "mixed" : [...bases][0]! }
    : { value: null, basis: "unavailable" };
}

export function portfolioPnlPercent(value: number | null, costBasis: number): number | null {
  const percent = value !== null && Number.isFinite(value) && Number.isFinite(costBasis) && costBasis !== 0
    ? value / costBasis * 100 : Number.NaN;
  return Number.isFinite(percent) ? percent : null;
}
