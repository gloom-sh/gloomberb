import { listingCurrency, portfolioQuote } from "../../../../../portfolio/valuation-quote";
import { type BaseConversion } from "../../../../../cli/base-converter";
import { quotedFxPair } from "../../../../../utils/currency-pair";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import { formatFxRate } from "../../../../../cli/fx-pair";
import { formatPercentRaw } from "../../../../../utils/format";
import {
  dayMoveBasisLabel,
  futuresQuoteFromSettle,
  quoteChangeBasis,
  type QuoteChangeBasis,
} from "../../../../../market-data/market/change-basis";
import {
  getPortfolioPositionMetrics,
  lotCostAtTodaysRate,
  lotCostFxRate,
  resolvePortfolioMarketValue,
  resolvePortfolioPositionPnl,
} from "../../../../../portfolio/position-metrics";
import {
  getPortfolioValuationDisplay,
  getPortfolioValuationTime,
  valuationTimeIso,
  valuesAtNominalPrice,
  valuesAtSettlement,
  type PortfolioValuationBasis,
} from "../../../../../portfolio/valuation-basis";
import {
  futuresSettlementDisplay,
  isFuturesTicker,
  withFuturesContractSize,
  type PortfolioFuturesTerms,
} from "../../../../../portfolio/futures-positions";
import {
  purchaseDateCostFxReading,
  withPurchaseDateCostFx,
  type PurchaseDateCostFx,
} from "../../../../../portfolio/cost-fx";
import { formatReaderMoment } from "../../../../../utils/utc-time";
import {
  extendedPrintSession,
  getActiveQuoteDisplay,
  quoteHeadlineTime,
  type ActiveQuoteDisplay,
  type ExtendedSession,
  type ExtendedSessionDisplay,
} from "../../../../../market-data/market/status";
import type { Portfolio, TickerPosition, TickerRecord } from "../../../../../types/ticker";
import { portfolioDisplayTicker } from "../../../../../portfolio/display-ticker";
import { reportedQuoteVolume } from "../../../../../market-data/market/index-level";
import type { BrokerAccount } from "../../../../../types/trading";
import {
  buildPortfolioAllocation,
  formatAllocationMoney,
  resolvePortfolioCash,
  weightBasisNote,
  type AllocationHolding,
  type PortfolioAllocation,
} from "../../../../../portfolio/allocation";
import {
  type CollectionQuote,
  collectionQuoteHeadline,
  listingColumns,
  quoteMoveColumns,
  extendedQuoteFields,
  extendedTimeField,
} from "./collection-quotes";
import { type PortfolioValuationPriceKind, quotePriceKindField } from "./valuation-basis";

/** One ticker of a portfolio: a valued position, or the ticker alone when it holds none. */
export interface PortfolioPositionValue {
  ticker: TickerRecord;
  quote: CollectionQuote | undefined;
  /** The live print, extended hours included. */
  activeQuote: ReturnType<typeof getActiveQuoteDisplay> | null;
  /** The regular quote for exports and comparisons with extended prints. */
  headline: ActiveQuoteDisplay | null;
  /** A pre-market or after-hours print, from the close in `headline`. */
  extended: ExtendedSessionDisplay | null;
  /** Null for a ticker kept in the portfolio without an open position. */
  position: TickerPosition | null;
  metrics: ReturnType<typeof getPortfolioPositionMetrics> | null;
  /** Unrealized P&L in the portfolio's currency. */
  pnl: number | null;
  /** The price the position is valued at, on the valuation's basis, and when it is from. */
  valuation: PortfolioValuationFields;
  /**
   * The position's move over the day of that price, in the portfolio's
   * currency, and its value at the close before; null when either is unknown.
   * A holding in another currency is worth its value before at the previous
   * FX close, so the move holds the currency's own (`fx`, 0 in the book's).
   */
  dayMove: { change: number; previousValue: number; fx: number } | null;
  /** The `portfolio show --json` row. */
  row: Record<string, unknown>;
  /** A future's contract size and settlement from its terms; null for any other holding. */
  futures: PortfolioFuturesTerms | null;
  /**
   * Only on a lot held in another currency than the portfolio's: the rate its
   * cost converted at (one unit of its currency in the portfolio's, when
   * bought), with provenance (`close` + actual close observation date when read
   * from purchase-date FX history, `manual` or `blended` for known inputs,
   * `saved` for legacy rates with no source), or null
   * when it converted at today's rate.
   */
  costFx?: { rate: number; currency: string; source: "close" | "saved" | "manual" | "blended"; date?: string } | null;
  /** The conversion used for this lot, including the current-rate fallback, in its original units. */
  appliedCostRate?: number;
}

/** What a row's value is priced at: exported after every other field, so existing columns keep their places. */
interface PortfolioValuationFields {
  valuationBasis: PortfolioValuationBasis;
  /** In the quote's currency. */
  valuationPrice: number | null;
  /** An ISO instant in UTC, or an ISO date for a close whose hour the venue's calendar does not give. */
  valuationAsOf: string | null;
  /**
   * Only on a future valued at its exchange settlement, which `valuationAsOf`
   * dates by its session, and on a holding at its venue's nominal price,
   * nothing having traded, dated by the session it is that price for.
   */
  valuationPriceKind?: PortfolioValuationPriceKind;
}

export interface PortfolioValuation {
  basis: PortfolioValuationBasis;
  positions: PortfolioPositionValue[];
  /** One per ticker, for weights and targets. */
  holdings: AllocationHolding[];
  totalPnl: number;
  unavailablePnl: Set<string>;
  unavailableCost: Set<string>;
  unavailableMarketValue: Set<string>;
  brokerPnlSymbols: Set<string>;
  /** Futures held without a contract size: no value, cost or P&L, said once instead of as each. */
  unknownContractSize: Set<string>;
  /** Futures valued at the close without a confirmed settlement to value them at. */
  unsettled: Set<string>;
  /**
   * Holdings in another currency whose cost converts at today's rate: no
   * purchase date or cost FX rate was entered (`costFxUndated`), or the
   * date's FX close could not be read (`costFxUnread`).
   */
  costAtTodaysRate: Set<string>;
  costFxUndated: Set<string>;
  costFxUnread: Set<string>;
  /** Long and short market value of the priced lots, and their net and gross, in the portfolio's currency. */
  exposure: PortfolioExposure;
}

/** A book's exposure: what its longs and its shorts are worth (short negative), net and gross. */
export interface PortfolioExposure {
  long: number;
  short: number;
  net: number;
  gross: number;
}

/** The exposure of lots at their signed market values; an unpriced lot (null) is left out, as the total leaves it. */
function portfolioExposure(values: Iterable<number | null | undefined>): PortfolioExposure {
  let long = 0;
  let short = 0;
  let net = 0;
  let gross = 0;
  for (const value of values) {
    if (value == null || !Number.isFinite(value)) continue;
    // Keep lot order for both totals. Combining the two sides first can round away fractional values.
    net += value;
    gross += Math.abs(value);
    if (value >= 0) long += value;
    else short += value;
  }
  return { long, short, net, gross };
}

/**
 * What a book says of holdings in another currency whose cost converts at
 * today's rate, which leaves the currency's move since purchase out of their
 * P&L: those with no purchase date or rate, and those whose date's FX close
 * could not be read. `named` lists them as the table names its rows.
 */
export function costAtTodaysRateNotes(valuation: Pick<PortfolioValuation, "costFxUndated" | "costFxUnread">,
  named: (symbols: Iterable<string>) => string): string[] {
  const undated = valuation.costFxUndated;
  return [
    ...undated.size ? [`Cost converted at today's rate for ${named(undated)}; give portfolio position set a --date or --cost-fx to use the rate when bought.`] : [],
    ...valuation.costFxUnread.size ? [`Cost converted at today's rate for ${named(valuation.costFxUnread)}: the FX close of the purchase date could not be read.`] : [],
  ];
}

/** Cost FX is quoted per unit of the lot, independently of the market quote's currency. */
export function costFxColumns(
  entry: Pick<PortfolioPositionValue, "costFx" | "appliedCostRate" | "metrics">,
  into: string,
  marks: readonly BaseConversion[],
) {
  const from = entry.metrics?.positionCurrency;
  if (!from || entry.costFx === undefined) return {};
  const rate = entry.metrics?.hasCostBasis ? entry.appliedCostRate : undefined;
  const applied = rate != null && Number.isFinite(rate) && rate > 0 ? rate : null;
  const current = entry.costFx === null && applied !== null;
  const unit = heldCurrencyUnit(from).currency;
  const mark = current ? marks.find((item) => item.currency === unit && item.baseCurrency === into) : undefined;
  return {
    // Keep the original acquisition fields null for lots converted at today's rate.
    costFxRate: entry.costFx?.rate ?? null,
    costFxCurrency: entry.costFx?.currency ?? null,
    costFxSource: entry.costFx?.source ?? (applied === null ? "unavailable" : "current"),
    costFxDate: entry.costFx?.date ?? null,
    costFxFromCurrency: from,
    costFxToCurrency: into,
    costFxAppliedRate: applied,
    costFxAppliedRateExact: applied === null ? null : String(applied),
    ...(current ? { costFxAsOf: mark?.asOf != null ? new Date(mark.asOf).toISOString() : null, costFxStale: mark?.stale ?? null } : {}),
  };
}

/**
 * Formats a foreign lot's cost-basis FX rate (quoted in standard market convention)
 * with its observed FX close date when sourced from daily close history, or a
 * recorded marker when stored on the lot; null for same-currency or today's-rate lots.
 */
const COST_FX_DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function costBasisFxLabel(entry: Pick<PortfolioPositionValue, "costFx" | "metrics">): string | null {
  if (!entry.costFx || !entry.metrics?.positionCurrency) return null;
  const fromUnit = heldCurrencyUnit(entry.metrics.positionCurrency);
  const intoUnit = heldCurrencyUnit(entry.costFx.currency);
  if (fromUnit.currency === intoUnit.currency) return null;
  const majorRate = entry.costFx.rate * (fromUnit.divisor / intoUnit.divisor);
  if (!Number.isFinite(majorRate) || majorRate <= 0) return null;
  const quoted = quotedFxPair(fromUnit.currency, intoUnit.currency, majorRate);
  const closeDate = entry.costFx.source === "close" ? entry.costFx.date?.trim() : undefined;
  const parsed = closeDate && /^\d{4}-\d{2}-\d{2}$/.test(closeDate)
    ? Date.parse(`${closeDate}T00:00:00Z`)
    : Number.NaN;
  const qualifier = Number.isFinite(parsed)
    ? ` · ${COST_FX_DATE_FORMAT.format(parsed)} close`
    : entry.costFx.source === "manual" ? " (manual)"
    : entry.costFx.source === "blended" ? " (blended)" : " (recorded)";
  return `${quoted.pair} ${formatFxRate(quoted.rate)}${qualifier}`;
}

/**
 * Notes stating the historical/entered cost-basis FX rate(s) applied to lots held in
 * another currency, grouped by identical rate+date so P&L reconciles visibly against
 * the current market-value FX rate.
 */
export function costBasisFxNotes(
  valuation: Pick<PortfolioValuation, "positions">,
  named: (symbols: Iterable<string>) => string,
): string[] {
  const byLabel = new Map<string, Set<string>>();
  for (const entry of valuation.positions) {
    const label = costBasisFxLabel(entry);
    if (!label) continue;
    const symbols = byLabel.get(label) ?? new Set<string>();
    symbols.add(entry.ticker.metadata.ticker);
    byLabel.set(label, symbols);
  }
  return [...byLabel].map(([label, symbols]) => `Cost-basis FX: ${label} (${named(symbols)})`);
}

/**
 * Values every position of a portfolio in the portfolio's currency, as
 * `portfolio show` prints it: cost basis, market value and unrealized P&L
 * from the current quote at `basis` (the latest print unless given), or the
 * broker's snapshot where that is the basis. A future counts contracts of the
 * size `futures` gives for it, and at the close is valued at its settlement.
 */
export async function valuePortfolioPositions({
  tickers,
  quotes,
  portfolioId,
  currency,
  toBase,
  basis = "latest-print",
  futures,
  purchaseDateFx,
  previousRate,
}: {
  tickers: readonly TickerRecord[];
  quotes: ReadonlyMap<string, CollectionQuote>;
  portfolioId: string;
  currency: string;
  baseCurrency: string;
  toBase: (value: number, fromCurrency: string) => Promise<number>;
  /**
   * One unit of a currency in `currency` at the previous daily FX close (BaseConverter.previousRate): the day's move
   * of a holding in another currency then holds the currency's move too. Without it, or with no close, the day's
   * move is the price's alone, at today's rate.
   */
  previousRate?: (fromCurrency: string) => Promise<number | null>;
  basis?: PortfolioValuationBasis;
  /** Each future's contract size and settlement (loadPortfolioFuturesTerms), by symbol. */
  futures?: ReadonlyMap<string, PortfolioFuturesTerms>;
  /**
   * The FX closes of the lots' purchase dates in `currency` (loadPurchaseDateCostFx): a dated lot with no rate of
   * its own into `currency` converts its cost at its date's close, and at today's rate when that could not be read.
   */
  purchaseDateFx?: PurchaseDateCostFx;
}): Promise<PortfolioValuation> {
  const id = portfolioId;
  let totalPnl = 0;
  const unavailablePnl = new Set<string>();
  const unavailableCost = new Set<string>();
  const unavailableMarketValue = new Set<string>();
  const brokerPnlSymbols = new Set<string>();
  const unknownContractSize = new Set<string>();
  const unsettled = new Set<string>();
  const costAtTodaysRate = new Set<string>();
  const costFxUndated = new Set<string>();
  const costFxUnread = new Set<string>();
  const values: PortfolioPositionValue[] = [];
  const holdings: AllocationHolding[] = [];
  const known = (value: number | null | undefined): number | null => value != null && Number.isFinite(value) ? value : null;

  for (const saved of tickers) {
    const rawTicker = portfolioDisplayTicker(saved);
    const futuresTerms = isFuturesTicker(rawTicker) ? futures?.get(rawTicker.metadata.ticker) ?? { size: null, settlement: null } : null;
    // A future's move as FUT and `quote` measure it with its terms.
    const quote = futuresQuoteFromSettle(portfolioQuote(rawTicker, quotes.get(rawTicker.metadata.ticker), id), futuresTerms);
    // Keep pre-overlay positions so saved --cost-fx rates stay distinct from purchase-date FX closes.
    const rawSized = withFuturesContractSize(rawTicker, futuresTerms?.size);
    const rawPositions = rawSized.metadata.positions.filter((position) => position.portfolio === id && position.shares !== 0);
    const ticker = purchaseDateFx ? withPurchaseDateCostFx([rawTicker], purchaseDateFx, currency, id)[0]! : rawTicker;
    // A lot entered without its contract size takes the one the terms state; the entries keep the saved record.
    const sized = withFuturesContractSize(ticker, futuresTerms?.size);
    const positions = sized.metadata.positions.filter((position) => position.portfolio === id && position.shares !== 0);
    const quoteCurrency = listingCurrency(ticker, quote);
    const displayedQuote = getActiveQuoteDisplay(quote);
    const activeQuote = displayedQuote && Number.isFinite(displayedQuote.price) ? displayedQuote : null;
    // At the close a future's Last is the settlement it is valued at, and its move the one from the settlement before.
    const settledHeadline = basis === "regular-close" && futuresTerms?.settlement ? futuresSettlementDisplay(futuresTerms.settlement) : null;
    const { headline, extended } = settledHeadline ? { headline: settledHeadline, extended: null } : collectionQuoteHeadline(quote);

    if (positions.length === 0) {
      // What a holding would be priced at, for the trade that reaches its target.
      const priced = basis === "regular-close" ? headline : activeQuote;
      const unitPrice = priced ? known(await toBase(priced.price, quoteCurrency)) : null;
      holdings.push({ symbol: ticker.metadata.ticker, held: false, marketValue: 0, units: 0, unitPrice });
      values.push({ ticker, quote, activeQuote, headline, extended, position: null, metrics: null, pnl: null, dayMove: null, futures: futuresTerms,
        valuation: { valuationBasis: basis, valuationPrice: known(priced?.price),
          valuationAsOf: settledHeadline ? futuresTerms!.settlement!.date : valuationTimeIso(getPortfolioValuationTime(quote, basis)),
          ...(settledHeadline ? { valuationPriceKind: "settle" as const } : valuesAtNominalPrice(quote, null, basis) ? { valuationPriceKind: "nominal" as const } : {}) },
        row: { symbol: ticker.metadata.ticker, ...listingColumns(ticker, quote), exchange: ticker.metadata.exchange, shares: null, avgCost: null,
          positionCurrency: null, quotePrice: known(headline?.price), ...quoteMoveColumns(headline), ...extendedQuoteFields(extended), quoteCurrency: quote?.currency ?? null,
          volume: known(quote?.volume), costBasis: null, marketValue: null, unrealizedPnl: null, baseCurrency: currency } });
      continue;
    }

    const holding: AllocationHolding = { symbol: ticker.metadata.ticker, held: true, marketValue: 0, units: 0, unitPrice: null };
    holdings.push(holding);
    for (let positionIndex = 0; positionIndex < positions.length; positionIndex += 1) {
      const position = positions[positionIndex]!;
      const rawPosition = rawPositions[positionIndex]!;
      const metrics = getPortfolioPositionMetrics({ ...ticker, metadata: { ...ticker.metadata, positions: [position] } }, id, quoteCurrency, undefined, quote);
      const settlement = futuresTerms?.settlement ?? null;
      const valuationQuote = getPortfolioValuationDisplay(metrics, quote, basis, settlement);
      const atSettlement = valuesAtSettlement(metrics, basis);
      const positionCurrency = metrics.positionCurrency;
      const positionRate = positionCurrency ? await toBase(1, positionCurrency) : Number.NaN;
      // The cost converts at the rate the lot was bought at, entered or its purchase date's close, else at today's, as its value does.
      const baseMetrics = getPortfolioPositionMetrics({ ...ticker, metadata: { ...ticker.metadata, positions: [position] } }, id, quoteCurrency,
        { currency, convert: value => value * positionRate }, quote);
      const boughtRate = positionCurrency ? lotCostFxRate(position, positionCurrency, currency) : null;
      const costBasisBase = !positionCurrency ? Number.NaN
        : boughtRate !== null ? baseMetrics.totalCost : await toBase(metrics.totalCost, positionCurrency);
      // Only a lot entered by hand can be given the rate it was bought at; a broker's lot reads as it always has.
      const atTodaysRate = position.broker === "manual" && !!positionCurrency && lotCostAtTodaysRate(position, positionCurrency, currency);
      if (atTodaysRate && metrics.hasCostBasis) {
        costAtTodaysRate.add(ticker.metadata.ticker);
        (purchaseDateFx && position.dateAcquired ? costFxUnread : costFxUndated).add(ticker.metadata.ticker);
      }
      const closeReading = purchaseDateCostFxReading(rawTicker, rawPosition, purchaseDateFx, currency, id);
      const costFx = boughtRate !== null
        ? closeReading
          ? { rate: boughtRate, currency, source: "close" as const, date: closeReading.date }
          : { rate: boughtRate, currency, source: rawPosition.costFxSource ?? "saved" as const, date: rawPosition.costFxDate }
        : atTodaysRate ? null : undefined;
      const currentValueBase = resolvePortfolioMarketValue(baseMetrics,
        valuationQuote ? await toBase(valuationQuote.price, quoteCurrency) : null)?.gross ?? null;
      const selectedPnl = resolvePortfolioPositionPnl(baseMetrics,
        valuationQuote ? await toBase(valuationQuote.price, quoteCurrency) : null);
      const pnl = selectedPnl.value;
      if (metrics.unknownContractSize) unknownContractSize.add(ticker.metadata.ticker);
      else if (atSettlement && !settlement) unsettled.add(ticker.metadata.ticker);
      if (!metrics.hasCostBasis || !Number.isFinite(costBasisBase)) unavailableCost.add(ticker.metadata.ticker);
      if (known(currentValueBase) === null) unavailableMarketValue.add(ticker.metadata.ticker);
      if (selectedPnl.basis === "broker-snapshot" || selectedPnl.basis === "mixed") brokerPnlSymbols.add(ticker.metadata.ticker);
      if (pnl != null && Number.isFinite(pnl)) totalPnl += pnl;
      else unavailablePnl.add(ticker.metadata.ticker);
      const direction = metrics.totalShares < 0 ? -1 : 1;
      const marketValue = currentValueBase == null ? null : known(direction * currentValueBase);
      holding.marketValue = holding.marketValue == null || marketValue == null ? null : holding.marketValue + marketValue;
      holding.units += metrics.totalShares;
      const contractScale = (metrics.isOption || metrics.isFuture) && metrics.multiplierHint > 1 ? metrics.multiplierHint : 1;
      holding.unitPrice ??= valuationQuote ? known(await toBase(valuationQuote.price * contractScale, quoteCurrency)) : null;
      // A listing that no longer trades does not move, as the pane's Day counts it: its last session's change is not today's.
      const change = quote?.delisting ? 0 : valuationQuote?.change;
      const dayMove = valuationQuote && change != null && Number.isFinite(change)
        ? await positionDayMove(metrics, valuationQuote.price, change, quoteCurrency, toBase, previousRate)
        : null;
      values.push({ ticker, quote, activeQuote, headline, extended, position, metrics, pnl, futures: futuresTerms, ...(costFx !== undefined ? { costFx, appliedCostRate: boughtRate ?? positionRate } : {}),
        dayMove: dayMove && Number.isFinite(dayMove.change) && Number.isFinite(dayMove.previousValue) ? dayMove : null,
        valuation: { valuationBasis: basis, valuationPrice: known(valuationQuote?.price),
          valuationAsOf: valuationTimeIso(getPortfolioValuationTime(quote, basis, metrics, settlement)),
          ...(atSettlement && settlement ? { valuationPriceKind: "settle" as const }
            : valuesAtNominalPrice(quote, metrics, basis) ? { valuationPriceKind: "nominal" as const } : {}) },
        row: { symbol: ticker.metadata.ticker, ...listingColumns(ticker, quote), exchange: ticker.metadata.exchange,
          shares: metrics.totalShares, avgCost: known(position.avgCost), positionCurrency: positionCurrency || null,
          priceBasis: position.priceBasis ?? null, quantityUnit: metrics.priceBasis === "percent-of-par" ? "face" : null, quotePriceBasis: quote?.priceBasis ?? null,
          dayChange: dayMove?.change ?? null, dayChangePercent: valuationChangePercent(dayMove),
          // Retain the regular quote separately from the price used for valuation.
          quotePrice: known(headline?.price), ...quoteMoveColumns(headline), ...extendedQuoteFields(extended), quoteCurrency: quoteCurrency || null,
          volume: reportedQuoteVolume(quote), quoteAsOf: quote ? quoteHeadlineTime(quote) : null,
          costBasis: known(direction * costBasisBase), marketValue,
          unrealizedPnl: known(pnl), baseCurrency: currency, dateAcquired: position.dateAcquired ?? null,
          pnlBasis: selectedPnl.basis, brokerUnrealizedPnl: known(position.unrealizedPnl), brokerPnlCurrency: positionCurrency || null, brokerPnlAsOf: null,
          // Only at a nominal price: `quoteAsOf` is the last print, older than the session that price is for.
          ...quotePriceKindField(quote), ...extendedTimeField(extended, quote) } });
    }
  }

  const exposure = portfolioExposure(values.map((entry) => entry.position ? entry.row.marketValue as number | null : null));
  return { basis, positions: values, holdings, totalPnl, unavailablePnl, unavailableCost, unavailableMarketValue, brokerPnlSymbols,
    unknownContractSize, unsettled, costAtTodaysRate, costFxUndated, costFxUnread, exposure };
}

/**
 * A position's move over the day in the portfolio's currency: the price's
 * move at today's rate, and for a holding in another currency the currency's
 * move on its value at the close before (that value at the previous FX close
 * against today's rate). With no previous FX close the move is the price's.
 * The contract value of a future, a CFD or a currency pair is no money held: the
 * currency moves only its P&L, the price's move at today's rate, never its notional.
 */
async function positionDayMove(
  metrics: Pick<ReturnType<typeof getPortfolioPositionMetrics>, "totalPriceUnits" | "grossPriceUnits" | "isNotional">,
  price: number,
  change: number,
  quoteCurrency: string,
  toBase: (value: number, fromCurrency: string) => Promise<number>,
  previousRate?: (fromCurrency: string) => Promise<number | null>,
): Promise<{ change: number; previousValue: number; fx: number }> {
  const previousPrice = price - change;
  const rate = await toBase(1, quoteCurrency);
  const before = previousRate && !metrics.isNotional ? await previousRate(quoteCurrency) : null;
  const previous = before != null && Number.isFinite(before) && before > 0 ? before : rate;
  const fx = metrics.totalPriceUnits * previousPrice * (rate - previous);
  return {
    change: await toBase(metrics.totalPriceUnits * change, quoteCurrency) + fx,
    previousValue: metrics.grossPriceUnits * previousPrice * previous,
    fx,
  };
}

export function valuationChangePercent(move: { change: number; previousValue: number } | null): number | null {
  return move?.previousValue ? (move.change / move.previousValue) * 100 : null;
}

/**
 * The holdings' move over the day of the prices they are valued at, in the
 * portfolio's currency, and that move against their value at the close
 * before, with what it is measured from as the pane's Day says it ("vs Fri 16
 * Oct close", "vs mixed closes"): at the latest print, the move of that print,
 * a pre-market or after-hours one included, which the basis names ("after
 * hours vs Tue 10 Nov close"); at the close, the regular
 * session's. A listing that no longer trades counts as no move and names no
 * basis. Null when any priced holding's move is unknown, as the pane's Day is.
 */
export function portfolioDayMove(
  valuation: Pick<PortfolioValuation, "positions" | "basis">,
  now = Date.now(),
): { change: number; changePercent: number | null; basis: string | null; fx: number } | null {
  let change = 0;
  let previousValue = 0;
  let fx = 0;
  const bases: Array<QuoteChangeBasis | null> = [];
  const prints: Array<ExtendedSession | null> = [];
  const session = valuation.basis === "regular-close" ? "regular" : "active";
  for (const entry of valuation.positions) {
    if (!entry.position) continue;
    if (!entry.dayMove) return null;
    change += entry.dayMove.change;
    previousValue += entry.dayMove.previousValue;
    fx += entry.dayMove.fx;
    if (entry.quote?.delisting) continue;
    bases.push(quoteChangeBasis(entry.quote, { session, terms: entry.futures }));
    prints.push(session === "active" ? extendedPrintSession(entry.quote, entry.valuation.valuationPrice) : null);
  }
  return {
    change,
    changePercent: valuationChangePercent({ change, previousValue }),
    basis: dayMoveBasisLabel(bases, prints, { now, language: "en" }),
    fx,
  };
}

/**
 * `Day's move: +$1,165.49 (+0.51%) vs Fri 16 Oct close`, the line a book
 * valued at the close carries; `color` tints the figures by sign, `muted` the
 * basis.
 */
export function dayMoveLine(
  move: ReturnType<typeof portfolioDayMove>,
  currency: string,
  color: (text: string, value: number) => string = (text) => text,
  muted: (text: string) => string = (text) => text,
  // A book with cash: the percent is the holdings' move, which the cash does not dilute, and says so.
  { cashExcluded = false }: { cashExcluded?: boolean } = {},
): string {
  if (!move) return "Day's move: unavailable";
  const percent = move.changePercent != null ? ` (${formatPercentRaw(move.changePercent)}${cashExcluded ? " of the holdings, cash excluded" : ""})` : "";
  const basis = move.basis ? ` ${muted(move.basis)}` : "";
  // A holding in another currency moves with it too: how much of the move that is.
  const fx = Math.abs(move.fx) >= 0.005 ? `, FX ${color(formatAllocationMoney(move.fx, currency, { signed: true }), move.fx)} of it` : "";
  return `Day's move: ${color(`${formatAllocationMoney(move.change, currency, { signed: true })}${percent}`, move.change)}${basis}${fx}`;
}

/**
 * `Exposure: long $600,000, short -$419,800,000, net -$419,200,000, gross $420,400,000`:
 * what the priced holdings are worth on each side, in whole units, a short negative as every value is.
 */
export function exposureLine(exposure: PortfolioExposure, currency: string): string {
  const money = (value: number) => formatAllocationMoney(value, currency, { whole: true });
  return `Exposure: long ${money(exposure.long)}, short ${money(exposure.short)}, net ${money(exposure.net)}, gross ${money(exposure.gross)}`;
}

/** What a hedged book's weights divide, in whole units as the exposure line states it; null for a book weighed on its total. */
export function weightBasisLine(allocation: Pick<PortfolioAllocation, "weightBasis" | "weightBase">, currency: string): string | null {
  return weightBasisNote(allocation, (value) => formatAllocationMoney(value, currency, { whole: true }));
}

/** `47h old`, or `3 days old` past two days: how far behind a stale rate is. */
function rateAge(asOf: number, now: number): string {
  const hours = Math.max(0, Math.floor((now - asOf) / 3_600_000));
  return hours < 48 ? `${hours}h old` : `${Math.floor(hours / 24)} days old`;
}

/** The direct multiplier is always baseCurrency per currency. Keep a round-trip decimal beside
 * the numeric fields because the generic CLI serializer rounds floating point numbers. */
export function directFxFields(rate: number) {
  return { directRate: rate, directRateExact: String(rate) };
}

/** A rate the report converted at, as markets quote the pair and `fx` writes it, for `--json`. */
export function fxRateRecord({ currency, baseCurrency, rate, asOf, stale }: BaseConversion) {
  const quoted = quotedFxPair(currency, baseCurrency, rate);
  return { currency, baseCurrency, ...directFxFields(rate), pair: quoted.pair, rate: Number(formatFxRate(quoted.rate)), asOf: asOf == null ? null : new Date(asOf).toISOString(), stale };
}

/**
 * `FX: USD/ZAR 16.7237, as of Fri 30 Oct 18:12 UTC`: each rate a portfolio's
 * holdings in another currency were converted at, as markets quote the pair,
 * dated; one past its fresh window says it is stale and how old. Null when
 * nothing was converted.
 */
export function fxRatesLine(
  conversions: readonly BaseConversion[],
  { now = Date.now(), warning = (text: string) => text }: { now?: number; warning?: (text: string) => string } = {},
): string | null {
  const rates = conversions.filter((conversion) => conversion.currency !== conversion.baseCurrency && Number.isFinite(conversion.rate));
  if (rates.length === 0) return null;
  return `FX: ${rates.map((conversion) => {
    const quoted = quotedFxPair(conversion.currency, conversion.baseCurrency, conversion.rate);
    const dated = conversion.asOf == null ? "" : `, as of ${formatReaderMoment(conversion.asOf, now)}`;
    const text = `${quoted.pair} ${formatFxRate(quoted.rate)}${dated}`;
    return conversion.stale ? warning(`${text} (stale${conversion.asOf == null ? "" : `, ${rateAge(conversion.asOf, now)}`})`) : text;
  }).join("; ")}`;
}

/** What the TOTAL row weighs: all of a total; nothing on a gross base, where the weights net to the book's net over its gross. */
export function totalWeight(allocation: Pick<PortfolioAllocation, "weightBasis" | "total">): number | null {
  return allocation.weightBasis === "total" && allocation.total != null && allocation.total > 0 ? 100 : null;
}

/** One currency of a portfolio's cash, as `portfolio show` and `fn PF` report it. */
interface PortfolioCashBalanceReport {
  /** In `currency`. */
  amount: number;
  currency: string;
  /** In the portfolio's currency; null when the rate is unavailable, which leaves it out of the total. */
  value: number | null;
  /** Its own share of the weight base; null without a value or against a hedged book's gross exposure. */
  weight: number | null;
}

/** A portfolio's cash line, as `portfolio show` and `fn PF` report it. */
export interface PortfolioCashReport {
  /**
   * The cash in its own currency when it is held in one; null for cash held in
   * several, whose `balances` give each.
   */
  amount: number | null;
  currency: string | null;
  /** Recorded with `portfolio cash set`, or reported by the broker account. */
  source: "manual" | "broker";
  /** All of it in the portfolio's currency; null when a rate is unavailable. */
  value: number | null;
  /** One per currency, largest first. */
  balances: PortfolioCashBalanceReport[];
}

/**
 * Weights, targets and trades for a valued portfolio, with its cash: the
 * broker account's when it reports one, else each currency entered by hand.
 */
export async function valuePortfolioAllocation({
  valuation,
  portfolio,
  account,
  toBase,
}: {
  valuation: Pick<PortfolioValuation, "holdings">;
  portfolio: Portfolio;
  account?: BrokerAccount | null;
  toBase: (value: number, fromCurrency: string) => Promise<number>;
}): Promise<{ allocation: PortfolioAllocation; cash: PortfolioCashReport | null }> {
  const resolved = resolvePortfolioCash(portfolio, account);
  const balances = resolved ? await Promise.all(resolved.balances.map(async ({ amount, currency }) => {
    const value = currency ? await toBase(amount, currency) : null;
    return { amount, currency, value: value != null && Number.isFinite(value) ? value : null };
  })) : [];
  const allocation = buildPortfolioAllocation({ holdings: valuation.holdings, cash: balances, targets: portfolio.targetWeights });
  if (!resolved || !allocation.cash) return { allocation, cash: null };
  const sorted = allocation.cash.balances.map(({ amount, currency, value, weight }) => ({ amount, currency, value, weight }));
  const one = sorted.length === 1 ? sorted[0]! : null;
  return {
    allocation,
    cash: { amount: one?.amount ?? null, currency: one?.currency ?? null, source: resolved.source, value: allocation.cash.value, balances: sorted },
  };
}

/**
 * The note for cash left out of the total, as an unpriced holding is: `Total
 * and weights exclude the TRY cash: no TRY/USD rate.` Null when every balance
 * has a value.
 */
export function unpricedCashNote(currencies: readonly string[], portfolioCurrency: string): string | null {
  if (currencies.length === 0) return null;
  const named = currencies.filter(Boolean);
  if (named.length === 0) return "Total and weights exclude the cash: its currency is unknown.";
  const list = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(", ")} and ${named.at(-1)!}`;
  const rates = named.map((code) => `${code}/${portfolioCurrency}`).join(" or ");
  return `Total and weights exclude the ${list} cash: no ${rates} rate.`;
}
