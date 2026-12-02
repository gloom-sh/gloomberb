import type { AppConfig } from "../types/config";
import type { Portfolio, PortfolioCash, TickerPosition, TickerRecord, Watchlist } from "../types/ticker";
import type { Quote } from "../types/financials";
import { minorUnitCode, normalizeHeldCurrencyCode, resolveCurrencyUnit, US_CENTS } from "../utils/currency-units";
import { slugifyName } from "../utils/slugify";
import { parseCollectionRef } from "../team/collections";
import { findNamedCollection } from "./collection-name";
import { isFuturesTicker } from "./futures-positions";
import { manualPortfolioLots, mergeLotCostTerms, type LotCostFxConflict } from "./manual-lots";
import { portfolioCashBalances, withPortfolioCashBalances } from "./cash-balances";

export interface DeleteWatchlistResult {
  config: AppConfig;
  watchlist: Watchlist;
  /** The tickers that listed it, without it. */
  tickers: TickerRecord[];
}

export interface DeleteManualPortfolioResult {
  config: AppConfig;
  portfolio: Portfolio;
  tickers: TickerRecord[];
  cleanedTickerCount: number;
  removedPositionCount: number;
}

export interface RemoveTickerFromPortfolioResult {
  changed: boolean;
  ticker: TickerRecord;
  removedPositionCount: number;
}

export interface SetManualPortfolioPositionInput {
  /** Signed: a negative number is a short. A future counts contracts. */
  shares: number;
  /** Null when the cost is not known (a broker export that gives none): the lot is saved without one. */
  avgCost: number | null;
  currency: string;
  /**
   * A future's contract multiplier from its terms (futuresContractSize). Left
   * out, the lot keeps the one it had, so an edit while the terms cannot be
   * read does not unsize it.
   */
  multiplier?: number;
  /**
   * The purchase date, YYYY-MM-DD. Null clears it; left out, the lots keep
   * theirs (several, their earliest: mergeLotCostTerms).
   */
  dateAcquired?: string | null;
  /**
   * The rate the cost was bought at: one unit of `currency` in `costFx.currency`.
   * Null clears it; left out, manual lots in the same currency keep theirs
   * (several, weighted by cost), and lots whose rates cannot become one
   * refuse the set (LotCostFxMergeError).
   */
  costFx?: { rate: number; currency: string } | null;
}

/**
 * Several lots replaced by one position whose cost FX rate would be inferred
 * from theirs, when theirs cannot honestly become one (mergeLotCostTerms):
 * the set is refused until the position's own rate is given or cleared.
 */
export class LotCostFxMergeError extends Error {
  constructor(readonly lotCount: number, readonly conflict: LotCostFxConflict, ratedCount: number) {
    super(lotCostFxMergeMessage(lotCount, conflict, ratedCount));
    this.name = "LotCostFxMergeError";
  }
}

function lotCostFxMergeMessage(lotCount: number, conflict: LotCostFxConflict, ratedCount: number): string {
  if (conflict === "lot-currencies") return `The ${lotCount} lots are in different currencies, so one position cannot keep the FX rate their costs were bought at.`;
  if (conflict === "rate-currencies") return `The ${lotCount} lots' costs were converted into different currencies, so one position cannot keep their FX rates.`;
  const rated = ratedCount === 1
    ? "1 converts its cost at the FX rate it was bought at"
    : `${ratedCount} convert their cost at the FX rate they were bought at`;
  return `Of the ${lotCount} lots, ${rated} and ${lotCount - ratedCount} at today's, so one position cannot keep their rates.`;
}

/** What a position's size counts, as its field and messages name it. */
export type PositionQuantityLabel = "Contracts" | "Shares";

/** A future is held in contracts, everything else in shares. */
export function positionQuantityLabel(
  ticker: { metadata: Pick<TickerRecord["metadata"], "ticker" | "assetCategory"> } | null | undefined,
): PositionQuantityLabel {
  return ticker && isFuturesTicker(ticker) ? "Contracts" : "Shares";
}

/**
 * A signed size as every manual entry takes it: a finite number, negative for
 * a short, never zero, which is no position. The message names what it
 * counts.
 */
export function validatePositionShares(shares: number, label: PositionQuantityLabel = "Shares"): string | null {
  if (!Number.isFinite(shares)) return label === "Contracts" ? "Contracts must be a number." : "Shares must be a number.";
  if (shares !== 0) return null;
  return label === "Contracts"
    ? "Contracts cannot be 0. Enter a negative number for a short."
    : "Shares cannot be 0. Enter a negative number for a short.";
}

export interface SetManualPortfolioPositionResult {
  ticker: TickerRecord;
  addedMembership: boolean;
  replacedPositionCount: number;
}

function clonePortfolio(portfolio: Portfolio): Portfolio {
  return { ...portfolio };
}

function replaceTickerMetadata(ticker: TickerRecord, metadata: TickerRecord["metadata"]): TickerRecord {
  return {
    ...ticker,
    metadata,
  };
}

export function isManualPortfolio(portfolio: Portfolio): boolean {
  return !portfolio.brokerId && !portfolio.brokerInstanceId;
}

export function findPortfolio(config: AppConfig, rawName: string): Portfolio | null {
  return findNamedCollection(config.portfolios, rawName);
}

export function getManualPortfolioPosition(ticker: TickerRecord, portfolioId: string): TickerPosition | null {
  return manualPortfolioLots(ticker, portfolioId)[0] ?? null;
}

/**
 * The currency a position is saved in: the one typed, else what a future's
 * contract prices in (USX, US cents, for corn, so a cost typed as quoted
 * counts cents), else the listing's, the portfolio's or the base currency.
 */
export function resolveManualPositionCurrency(
  rawCurrency: string | undefined,
  ticker: TickerRecord,
  portfolio: Portfolio,
  baseCurrency: string | undefined,
  contractCurrency?: string | null,
): string {
  // Pence typed as GBp stay pence: upper-cased they would read as pounds. A listing's own GBp is
  // what its quote is shown in once converted, pounds, so a blank currency still saves GBP.
  const typed = rawCurrency?.trim();
  if (typed) return normalizeHeldCurrencyCode(typed);
  return (contractCurrency?.trim() || ticker.metadata.currency || portfolio.currency || baseCurrency || "USD").toUpperCase();
}

/** How many times its listing's last price a cost typed in hundredths reads as, held in the whole unit: about a hundred. */
const HUNDREDTHS_COST_TIMES = { min: 25, max: 400 };

/**
 * The hundredths a cost typed with no currency was likely meant in: about a
 * hundred times the listing's last price, to be held in the whole currency of
 * a line that trades in its hundredths (pence on LSE, cents on JSE, agorot on
 * TASE). SHEL:LSE at £37.38 set at 3450 was stored at £3,450 a share, and its
 * P&L read -8.2M. The hundredths' code (GBp) and how many times the price the
 * cost is; null for a cost near the price, a currency with no hundredths, a
 * line quoted in whole units, or no usable price.
 */
export function hundredthsCostSlip(
  avgCost: number,
  currency: string,
  quote: Pick<Quote, "price" | "currency" | "providerPriceDivisor"> | null | undefined,
): { minor: string; times: number } | null {
  if (!quote || !(quote.price > 0) || !(avgCost > 0)) return null;
  const held = resolveCurrencyUnit(currency);
  const quoted = resolveCurrencyUnit(quote.currency);
  const minor = minorUnitCode(held.currency);
  if (!minor || held.divisor !== 1 || held.currency !== quoted.currency) return null;
  if (quoted.divisor !== 100 && quote.providerPriceDivisor !== 100) return null;
  const times = avgCost / (quote.price / quoted.divisor);
  return times >= HUNDREDTHS_COST_TIMES.min && times <= HUNDREDTHS_COST_TIMES.max ? { minor, times } : null;
}

/** A plain ISO code in major units (AUD), else null: pence-type units, US cents and free text never total a portfolio. */
function majorCurrencyCode(value: string | undefined): string | null {
  const raw = value?.trim() ?? "";
  return /^[A-Z]{3}$/.test(raw) && raw !== US_CENTS && resolveCurrencyUnit(raw).divisor === 1 ? raw : null;
}

/** The currencies of a portfolio's open positions, as entered (or the listing's when a position has none). */
function openPositionCurrencies(portfolioId: string, tickers: Iterable<TickerRecord>): Set<string> {
  const currencies = new Set<string>();
  for (const ticker of tickers) {
    for (const position of ticker.metadata.positions) {
      if (position.portfolio !== portfolioId || position.shares === 0) continue;
      currencies.add((position.currency || ticker.metadata.currency || "").trim());
    }
  }
  return currencies;
}

export function hasOpenPortfolioPositions(portfolioId: string, tickers: Iterable<TickerRecord>): boolean {
  return openPositionCurrencies(portfolioId, tickers).size > 0;
}

/**
 * Whether a manual portfolio's currency follows its holdings. Only with the
 * default USD base: a base currency the user chose is what manual portfolios
 * total in. Team portfolios keep the currency the team gave them, and one
 * created in a currency keeps that.
 */
function takesHoldingsCurrency(config: AppConfig, portfolio: Portfolio): boolean {
  return isManualPortfolio(portfolio) && !portfolio.teamId && !portfolio.fixedCurrency && config.baseCurrency.trim().toUpperCase() === "USD";
}

function withPortfolioCurrency(config: AppConfig, portfolioId: string, currency: string): AppConfig {
  return {
    ...config,
    portfolios: config.portfolios.map((portfolio) => (portfolio.id === portfolioId ? { ...portfolio, currency } : portfolio)),
  };
}

/**
 * The first position set in a manual portfolio decides its currency, so ASX
 * shares bought in AUD total in AUD and later holdings convert into it. Call
 * only when the portfolio had no open positions before this one. Null when
 * nothing changes.
 */
export function adoptFirstPositionCurrency(config: AppConfig, portfolioId: string, positionCurrency: string): AppConfig | null {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  const currency = majorCurrencyCode(positionCurrency);
  if (!portfolio || !currency || portfolio.currency === currency || !takesHoldingsCurrency(config, portfolio)) return null;
  return withPortfolioCurrency(config, portfolioId, currency);
}

/**
 * Once per install, for portfolios entered before the first position set the
 * currency: a manual portfolio still on USD whose open positions are all in
 * one other currency (ASX shares in AUD) takes that currency. Records that it
 * ran, so later changes in holdings never move a portfolio's currency.
 */
export function adoptHeldPortfolioCurrencies(config: AppConfig, tickers: Iterable<TickerRecord>): AppConfig {
  if (config.portfolioCurrenciesAdopted) return config;
  const records = [...tickers];
  let next: AppConfig = { ...config, portfolioCurrenciesAdopted: true };
  for (const portfolio of config.portfolios) {
    if (portfolio.currency !== "USD" || !takesHoldingsCurrency(config, portfolio)) continue;
    const held = [...openPositionCurrencies(portfolio.id, records)];
    const currency = held.length === 1 ? majorCurrencyCode(held[0]) : null;
    if (currency && currency !== "USD") next = withPortfolioCurrency(next, portfolio.id, currency);
  }
  return next;
}

function updatePortfolio(config: AppConfig, portfolioId: string, update: (portfolio: Portfolio) => Portfolio): AppConfig {
  if (!config.portfolios.some((portfolio) => portfolio.id === portfolioId)) throw new Error("Portfolio not found.");
  return {
    ...config,
    portfolios: config.portfolios.map((portfolio) => (portfolio.id === portfolioId ? update(portfolio) : portfolio)),
  };
}

/**
 * Records the cash a portfolio holds in one currency, beside its positions and
 * its cash in any other currency, which stay. `replaced` is that currency's
 * earlier balance when it differs from the new one, for the caller to say
 * what went (HK$38,000.00 replaced by HK$39,000.00), and null when there was
 * none or it was the same. `balances` is all the cash after the change.
 */
export function setPortfolioCash(
  config: AppConfig,
  portfolioId: string,
  cash: PortfolioCash,
): { config: AppConfig; replaced: PortfolioCash | null; balances: PortfolioCash[] } {
  const currency = cash.currency.trim().toUpperCase();
  if (!Number.isFinite(cash.amount)) throw new Error("Cash amount must be a valid number.");
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`"${cash.currency}" is not a currency code such as USD or EUR.`);
  const before = portfolioCashBalances(config.portfolios.find((portfolio) => portfolio.id === portfolioId));
  const previous = before.find((balance) => balance.currency === currency);
  const replaced = previous && previous.amount !== 0 && previous.amount !== cash.amount ? { ...previous } : null;
  // A currency held already keeps its place, so the first balance stays the one an older build reads.
  const balances = previous
    ? before.map((balance) => (balance.currency === currency ? { amount: cash.amount, currency } : balance))
    : [...before, { amount: cash.amount, currency }];
  return {
    config: updatePortfolio(config, portfolioId, (portfolio) => withPortfolioCashBalances(portfolio, balances)),
    replaced,
    balances,
  };
}

/**
 * Clears a portfolio's cash in one currency, or in every currency when none
 * is given. `removed` is the balances cleared, empty when there was nothing
 * to clear; `balances` is the cash left.
 */
export function clearPortfolioCash(
  config: AppConfig,
  portfolioId: string,
  currency?: string,
): { config: AppConfig; removed: PortfolioCash[]; balances: PortfolioCash[] } {
  const wanted = currency?.trim().toUpperCase();
  const before = portfolioCashBalances(config.portfolios.find((entry) => entry.id === portfolioId));
  const removed = before.filter((balance) => wanted == null || balance.currency === wanted);
  if (removed.length === 0) return { config, removed, balances: before };
  const balances = before.filter((balance) => !removed.includes(balance));
  return {
    config: updatePortfolio(config, portfolioId, (portfolio) => withPortfolioCashBalances(portfolio, balances)),
    removed,
    balances,
  };
}

/** Sets one target weight, in percent, keyed by ticker symbol (`CASH` for the cash line). */
export function setPortfolioTargetWeight(config: AppConfig, portfolioId: string, symbol: string, weight: number): AppConfig {
  if (!Number.isFinite(weight) || weight < 0 || weight > 100) throw new Error("Target weight must be between 0% and 100%.");
  if (!symbol.trim()) throw new Error("Ticker symbol is required.");
  return updatePortfolio(config, portfolioId, (portfolio) => ({
    ...portfolio,
    targetWeights: { ...portfolio.targetWeights, [symbol]: weight },
  }));
}

/** Removes one symbol's target, or every target when no symbol is given. */
export function clearPortfolioTargetWeights(
  config: AppConfig,
  portfolioId: string,
  symbol?: string,
): { config: AppConfig; removed: string[] } {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  const current = portfolio?.targetWeights ?? {};
  const removed = symbol == null ? Object.keys(current) : Object.keys(current).filter((key) => key === symbol);
  if (removed.length === 0) return { config, removed };
  const remaining = Object.fromEntries(Object.entries(current).filter(([key]) => !removed.includes(key)));
  return {
    config: updatePortfolio(config, portfolioId, ({ targetWeights: _targets, ...rest }) => (
      Object.keys(remaining).length > 0 ? { ...rest, targetWeights: remaining } : rest
    )),
    removed,
  };
}

/**
 * A new manual portfolio in `baseCurrency`, or, with `fixedCurrency`, in
 * `currency` for good (Portfolio.fixedCurrency).
 */
export function createManualPortfolio(
  config: AppConfig,
  name: string,
  baseCurrency: string,
  { fixedCurrency }: { fixedCurrency?: string } = {},
): { config: AppConfig; portfolio: Portfolio } {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error("Portfolio name is required.");
  }

  const id = slugifyName(trimmedName, "portfolio");
  const normalizedName = trimmedName.toLowerCase();
  const duplicate = config.portfolios.some((portfolio) =>
    portfolio.id.toLowerCase() === id || portfolio.name.toLowerCase() === normalizedName
  );
  if (duplicate) {
    throw new Error(`Portfolio "${trimmedName}" already exists.`);
  }

  const portfolio: Portfolio = fixedCurrency
    ? { id, name: trimmedName, currency: fixedCurrency.toUpperCase(), fixedCurrency: true }
    : { id, name: trimmedName, currency: (baseCurrency || config.baseCurrency || "USD").toUpperCase() };

  return {
    config: {
      ...config,
      portfolios: [...config.portfolios, portfolio],
    },
    portfolio,
  };
}

export function addTickerToPortfolio(
  ticker: TickerRecord,
  portfolioId: string,
): { changed: boolean; ticker: TickerRecord } {
  if (ticker.metadata.portfolios.includes(portfolioId)) {
    return { changed: false, ticker };
  }

  return {
    changed: true,
    ticker: replaceTickerMetadata(ticker, {
      ...ticker.metadata,
      portfolios: [...ticker.metadata.portfolios, portfolioId],
    }),
  };
}

export function addTickerToWatchlist(
  ticker: TickerRecord,
  watchlistId: string,
): { changed: boolean; ticker: TickerRecord } {
  if (ticker.metadata.watchlists.includes(watchlistId)) {
    return { changed: false, ticker };
  }

  return {
    changed: true,
    ticker: replaceTickerMetadata(ticker, {
      ...ticker.metadata,
      watchlists: [...ticker.metadata.watchlists, watchlistId],
    }),
  };
}

export function removeTickerFromWatchlist(
  ticker: TickerRecord,
  watchlistId: string,
): { changed: boolean; ticker: TickerRecord } {
  if (!ticker.metadata.watchlists.includes(watchlistId)) {
    return { changed: false, ticker };
  }

  return {
    changed: true,
    ticker: replaceTickerMetadata(ticker, {
      ...ticker.metadata,
      watchlists: ticker.metadata.watchlists.filter((entry) => entry !== watchlistId),
    }),
  };
}

/**
 * The ticker without the ids of watchlists missing from `watchlistIds`, or
 * the same record when it lists none. Team watchlist ids stay: the team sync
 * owns that membership and would take a dropped id as removing the ticker
 * from the shared list. Portfolios and positions are never touched.
 */
export function withoutMissingWatchlists(ticker: TickerRecord, watchlistIds: ReadonlySet<string>): TickerRecord {
  const kept = ticker.metadata.watchlists.filter((id) => watchlistIds.has(id) || parseCollectionRef(id).scope === "team");
  if (kept.length === ticker.metadata.watchlists.length) return ticker;
  return replaceTickerMetadata(ticker, { ...ticker.metadata, watchlists: kept });
}

/** The tickers that list a watchlist `config` no longer has, without those ids. */
function pruneMissingWatchlists(config: AppConfig, tickers: Iterable<TickerRecord>): TickerRecord[] {
  const watchlistIds = new Set(config.watchlists.map((watchlist) => watchlist.id));
  const changed: TickerRecord[] = [];
  for (const ticker of tickers) {
    const next = withoutMissingWatchlists(ticker, watchlistIds);
    if (next !== ticker) changed.push(next);
  }
  return changed;
}

/**
 * Removes a watchlist and its id from every ticker that listed it. Left on a
 * ticker, the id outlives the list: the ticker still counts as watched, and
 * sync uploads it as a member of a list that is gone.
 */
export function deleteWatchlist(
  config: AppConfig,
  tickers: Iterable<TickerRecord>,
  watchlistId: string,
): DeleteWatchlistResult {
  const watchlist = config.watchlists.find((entry) => entry.id === watchlistId);
  if (!watchlist) {
    throw new Error("Watchlist not found.");
  }
  const nextConfig: AppConfig = {
    ...config,
    watchlists: config.watchlists.filter((entry) => entry.id !== watchlistId),
  };
  return { config: nextConfig, watchlist, tickers: pruneMissingWatchlists(nextConfig, tickers) };
}

export function removeTickerFromPortfolio(
  ticker: TickerRecord,
  portfolioId: string,
): RemoveTickerFromPortfolioResult {
  const nextPortfolios = ticker.metadata.portfolios.filter((entry) => entry !== portfolioId);
  const removedPositionCount = ticker.metadata.positions.filter((position) => position.portfolio === portfolioId).length;
  const nextPositions = ticker.metadata.positions.filter((position) => position.portfolio !== portfolioId);
  const changed =
    nextPortfolios.length !== ticker.metadata.portfolios.length
    || removedPositionCount > 0;

  if (!changed) {
    return { changed: false, ticker, removedPositionCount: 0 };
  }

  return {
    changed: true,
    removedPositionCount,
    ticker: replaceTickerMetadata(ticker, {
      ...ticker.metadata,
      portfolios: nextPortfolios,
      positions: nextPositions,
    }),
  };
}

export function setManualPortfolioPosition(
  ticker: TickerRecord,
  portfolioId: string,
  input: SetManualPortfolioPositionInput,
): SetManualPortfolioPositionResult {
  const nextCurrency = normalizeHeldCurrencyCode(input.currency);
  const sharesError = validatePositionShares(input.shares, positionQuantityLabel(ticker));
  if (sharesError) throw new Error(sharesError);
  if (input.avgCost !== null && !Number.isFinite(input.avgCost)) {
    throw new Error("Average cost must be a valid number.");
  }
  if (!nextCurrency) {
    throw new Error("Position currency is required.");
  }

  const replacedPositions = ticker.metadata.positions.filter((position) => position.portfolio === portfolioId);
  const replacedPositionCount = replacedPositions.length;
  // Editing a snapshot (for example after a split) changes neither its purchase date nor, while its
  // currency stays, the rate its cost was bought at. Several manual lots keep theirs merged.
  const manual = replacedPositions.length > 0 && replacedPositions.every((position) => position.broker === "manual");
  const kept = manual ? mergeLotCostTerms(replacedPositions) : {};
  const dateAcquired = input.dateAcquired === undefined ? kept.dateAcquired : input.dateAcquired;
  const keptCostFx = kept.costFx && kept.currency === nextCurrency ? kept.costFx : null;
  // Lots in this currency with a rate that cannot become the position's: refused rather than dropped or guessed.
  const ratedHere = replacedPositions.filter((position) =>
    normalizeHeldCurrencyCode(position.currency) === nextCurrency && position.costFxRate != null && position.costFxCurrency);
  if (input.costFx === undefined && kept.costFxConflict && ratedHere.length > 0) {
    throw new LotCostFxMergeError(replacedPositions.length, kept.costFxConflict, replacedPositions.filter((position) => position.costFxRate != null && position.costFxCurrency).length);
  }
  const costFx = input.costFx === undefined ? keptCostFx : input.costFx;
  if (costFx && !(Number.isFinite(costFx.rate) && costFx.rate > 0)) throw new Error("The cost FX rate must be a positive number.");
  // A contract's size does not change with the count held; one the lots agree on carries over.
  const keptMultipliers = new Set(replacedPositions.map((position) => position.multiplier));
  const keptMultiplier = keptMultipliers.size === 1 ? [...keptMultipliers][0] : undefined;
  const multiplier = validMultiplier(input.multiplier) ?? validMultiplier(keptMultiplier);
  const nextPositions = ticker.metadata.positions.filter((position) => position.portfolio !== portfolioId);
  const addedMembership = !ticker.metadata.portfolios.includes(portfolioId);

  nextPositions.push({
    portfolio: portfolioId,
    shares: input.shares,
    ...(input.avgCost !== null ? { avgCost: input.avgCost } : {}),
    currency: nextCurrency,
    broker: "manual",
    ...(dateAcquired ? { dateAcquired } : {}),
    ...(costFx ? { costFxRate: costFx.rate, costFxCurrency: costFx.currency.trim().toUpperCase() } : {}),
    ...(multiplier !== undefined ? { multiplier } : {}),
  });

  return {
    addedMembership,
    replacedPositionCount,
    ticker: replaceTickerMetadata(ticker, {
      ...ticker.metadata,
      portfolios: addedMembership ? [...ticker.metadata.portfolios, portfolioId] : ticker.metadata.portfolios,
      positions: nextPositions,
    }),
  };
}

function validMultiplier(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function deleteManualPortfolio(
  config: AppConfig,
  tickers: TickerRecord[],
  portfolioId: string,
): DeleteManualPortfolioResult {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  if (!portfolio) {
    throw new Error("Portfolio not found.");
  }
  if (!isManualPortfolio(portfolio)) {
    throw new Error(`Portfolio "${portfolio.name}" is broker-managed and cannot be modified manually.`);
  }

  const nextConfig: AppConfig = {
    ...config,
    portfolios: config.portfolios
      .filter((entry) => entry.id !== portfolioId)
      .map(clonePortfolio),
  };

  const changedTickers: TickerRecord[] = [];
  let removedPositionCount = 0;

  for (const ticker of tickers) {
    const result = removeTickerFromPortfolio(ticker, portfolioId);
    if (!result.changed) continue;
    changedTickers.push(result.ticker);
    removedPositionCount += result.removedPositionCount;
  }

  return {
    config: nextConfig,
    portfolio: clonePortfolio(portfolio),
    tickers: changedTickers,
    cleanedTickerCount: changedTickers.length,
    removedPositionCount,
  };
}
