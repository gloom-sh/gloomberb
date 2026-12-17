import { listingCurrency, portfolioQuote } from "../../../../../portfolio/valuation-quote";
import { collectionDisplayName } from "../../../../../i18n/workspace-names";
import { logFailure } from "../../../../../utils/log-failure";
import { createBaseConverter, type BaseConversion } from "../../../../../cli/base-converter";
import { baseConversionLabel } from "../../../../../cli/base-conversion-label";
import { quotedFxPair } from "../../../../../utils/currency-pair";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import { commandWord } from "../../../../../utils/shell-word";
import { formatFxRate } from "../../../../../cli/fx-pair";
import { savedListingName } from "../../../../../cli/listing-arg";
import { languageForReport, type AppLanguage } from "../../../../../i18n";
import { currentListingName } from "../../../../../tickers/listing-name";
import { collectionListingName, loadCollectionNames } from "../../../../../tickers/collection-names";
import { withMarketData } from "../../../../../cli/scoped-context";
import { countCollectionTickers } from "../../../../../cli/helpers";
import { windowTextRows } from "../../../../../cli/row-window";
import {
  cliStyles,
  colorBySign,
  renderSection,
  renderTable,
} from "../../../../../utils/cli-output";
import { formatCompact, formatPercentRaw } from "../../../../../utils/format";
import { currencyPriceMinDigits, formatMarketCostWithCurrency, formatMarketPrice, formatMarketPriceWithCurrency, formatMarketQuantity, quoteFormatOptions } from "../../../../../market-data/market/format";
import { resolvePriceBasis } from "../../../../../market-data/market/price-basis";
import { changeBasisLabel, dayMoveBasisLabel, futuresQuoteFromSettle, quoteChangeBasis, type QuoteChangeBasis } from "../../../../../market-data/market/change-basis";
import { getPortfolioPositionMetrics, isOptionTicker, lotCostAtTodaysRate, lotCostFxRate, optionContractSizeLabel, positionContractMultiplier, resolvePortfolioMarketValue, resolvePortfolioPositionPnl } from "../../../../../portfolio/position-metrics";
import {
  getPortfolioValuationDisplay,
  getPortfolioValuationTime,
  valuationBasisLabel,
  valuationTimeIso,
  valuesAtNominalPrice,
  valuesAtSettlement,
  type PortfolioValuationBasis,
} from "../../../../../portfolio/valuation-basis";
import {
  futuresQuantityText,
  futuresSettlementDisplay,
  isFuturesTicker,
  withFuturesContractSize,
  type PortfolioFuturesTerms,
} from "../../../../../portfolio/futures-positions";
import { dailyFuturesHistory, loadPortfolioFuturesTerms, type PortfolioFuturesSources } from "../../../../../portfolio/futures-terms";
import { loadPurchaseDateCostFx, purchaseDateCostFxReading, withPurchaseDateCostFx, type CostFxHistoryClient, type PurchaseDateCostFx } from "../../../../../portfolio/cost-fx";
import { apiClient } from "../../../../../api-client";
import { canonicalExchange, isUsListingExchange } from "../../../../../utils/exchanges";
import { formatReaderDayTime, formatReaderMoment, formatUtcDayTime, parseCellInstant, parseReportTime, readerColumnZoneLabel, withCellZoneLabel } from "../../../../../utils/utc-time";
import { bookSource, quoteFreshnessFields } from "../../../shared/report-freshness";
import { resolvePortfolioTotalsCurrency } from "../summary/totals";
import {
  EXTENDED_SESSION_LABELS,
  exchangeShortName,
  extendedPrintSession,
  extendedPrintTime,
  getActiveQuoteDisplay,
  getCompletedRegularSessionDisplay,
  getExtendedSessionDisplay,
  quoteHeadlineTime,
  type ActiveQuoteDisplay,
  type ExtendedSession,
  type ExtendedSessionDisplay,
} from "../../../../../market-data/market/status";
import { formatPerpetualRate, headlineQuoteDisplay } from "../../../../../portfolio/column-values";
import type { AppConfig } from "../../../../../types/config";
import type { DataProvider } from "../../../../../types/data-provider";
import type { CliCommandContext } from "../../../../../types/plugin";
import type { MarketContext } from "../../../../../cli/types";
import type { Portfolio, TickerPosition, TickerRecord, Watchlist } from "../../../../../types/ticker";
import type { Quote, TickerFinancials } from "../../../../../types/financials";
import type { TickerInstrumentKind } from "../../../../../types/instrument";
import { resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import { perpetualListing } from "../../../../../tickers/perpetual-listing";
import { loadPerpetualMarket } from "../../../../../sources/gloomberb-cloud/perpetuals";
import { listedMarketCapitalization, selectMarketCapitalization } from "../../../../../utils/market-capitalization";
import { chunked, LIST_FINANCIALS_CONCURRENCY, mapWithConcurrency } from "../../../../../utils/concurrency";
import { liveMarketCapitalization } from "../../../../../market-data/quotes/live-valuation";
import { delistingLabel } from "../../../../../market-data/quotes/delisting";
import { quoteExportUnit } from "../../../../../market-data/quotes/export-identity";
import { reportedQuoteVolume } from "../../../../../market-data/market/index-level";
import { isYieldIndexSymbol } from "../../../../../tickers/index-roots";
import { formatBasisPoints, toBasisPoints } from "../../../../../utils/basis-points";
import { formatExtendedPrintAsOf, formatQuoteObservationClock, formatQuoteSessionAsOf } from "../../../../../market-data/quotes/time";
import { instrumentFromTicker } from "../../../../../market-data/request-types";
import { toMarketDataContext } from "../../../../../market-data/selectors";
import { cliFreshnessFooter } from "../../../../../cli/result";
import type { ExportIdentity } from "../../../../../cli/export-source";
import { renderReportGlossary, reportGlossary, type GlossaryEntry } from "../../../../../cli/glossary";
import { quotesFreshness, rowsFreshness } from "../../../../../cli/freshness";
import type { BrokerAccount } from "../../../../../types/trading";
import {
  BROKER_ACCOUNT_MISSING_NOTE,
  CASH_SYMBOL,
  cashLineLabel,
  buildPortfolioAllocation,
  describeTargetSum,
  formatAllocationDrift,
  formatAllocationMoney,
  formatAllocationWeight,
  formatTradeUnits,
  hasTargetWeights,
  lotWeight,
  resolvePortfolioCash,
  weightBasisNote,
  type AllocationHolding,
  type PortfolioAllocation,
} from "../../../../../portfolio/allocation";
import { findCachedPortfolioAccount } from "../cached-account";
import { importedFromText } from "../imported-from";
import { collectionsStartingWith, findNamedCollection, watchlistMemberSymbol, type CollectionNameOptions } from "../../../../../portfolio/collection-name";
import { isoDateToday } from "../../../../../utils/calendar-date";
import { lastTradeDate } from "../../../../../tickers/listing-fate";
import type { PriceWindow } from "../../../../../utils/price-window";
import { showPeriodPnl } from "./period-report";
import { sectionWatchlistItems, UNGROUPED_LABEL, watchlistGroups } from "../../../../../portfolio/watchlist-groups";
import { DIVIDEND_READ_DEADLINE_MS, incomeGapNote, loadHoldingDividends, portfolioIncome, projectDrip, showsIncomeColumns, type DripYear, type HoldingDividend } from "../income";

/** Money prices pad to the currency's minor unit ($337.90, not $337.9), as the ticker view does. */
function priceFormatOptions(quote: Parameters<typeof quoteFormatOptions>[0] & { currency?: string }, assetCategory?: string) {
  const options = quoteFormatOptions(quote, assetCategory);
  return resolvePriceBasis(options.priceBasis, options.assetCategory) === "per-unit"
    ? { ...options, minimumFractionDigits: currencyPriceMinDigits(quote?.currency) }
    : options;
}

/** A Last as `quote` prints it: money in the quote's currency, and an index level in points, padded to two decimals. */
function formatListPrice(value: number, quote: CollectionQuote, ticker: TickerRecord): string {
  const options = priceFormatOptions(quote, ticker.metadata.assetCategory);
  const currency = listingCurrency(ticker, quote);
  if (options.priceBasis === "points") return `${formatMarketPrice(value, options)} pts`;
  if (options.assetCategory?.trim().toUpperCase() === "INDEX") return formatMarketPrice(value, { ...options, minimumFractionDigits: 2 });
  return currency ? formatMarketPriceWithCurrency(value, currency, options) : formatMarketPrice(value, options);
}

/**
 * What a collection's Last and Chg show, as the PF and watchlist panes do: the traded price until the
 * regular close, then that close and its move, with a pre-market or after-hours print beside them, measured from that close.
 */
export function collectionQuoteHeadline(quote: CollectionQuote | undefined): {
  headline: ActiveQuoteDisplay | null;
  extended: ExtendedSessionDisplay | null;
} {
  const traded = getActiveQuoteDisplay(quote);
  const headline = traded && Number.isFinite(traded.price) ? headlineQuoteDisplay(traded, quote) : null;
  const extended = headline ? getExtendedSessionDisplay(quote) : null;
  return { headline, extended: extended && Number.isFinite(extended.price) ? extended : null };
}

/** The words a row's move ends with, as `quote` says them; null for a quote with no move. */
function changeBasisText(quote: CollectionQuote | undefined): string | null {
  const basis = quoteChangeBasis(quote);
  return basis ? changeBasisLabel(basis) : null;
}

/** The extended print as export fields: all null without one. */
export function extendedQuoteFields(extended: ExtendedSessionDisplay | null) {
  return {
    extendedSession: extended?.session ?? null,
    extendedPrice: extended?.price ?? null,
    extendedChange: extended?.change ?? null,
    extendedChangePercent: extended?.changePercent ?? null,
  };
}

/** Use the same display names across all rows while keeping listing identifiers stable. */
function listingColumnsFor(language?: AppLanguage) {
  return (ticker: TickerRecord, quote: CollectionQuote | undefined) => ({
    listing: listingLabel(ticker),
    name: currentListingName(ticker, quote),
    displayName: collectionListingName(ticker, quote, language),
  });
}

/** The Chg column's move as export fields: from the close the headline price is measured against. */
function quoteMoveColumns(headline: ActiveQuoteDisplay | null) {
  const known = (value: number | undefined) => value != null && Number.isFinite(value) ? value : null;
  return { quoteChange: known(headline?.change), quoteChangePercent: known(headline?.changePercent) };
}

/** The extended sessions among the rows' prints, in the order their columns go. */
export function extendedSessionsOf(sessions: Iterable<ExtendedSession | null | undefined>): ExtendedSession[] {
  const present = new Set(sessions);
  return (["PRE", "POST", "OVERNIGHT"] as const).filter((session) => present.has(session));
}

export function renderCollectionOverview(config: AppConfig, tickers: TickerRecord[]): string {
  const blocks: string[] = [];

  blocks.push(renderSection("Portfolios"));
  if (config.portfolios.length === 0) {
    blocks.push(cliStyles.muted("No portfolios configured."));
  } else {
    blocks.push(renderTable(
      [
        { header: "Portfolio" },
        { header: "Currency" },
        { header: "Tickers", align: "right" },
      ],
      config.portfolios.map((portfolio) => [
        portfolio.name,
        resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency),
        String(countCollectionTickers(tickers, "portfolios", portfolio.id)),
      ]),
    ));
  }

  blocks.push("");
  blocks.push(renderSection("Watchlists"));
  if (config.watchlists.length === 0) {
    blocks.push(cliStyles.muted("No watchlists configured."));
  } else {
    blocks.push(renderTable(
      [
        { header: "Watchlist" },
        { header: "Tickers", align: "right" },
      ],
      config.watchlists.map((watchlist) => [
        watchlist.name,
        String(countCollectionTickers(tickers, "watchlists", watchlist.id)),
      ]),
    ));
  }
  // Nothing in any of them: the commands that fill one, as `alerts` names the one that adds an alert.
  const empty = [
    ...config.portfolios.map((portfolio) => countCollectionTickers(tickers, "portfolios", portfolio.id)),
    ...config.watchlists.map((watchlist) => countCollectionTickers(tickers, "watchlists", watchlist.id)),
  ].every((count) => count === 0);
  const adds = [
    config.portfolios[0] ? collectionAddCommand("portfolio", config.portfolios[0].name) : null,
    config.watchlists[0] ? collectionAddCommand("watchlist", config.watchlists[0].name) : null,
  ].filter((command): command is string => command != null);
  if (empty && adds.length > 0) blocks.push("", cliStyles.muted(`No tickers yet. Add some with ${adds.join(" or ")}.`));

  return blocks.join("\n");
}

/** `gloom watchlist add Watchlist AAPL MSFT`: the command that adds tickers to a collection, its name quoted for any shell. */
export function collectionAddCommand(kind: "portfolio" | "watchlist", name: string): string {
  return `gloom ${kind} add ${commandWord(name)} AAPL MSFT`;
}

export interface ShowCollectionOptions {
  /** `--explain`: follow the report with what the terms it shows mean, as `fn <function> --explain` does. */
  explain?: boolean;
  /** What a portfolio's value is priced at; the latest print when absent. */
  basis?: PortfolioValuationBasis;
  /** `--drip`: project reinvested dividends this many years, with this percent withheld from each. */
  drip?: { years: number; withholding: number };
  /** How long every holding's dividend read may take together; a test shortens it. */
  dividendDeadlineMs?: number;
  /** Fails in its own words when no collection has the name, before the generic "not found". */
  onMissing?: (config: AppConfig) => void;
  /** Where futures' terms and settlements are read; Gloom Cloud's terms and the data provider's daily bars by default. */
  futuresSources?: PortfolioFuturesSources;
  /** Where the FX closes of the lots' purchase dates are read; Gloom Cloud by default. */
  costFxHistory?: CostFxHistoryClient;
  /** `--from`/`--to`: P&L and contribution by position between two closes, in place of the valuation. */
  period?: PriceWindow;
  /** `--real`: the period's return after the book currency's consumer prices too. */
  real?: boolean;
  /** Where `--real` reads the CPI; Gloom Cloud by default. */
  cpi?: Parameters<typeof showPeriodPnl>[0]["cpi"];
}

/**
 * Prints a portfolio or watchlist. `readsLeftBehind` says reads it stopped
 * waiting for (dividends past their deadline) are still out, which a CLI
 * process need not wait for once the report is out.
 */
export async function showCollection(name: string, ctx: CliCommandContext, options: ShowCollectionOptions = {}): Promise<{ readsLeftBehind: boolean }> {
  const outcome = { readsLeftBehind: false };
  await withMarketData(ctx, (context) => showCollectionWithMarketData(name, ctx, context, options, outcome));
  return outcome;
}

/** What `--explain` names a report by when it shows no terms. */
const EXPLAINED_REPORT = "This report";

/** The terms as `--json` lists them, in the shape `fn --explain` gives `data.glossary`. */
function glossaryExport(entries: readonly GlossaryEntry[]) {
  return entries.map(({ term, short, definition }) => ({ term, ...(short ? { short } : {}), definition }));
}

/** A portfolio or watchlist named by its id or its name, either in any case. */
export type CollectionMatch =
  | { kind: "portfolio"; id: string; name: string; portfolio: Portfolio }
  | { kind: "watchlist"; id: string; name: string };

export function findCollection(config: AppConfig, name: string, { prefix = false }: CollectionNameOptions = {}): CollectionMatch | null {
  const portfolio = findNamedCollection(config.portfolios, name);
  if (portfolio) return { kind: "portfolio", id: portfolio.id, name: portfolio.name, portfolio };
  const watchlist = findNamedCollection(config.watchlists, name);
  if (watchlist) return { kind: "watchlist", id: watchlist.id, name: watchlist.name };
  if (!prefix) return null;
  // The start of one name, among portfolios and watchlists together: `PF family` is Family Office.
  const started = collectionsStartingWith<Portfolio | Watchlist>([...config.portfolios, ...config.watchlists], name);
  if (started.length > 1) return null;
  // A displayed default is an alias only when no stored name starts with the argument.
  const wanted = name.trim().toLowerCase();
  const matches = (entry: Portfolio | Watchlist) => collectionDisplayName(entry, config).toLowerCase() === wanted;
  const match = started[0] ?? config.portfolios.find(matches) ?? config.watchlists.find(matches);
  if (!match) return null;
  return "currency" in match
    ? { kind: "portfolio", id: match.id, name: match.name, portfolio: match }
    : { kind: "watchlist", id: match.id, name: match.name };
}

type CollectionQuote = Awaited<ReturnType<DataProvider["getQuote"]>>;

/** Listings of a watchlist quoted in one request: as many as a signed-out caller's batch may read. */
const QUOTE_BATCH_SIZE = 100;

/**
 * Current quotes for a collection's tickers, keyed by symbol. A portfolio
 * quotes each holding's own contract; a failed quote leaves its ticker out so
 * the rest still values. A watchlist's tickers, which name no contract, are
 * asked in batch requests where the source takes them: a list of two hundred
 * names is a couple of requests, not two hundred at once.
 */
export async function loadCollectionQuotes(
  tickers: readonly TickerRecord[],
  collection: Pick<CollectionMatch, "kind" | "id">,
  dataProvider: Pick<DataProvider, "getQuote"> & Partial<Pick<DataProvider, "getQuotesBatch">>,
  /** The report prints what the day's move is from (`Day's move ... vs Thu 22 Oct close`). */
  { datesChangeBasis = false }: { datesChangeBasis?: boolean } = {},
): Promise<Map<string, CollectionQuote>> {
  const isPortfolio = collection.kind === "portfolio";
  const quotes = new Map<string, CollectionQuote>();
  const keep = (ticker: TickerRecord, quote: CollectionQuote) => {
    if (!isPortfolio || portfolioQuote(ticker, quote, collection.id)) quotes.set(ticker.metadata.ticker, quote);
  };
  const failed = logFailure("portfolio-list.cli.render", "Load collection quote failed");
  const quoteOne = async (ticker: TickerRecord) => {
    try {
      const instrument = isPortfolio ? instrumentFromTicker(ticker, ticker.metadata.ticker, { portfolioId: collection.id }) : null;
      if (isPortfolio && !instrument) return;
      const context = instrument ? toMarketDataContext(instrument) : undefined;
      const quote = await dataProvider.getQuote(ticker.metadata.ticker, ticker.metadata.exchange,
        datesChangeBasis ? { ...context, datesChangeBasis } : context);
      keep(ticker, quote);
    } catch (error) {
      // A partial quote failure leaves the rest of the table rendering.
      failed(error);
    }
  };
  const batch = !isPortfolio && tickers.length > 1 ? dataProvider.getQuotesBatch : undefined;
  if (!batch) {
    await Promise.all(tickers.map(quoteOne));
    return quotes;
  }
  const targets = tickers.map((ticker) => ({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange ?? "", surface: "watchlist" as const }));
  // A hundred listings a request, as many as the service reads in one for a signed-out caller.
  const results = (await Promise.all(chunked(targets, QUOTE_BATCH_SIZE).map((chunk) =>
    batch.call(dataProvider, chunk, datesChangeBasis ? { datesChangeBasis } : undefined).catch((error: unknown) => {
      failed(error);
      return [];
    })))).flat();
  // A batch that failed, or left a ticker without a quote or a reason, asks those one at a time.
  // Each answer by the listing it names, never by its place: a source may answer in another order.
  const key = (target: { symbol: string; exchange?: string }) => `${target.symbol.toUpperCase()}|${(target.exchange ?? "").toUpperCase()}`;
  const answered = new Map(results.map((result) => [result.target, result] as const));
  const byListing = new Map(results.map((result) => [key(result.target), result] as const));
  const retry: TickerRecord[] = [];
  tickers.forEach((ticker, index) => {
    const target = targets[index]!;
    const result = answered.get(target) ?? byListing.get(key(target));
    if (result?.quote) keep(ticker, result.quote);
    else if (result?.error) failed(result.error);
    else retry.push(ticker);
  });
  await Promise.all(retry.map(quoteOne));
  return quotes;
}

/** One ticker of a portfolio: a valued position, or the ticker alone when it holds none. */
interface PortfolioPositionValue {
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
  nameLanguage,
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
  nameLanguage?: AppLanguage;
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
  const listingColumns = listingColumnsFor(nameLanguage);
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

  for (const rawTicker of tickers) {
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
 * A future's contract value is no money held: the currency moves only its
 * P&L, the price's move at today's rate, never its notional.
 */
async function positionDayMove(
  metrics: Pick<ReturnType<typeof getPortfolioPositionMetrics>, "totalPriceUnits" | "grossPriceUnits" | "isFuture">,
  price: number,
  change: number,
  quoteCurrency: string,
  toBase: (value: number, fromCurrency: string) => Promise<number>,
  previousRate?: (fromCurrency: string) => Promise<number | null>,
): Promise<{ change: number; previousValue: number; fx: number }> {
  const previousPrice = price - change;
  const rate = await toBase(1, quoteCurrency);
  const before = previousRate && !metrics.isFuture ? await previousRate(quoteCurrency) : null;
  const previous = before != null && Number.isFinite(before) && before > 0 ? before : rate;
  const fx = metrics.totalPriceUnits * previousPrice * (rate - previous);
  return {
    change: await toBase(metrics.totalPriceUnits * change, quoteCurrency) + fx,
    previousValue: metrics.grossPriceUnits * previousPrice * previous,
    fx,
  };
}

function valuationChangePercent(move: { change: number; previousValue: number } | null): number | null {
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
    basis: dayMoveBasisLabel(bases, prints, { now }),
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
function fxRateRecord({ currency, baseCurrency, rate, asOf, stale }: BaseConversion) {
  const quoted = quotedFxPair(currency, baseCurrency, rate);
  return { currency, baseCurrency, ...directFxFields(rate), pair: quoted.pair, rate: Number(formatFxRate(quoted.rate)), asOf: asOf == null ? null : new Date(asOf).toISOString(), stale };
}

/**
 * `FX: USD/ZAR 16.7237, as of Fri 30 Oct 18:12 UTC`: each rate a portfolio's
 * holdings in another currency were converted at, as markets quote the pair,
 * dated; one past its fresh window says it is stale and how old. Null when
 * nothing was converted.
 */
function fxRatesLine(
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

/** Colors a signed figure only when its text shows a nonzero digit. */
function signed(text: string, value: number | null | undefined): string {
  return /[1-9]/.test(text) ? colorBySign(text, value) : text;
}

const NOT_AVAILABLE = "n/a";

/**
 * What a table row calls a listing: SAN:EPA or SAN:NYSE, as the add, remove and
 * target messages name it, not the key it is stored under (SAN, SAN:XNYS),
 * which leaves two listings of one symbol looking alike. JSON and CSV keep the
 * stored key in `symbol`.
 */
export function listingLabel(ticker: TickerRecord): string {
  return savedListingName(ticker).key;
}

/**
 * One cell per extended column: the print, its move from the close and when
 * it was observed, as `quote` prints it (`$70.60 +1.35% Sat 00:34 UTC`; Last
 * is the close, dated at the close), or blank.
 */
function extendedCells(
  sessions: readonly ExtendedSession[],
  extended: ExtendedSessionDisplay | null,
  quote: CollectionQuote | undefined,
  ticker: TickerRecord,
): string[] {
  return sessions.map((session) => {
    if (extended?.session !== session || !quote) return "";
    const time = formatExtendedPrintAsOf(quote);
    return [`${formatListPrice(extended.price, quote, ticker)}${extended.mark ? " mid" : ""}`,
      colorBySign(formatPercentRaw(extended.changePercent), extended.change), ...time ? [cliStyles.muted(time)] : []].join(" ");
  });
}

/**
 * The export field that dates a row's extended print (`extendedUpdatedAt`,
 * epoch ms as `quoteAsOf` is), written after every other column so no column
 * an earlier export had moves: `quoteAsOf` dates Last, the close once the
 * session is over, and the print is later.
 */
const EXTENDED_TIME_APPENDED_KEYS = ["extendedUpdatedAt"] as const;

function extendedTimeField(extended: ExtendedSessionDisplay | null, quote: CollectionQuote | undefined): { extendedUpdatedAt: number | null } {
  return { extendedUpdatedAt: extended && quote ? extendedPrintTime(quote) : null };
}

/**
 * What an exported book row is, with its own as-of from `asOfKey` (an ISO
 * time or epoch ms) where it has one: a book's rows are dated apart, and
 * Tencent's close at 08:08 UTC is no observation of New York's 21:00 UTC. A
 * row without one (cash, the total) keeps the closing lines' date.
 */
function bookRowIdentity(asOfKey: string, unitOf?: (row: Record<string, unknown>) => string | null | undefined) {
  return (row: Record<string, unknown>): ExportIdentity => {
    const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
    const value = row[asOfKey];
    const asOf = typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : text(value);
    const unit = unitOf ? unitOf(row) ?? null : text(row.currency);
    return { symbolOrSeries: text(row.symbol), currencyOrUnit: unit, ...asOf ? { asOf } : {} };
  };
}

/**
 * The observations a portfolio's value is dated by, one per quote: when the
 * price it is valued at is from, with the quote's feed, delay and venue.
 */
function valuationObservations(positions: readonly PortfolioPositionValue[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return positions.flatMap(({ ticker, quote, valuation }) => {
    if (!quote || seen.has(ticker.metadata.ticker)) return [];
    seen.add(ticker.metadata.ticker);
    return [{ ...quoteFreshnessFields(quote), valuationAsOf: valuation.valuationAsOf }];
  });
}

/**
 * How current a valued portfolio is: dated by the prices its value uses, the
 * regular close when it is valued there, and in exports by the oldest of them
 * too (`citeOldest`), so an audit file does not date an equity's Friday price
 * by the newest row. `note` names the basis where no header line does.
 */
function portfolioValuationFreshness(
  valuation: Pick<PortfolioValuation, "positions" | "basis">,
  source: string,
  { note = false, now = Date.now() }: { note?: boolean; now?: number } = {},
) {
  const observations = valuationObservations(valuation.positions);
  if (observations.length === 0) return undefined;
  return rowsFreshness(observations, {
    source,
    observedKey: "valuationAsOf",
    citeOldest: true,
    // A book across markets names each one's session and open: an HKEX book holding one US fund is not dated by the US day alone.
    datesEachVenue: true,
    ...(note ? { note: `priced at ${valuationBasisText(valuation.basis, holdsFutures(valuation), marketsStillTrading(valuation))}` } : {}),
  }, undefined, now);
}

/** Whether a valued book holds a future, whose price at the close is its settlement. */
export function holdsFutures(valuation: Pick<PortfolioValuation, "positions">): boolean {
  return valuation.positions.some((entry) => entry.position && entry.futures);
}

/**
 * `Priced at the latest print, extended hours included`: the line under a
 * portfolio's title. At the close, a book with markets still trading names
 * them, and the markets at their close: `Priced at the regular
 * close: BIST at its close; US still trading, at the latest print`.
 */
function valuationBasisLine(
  basis: PortfolioValuationBasis,
  futures: boolean,
  markets: { closed: string[]; trading: string[] } | null = null,
): string {
  return `Priced at ${valuationBasisText(basis, futures, markets)}`;
}

/** What a book is priced at, after "Priced at", with the markets still trading at the close (`marketsStillTrading`). */
export function valuationBasisText(
  basis: PortfolioValuationBasis,
  futures: boolean,
  markets: { closed: string[]; trading: string[] } | null = null,
): string {
  const label = valuationBasisLabel(basis, { futures });
  if (basis !== "regular-close" || !markets?.trading.length) return label;
  const closed = markets.closed.length ? `${joinWords(markets.closed)} at ${markets.closed.length === 1 ? "its" : "their"} close; ` : "";
  return `${label}: ${closed}${joinWords(markets.trading)} still trading, at the latest print`;
}

/** `US`, `US and BIST`, `US, LSE and BIST`. */
function joinWords(words: readonly string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * The markets of a book's holdings, US listings as one, split into those
 * whose regular session is over, which the close values, and those still in
 * it, whose rows are at the latest print until their close; futures, at the
 * settle, and options, at their mark, are neither. In the order the rows
 * first name them.
 */
export function marketsStillTrading(valuation: Pick<PortfolioValuation, "positions">): { closed: string[]; trading: string[] } {
  const states = new Map<string, boolean>();
  for (const { quote, metrics, position, futures } of valuation.positions) {
    if (!position || !quote || futures || metrics?.valuesAtMark) continue;
    const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
    if (!exchange) continue;
    const market = isUsListingExchange(exchange) ? "US" : exchange;
    const trading = getCompletedRegularSessionDisplay(quote) == null && quote.marketState === "REGULAR";
    states.set(market, (states.get(market) ?? false) || trading);
  }
  const markets = [...states];
  return { closed: markets.filter(([, trading]) => !trading).map(([market]) => market), trading: markets.filter(([, trading]) => trading).map(([market]) => market) };
}

/** What a row's price is when it is not a print or a close: a future's settlement, or a venue's nominal price. */
export type PortfolioValuationPriceKind = "settle" | "nominal";

/** `quotePriceKind: "nominal"` for a quote at its venue's nominal price (Quote.nominalPrice); nothing for any other. */
function quotePriceKindField(quote: Quote | null | undefined): { quotePriceKind?: "nominal" | "settle" } {
  // A future's settlement is no trade either: `quoteAsOf` is its settlement time.
  return quote?.nominalPrice ? { quotePriceKind: "nominal" } : quote?.futuresPriceKind === "settlement" ? { quotePriceKind: "settle" } : {};
}

/**
 * An As of cell: when the price a row's value uses is from (`valuationAsOf`),
 * on the reader's clock as its header says; a close dated only by its day says so, a
 * future's settlement names its session, and a nominal price the session it
 * is the venue's price for (`Fri 6 Nov nominal`).
 */
export function valuationTimeText(value: unknown, now = Date.now(), kind?: PortfolioValuationPriceKind): string {
  const time = parseReportTime(value);
  if (!time) return "—";
  return time.dateOnly ? `${formatUtcDayTime(time, now)} ${kind ?? "close"}` : formatReaderDayTime(time, now);
}

/** A yield in percent with two decimals, as DVD shows one: 2.31%. */
function formatIncomeYield(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? `${value.toFixed(2)}%` : "—";
}

/** One holding's projected years, for the DRIP table and its export. */
interface DripProjection {
  ticker: TickerRecord;
  dividend: HoldingDividend & { perShare: number; currency: string; price: number };
  shares: number;
  years: DripYear[];
}

async function showCollectionWithMarketData(
  name: string,
  ctx: CliCommandContext,
  { config, store, dataProvider, persistence }: MarketContext,
  { explain = false, basis = "latest-print", drip, dividendDeadlineMs = DIVIDEND_READ_DEADLINE_MS, futuresSources, costFxHistory = apiClient, period, real = false, cpi, onMissing }: ShowCollectionOptions,
  outcome: { readsLeftBehind: boolean } = { readsLeftBehind: false },
) {
  const tickers = (await store.loadAllTickers()).sort((left, right) =>
    left.metadata.ticker.localeCompare(right.metadata.ticker)
  );
  const collection = findCollection(config, name);

  if (!collection) {
    onMissing?.(config);
    ctx.fail(
      `Collection "${name}" was not found.`,
      `Available: ${[...config.portfolios.map((portfolio) => portfolio.name), ...config.watchlists.map((watchlist) => watchlist.name)].join(", ")}`,
    );
  }

  const matchedPortfolio = collection.kind === "portfolio" ? collection.portfolio : undefined;
  if (!matchedPortfolio && basis === "regular-close") {
    ctx.fail(`--close values a portfolio; "${collection.name}" is a watchlist.`, "Usage: gloom portfolio show <portfolio> --close");
  }
  if (!matchedPortfolio && drip) {
    ctx.fail(`--drip projects a portfolio's dividends; "${collection.name}" is a watchlist.`, "Usage: gloom portfolio show <portfolio> --drip");
  }
  if (!matchedPortfolio && period) {
    ctx.fail(`--from measures a portfolio's P&L; "${collection.name}" is a watchlist.`, "Usage: gloom portfolio show <portfolio> --from <date> [--to <date>]");
  }
  const isPortfolio = !!matchedPortfolio;
  const id = collection.id;
  const displayName = collection.name;
  const structured = ctx.cliOptions?.format != null && ctx.cliOptions.format !== "text";
  const filtered = tickers.filter((ticker) =>
    isPortfolio ? ticker.metadata.portfolios.includes(id) : ticker.metadata.watchlists.includes(id)
  );
  // A portfolio reports in its own currency, as its pane totals; a watchlist in the base currency.
  const currency = resolvePortfolioTotalsCurrency(matchedPortfolio, config.baseCurrency);
  const toBase = createBaseConverter(dataProvider, currency);
  const account = matchedPortfolio ? findCachedPortfolioAccount(config, matchedPortfolio, persistence?.resources) : null;
  const hasCash = !!resolvePortfolioCash(matchedPortfolio, account) || hasTargetWeights(matchedPortfolio);

  if (filtered.length === 0 && !structured && !hasCash) {
    console.log(cliStyles.bold(displayName));
    console.log(cliStyles.muted(`No tickers in this ${isPortfolio ? "portfolio" : "watchlist"}. Add some with ${collectionAddCommand(isPortfolio ? "portfolio" : "watchlist", displayName)}.`));
    if (explain) console.log(`\n${renderReportGlossary(EXPLAINED_REPORT, [])}`);
    return;
  }
  // The terms the report shows, which --explain follows it with.
  let explained: GlossaryEntry[] = [];

  const futuresHeld = filtered.filter((ticker) => isFuturesTicker(ticker)
    && ticker.metadata.positions.some((position) => position.portfolio === id && position.shares !== 0));
  // A book says what its day's move is from on either basis, and a list's export in its changeBasis column, so their quotes' previous closes are dated.
  const nameLanguage = languageForReport(config.language);
  const quotesRead = loadCollectionQuotes(filtered, collection, dataProvider, { datesChangeBasis: isPortfolio || structured });
  // What each holding pays a year is read beside its quote, under one deadline from here.
  const dividendsRead = matchedPortfolio && !period
    ? loadHoldingDividends(filtered.filter((ticker) => ticker.metadata.positions.some((position) => position.portfolio === id && position.shares !== 0)),
      quotesRead, dataProvider, { deadlineMs: dividendDeadlineMs })
    : null;
  const [quotes, futures, purchaseDateFx] = await Promise.all([
    quotesRead,
    isPortfolio ? loadPortfolioFuturesTerms(futuresHeld, {
      settlement: basis === "regular-close",
      sources: { history: dailyFuturesHistory(dataProvider), ...futuresSources },
    }) : undefined,
    isPortfolio ? loadPurchaseDateCostFx(filtered, { into: currency, history: costFxHistory, portfolioId: id }) : undefined,
  ]);
  // Worst of across the holdings' quotes, as the PORT and watchlist reports state it.
  const broker = !!(matchedPortfolio?.brokerId || matchedPortfolio?.brokerInstanceId);
  const holdings = !isPortfolio ? "Local watchlist" : broker ? "Your broker account" : "Local portfolio";
  const source = `${holdings} and Gloom Cloud`;
  // Valued at its quotes, a book cites the sources they name, not Gloom Cloud for a price it did not give.
  const quotedSource = bookSource(holdings, quotes.values(), dataProvider.sourceNameOf);
  if (matchedPortfolio && period) {
    await showPeriodPnl({ ctx, portfolio: matchedPortfolio, name: displayName, tickers: filtered, currency, window: period, provider: dataProvider,
      fxHistory: costFxHistory, quotes, futures: futures ?? new Map(), source, listingLabel, explain, real, ...(cpi ? { cpi } : {}) });
    return;
  }
  let freshness = isPortfolio ? undefined : quotesFreshness(quotes.values(), { source: quotedSource, datesEachVenue: true });

  if (nameLanguage.startsWith("zh-")) await loadCollectionNames(filtered);
  const valuation = matchedPortfolio
    ? await valuePortfolioPositions({ nameLanguage, tickers: filtered, quotes, portfolioId: id, currency, baseCurrency: config.baseCurrency, toBase, basis, futures, purchaseDateFx,
      previousRate: toBase.previousRate })
    : null;

  if (!structured) {
    console.log(cliStyles.bold(displayName + (isPortfolio ? ` (${currency})` : "")));
    console.log(cliStyles.muted(`${filtered.length} ticker${filtered.length === 1 ? "" : "s"}`));
    const imported = matchedPortfolio ? importedFromText(matchedPortfolio) : null;
    if (imported) console.log(cliStyles.muted(imported));
    if (isPortfolio) console.log(cliStyles.muted(valuationBasisLine(basis, futuresHeld.length > 0, valuation ? marketsStillTrading(valuation) : null)));
    console.log("");
  }

  if (matchedPortfolio && valuation) {
    // Exports carry no header line, so their source line names the basis.
    freshness = portfolioValuationFreshness(valuation, quotedSource, { note: structured });
    const {
      positions: valued,
      totalPnl,
      unavailablePnl,
      unavailableCost,
      unavailableMarketValue,
      brokerPnlSymbols,
      unknownContractSize,
      unsettled,
      costAtTodaysRate,
      exposure,
    } = valuation;
    const { allocation, cash } = await valuePortfolioAllocation({ valuation, portfolio: matchedPortfolio, account, toBase });
    const allocationBySymbol = new Map(allocation.rows.map((row) => [row.symbol, row]));
    // What each holding pays a year: trailing dividends per share times its shares, in the portfolio's currency.
    // By symbol: a lot whose cost converts at its purchase date's FX close is valued on a copy of its record.
    const held = filtered.filter((ticker) => valued.some((entry) => entry.ticker.metadata.ticker === ticker.metadata.ticker && entry.position));
    const { dividends, timedOut } = await dividendsRead!;
    outcome.readsLeftBehind = timedOut;
    // Lots without a position or shares are no lot of income; a row of their own keeps its place with none.
    const income = await portfolioIncome(valued.map((entry) => ({
      symbol: entry.position && entry.metrics ? entry.ticker.metadata.ticker : "",
      shares: entry.metrics?.totalShares ?? 0,
      value: typeof entry.row.marketValue === "number" ? entry.row.marketValue : null,
    })), dividends, toBase);
    const lotIncome = income.lots;
    const totalIncome = income.totalIncome;
    // The yield is on what is invested: cash pays no dividend, so it does not dilute it. A long-only book's is
    // its priced holdings' net value. A book that holds a short is weighed on its gross exposure, and so is its
    // yield: the net shrinks as the hedge grows (long 100k against short 80k nets 20k), which would inflate it.
    const hedged = allocation.weightBasis === "gross";
    const yieldBase = hedged ? allocation.weightBase : exposure.net;
    const portfolioYield = totalIncome != null && yieldBase != null && yieldBase > 0 ? (totalIncome / yieldBase) * 100 : null;
    // With a holding's income unknown, TOTAL still adds up those it has, and the note under the table names the
    // holdings it leaves out. Its yield is over the same base less what those are worth, so a holding that pays
    // nothing (a coin, a non-payer) still counts. The export keeps annualIncome null and knownAnnualIncome.
    const partialIncome = totalIncome == null && income.knownHoldings > 0;
    const leftOutValue = partialIncome
      ? valued.reduce((sum, entry) => {
        const value = entry.position && entry.metrics && income.gaps.has(entry.ticker.metadata.ticker) ? entry.row.marketValue : null;
        return typeof value === "number" && Number.isFinite(value) ? sum + (hedged ? Math.abs(value) : value) : sum;
      }, 0)
      : 0;
    const knownBase = partialIncome && yieldBase != null ? yieldBase - leftOutValue : null;
    const totalIncomeShown = partialIncome ? income.knownIncome : totalIncome;
    const totalYieldShown = partialIncome
      ? knownBase != null && knownBase > 0 ? (income.knownIncome / knownBase) * 100 : null
      : portfolioYield;
    const incomeUnavailable = [...income.gaps].map(([symbol, gap]) => ({ symbol, ...gap }));
    const showTargets = allocation.targetSum != null;
    // Never dropped on a narrow terminal, so --explain reads the terms off them.
    const allocationHeaders = showTargets ? ["Weight", "Target", "Drift", "Trade", "Trade Value"] : ["Weight"];
    explained = reportGlossary("PF", allocationHeaders.join("  "));
    // A ticker held in several lots carries its allocation, the whole position's, on its first row.
    const firstRows = new Set<string>();
    const lotCounts = new Map<string, number>();
    for (const entry of valued) {
      if (entry.position) lotCounts.set(entry.ticker.metadata.ticker, (lotCounts.get(entry.ticker.metadata.ticker) ?? 0) + 1);
    }
    const valuationFx = toBase.conversions();
    const positionsExport = valued.map((entry, index): Record<string, unknown> & {
      weight: number | null; targetWeight: number | null; drift: number | null; tradeShares: number | null; tradeValue: number | null;
      annualIncome: number | null; incomeYield: number | null;
    } => {
      const symbol = entry.ticker.metadata.ticker;
      const first = !firstRows.has(symbol);
      firstRows.add(symbol);
      const figures = first ? allocationBySymbol.get(symbol) : undefined;
      const dividend = entry.position ? dividends.get(symbol) : undefined;
      const lots = lotCounts.get(symbol) ?? 0;
      return {
        ...entry.row,
        weight: figures?.weight ?? null,
        targetWeight: figures?.targetWeight ?? null,
        drift: figures?.drift ?? null,
        tradeShares: figures?.tradeUnits ?? null,
        tradeValue: figures?.tradeValue ?? null,
        ...entry.valuation,
        // After the valuation fields, so every column an export had keeps its place.
        dividendPerShare: dividend?.perShare ?? null,
        dividendCurrency: dividend?.currency ?? null,
        annualIncome: lotIncome[index]?.income ?? null,
        incomeYield: lotIncome[index]?.yield ?? null,
        // Only the rows of a ticker held in several lots: `lots` says the allocation on its first row is the whole position's, `lotWeight` is this lot's own share.
        ...(lots > 1 ? { lots, lotWeight: lotWeight(typeof entry.row.marketValue === "number" ? entry.row.marketValue : null, allocation.weightBase) } : {}),
        // Futures and listed options count contracts, each `contractMultiplier` units of the price.
        ...(entry.futures && entry.position ? {
          contractMultiplier: entry.position.multiplier ?? null,
          contractSize: entry.futures.size?.size ?? null,
        } : entry.metrics?.isOption && entry.position ? (() => {
          const multiplier = positionContractMultiplier(entry.ticker, entry.position);
          return { contractMultiplier: multiplier, contractSize: multiplier && multiplier > 1 ? optionContractSizeLabel(multiplier) : null };
        })() : {}),
        // Only on a lot held in another currency: the rate its cost converted at when bought, null when at today's.
        ...costFxColumns(entry, currency, valuationFx),
      };
    });
    const partial = allocation.unpriced.length > 0 || allocation.unpricedCash.length > 0;
    const totalPnlValue = unavailablePnl.size > 0 ? null : totalPnl;
    // The value's move from the closes before, totalled under Chg and said with its base under the table: at the close
    // that is Last times the shares; at the latest print, an after-hours print included, as Value is.
    const dayMove = portfolioDayMove(valuation);
    // The whole cash line, whatever currencies it is in; a target without cash is a line of nothing.
    const cashExport = allocation.cash ? {
      ...(cash ?? { amount: 0, currency, source: "manual" as const, value: 0, balances: [] }),
      weight: allocation.cash.weight,
      targetWeight: allocation.cash.targetWeight,
      drift: allocation.cash.drift,
      tradeValue: allocation.cash.tradeValue,
    } : null;
    // Cash in several currencies is a row per currency, as a ticker held in several lots is a row per lot.
    const cashBalances = cashExport && cashExport.balances.length > 1 ? cashExport.balances : null;

    // `--drip`: each holding with a known income and a price, its lots netted: a long reinvests, a short owes.
    const dripNotProjected = new Set<string>();
    const dripProjections: DripProjection[] = [];
    if (drip) {
      for (const ticker of held) {
        const symbol = ticker.metadata.ticker;
        const dividend = dividends.get(symbol);
        if (!dividend) continue;
        const shares = valued.filter((entry) => entry.ticker.metadata.ticker === symbol && entry.position && entry.metrics)
          .reduce((sum, entry) => sum + entry.metrics!.totalShares, 0);
        if (shares === 0) continue;
        // Income the table could not show is not projected either; the note under it says why.
        if (income.gaps.has(symbol) || dividend.perShare == null || !dividend.currency) continue;
        if (dividend.perShare === 0) continue;
        if (dividend.price == null || !(dividend.price > 0)) {
          dripNotProjected.add(symbol);
          continue;
        }
        const rate = await toBase(1, dividend.currency);
        if (!Number.isFinite(rate) || rate <= 0) {
          dripNotProjected.add(symbol);
          continue;
        }
        dripProjections.push({
          ticker, shares,
          dividend: { ...dividend, perShare: dividend.perShare, currency: dividend.currency, price: dividend.price },
          years: projectDrip({ symbol, shares, perShare: dividend.perShare, price: dividend.price, rate }, drip),
        });
      }
    }
    const dripAsOf = isoDateToday();
    const dripMethod = drip
      ? `Trailing twelve-month dividends per share, share prices and exchange rates as of ${dripAsOf} held flat; ${drip.withholding}% withheld from each dividend; what is left buys shares once a year, at the year's end. A short owes each dividend in full, every year, and reinvests nothing.`
      : null;

    const accountingBasis = "Unrealized P&L on current positions; excludes realized trades, distributions and cash flows. This is not account investment return.";
    const manualAccounting = !matchedPortfolio.brokerId && !matchedPortfolio.brokerInstanceId
      ? "Manual holdings are snapshots. Reconcile shares and per-share cost after corporate actions using portfolio position set; cash distributions are not credited."
      : null;
    if (structured && drip) {
      const rows = dripProjections.flatMap(({ ticker, dividend, years }) => years.map((year) => ({
        symbol: ticker.metadata.ticker, listing: listingLabel(ticker), year: year.year,
        shares: year.shares, addedShares: year.addedShares,
        dividendPerShare: dividend.perShare, dividendCurrency: dividend.currency, price: dividend.price,
        grossIncome: year.grossIncome, withheld: year.withheld, netIncome: year.netIncome,
        netIncomeBase: year.netIncomeBase, valueBase: year.valueBase, baseCurrency: currency,
      })));
      ctx.printResult({ data: rows, metadata: {
        portfolioId: id, portfolioName: displayName, baseCurrency: currency,
        years: drip.years, withholdingPercent: drip.withholding, asOf: dripAsOf, method: dripMethod,
        annualIncome: totalIncome, knownAnnualIncome: income.knownIncome, portfolioYield,
        incomeComplete: income.gaps.size === 0, incomeUnavailable,
        notProjectedSymbols: [...dripNotProjected, ...income.gaps.keys()],
        complete: income.gaps.size === 0 && dripNotProjected.size === 0,
      }, freshness });
      return;
    }
    if (structured) {
      const fxMarks = toBase.conversions();
      // CSV and NDJSON read the cash and the total as rows; JSON keeps them in the metadata.
      const extraRows: Record<string, unknown>[] = [
        // Several currencies: a CASH row each, the whole line's weight, target, drift and trade on the first as a ticker's
        // lots carry their position's; `balanceWeight` is each currency's own share.
        ...(cashBalances ? cashBalances.map((balance, index) => ({ symbol: CASH_SYMBOL, marketValue: balance.value, baseCurrency: currency,
          weight: index === 0 ? cashExport!.weight : null, targetWeight: index === 0 ? cashExport!.targetWeight : null,
          drift: index === 0 ? cashExport!.drift : null, tradeShares: null, tradeValue: index === 0 ? cashExport!.tradeValue : null,
          cashCurrency: balance.currency, cashAmount: balance.amount, balances: cashBalances.length, balanceWeight: balance.weight }))
          : cashExport ? [{ symbol: CASH_SYMBOL, marketValue: cashExport.value, baseCurrency: currency, weight: cashExport.weight,
            targetWeight: cashExport.targetWeight, drift: cashExport.drift, tradeShares: null, tradeValue: cashExport.tradeValue }] : []),
        { symbol: "TOTAL", partial, marketValue: allocation.total, unrealizedPnl: totalPnlValue, baseCurrency: currency,
          weight: totalWeight(allocation), targetWeight: allocation.targetSum, valuationBasis: basis,
          annualIncome: totalIncome, incomeYield: portfolioYield },
      ];
      const structuredLabels = new Map(filtered.map((ticker) => [ticker.metadata.ticker, listingLabel(ticker)]));
      const structuredNamed = (symbols: Iterable<string>) => [...symbols].map((symbol) => structuredLabels.get(symbol) ?? symbol).join(", ");
      const structuredCostFxNotes = costBasisFxNotes(valuation, structuredNamed);
      ctx.printResult({ data: positionsExport, metadata: {
        portfolioId: id, portfolioName: displayName, baseCurrency: currency, currency,
        valuationBasis: basis,
        total: allocation.total, cash: cashExport, targetSum: allocation.targetSum,
        // Only on a book that holds a short: its weights are shares of `weightBase`, its gross exposure, not of the total.
        ...(allocation.weightBasis === "gross" ? { weightBasis: allocation.weightBasis, weightBase: allocation.weightBase } : {}),
        dayChange: dayMove?.change ?? null, dayChangePercent: dayMove?.changePercent ?? null, dayChangeBasis: dayMove?.basis ?? null,
        dayChangeFx: dayMove?.fx ?? null,
        unpricedCount: allocation.unpriced.length, unpricedSymbols: allocation.unpriced,
        // Only while a currency's cash has no rate into the portfolio's: left out of the total and weights as an unpriced holding is.
        ...(allocation.unpricedCash.length > 0 ? { unpricedCashCurrencies: allocation.unpricedCash } : {}),
        totalUnrealizedPnl: totalPnlValue,
        annualIncome: totalIncome, knownAnnualIncome: income.knownIncome, portfolioYield,
        incomeComplete: income.gaps.size === 0, incomeUnavailable,
        incomeBasis: "Trailing twelve-month dividends per share times shares held, in the portfolio's currency; a short owes the dividend, so its income is negative. Portfolio yield is the total over the invested value without cash: the priced holdings' net value (exposure.net), or for a book that holds a short its gross exposure (weightBase), as its weights are; annualIncome is null when any holding's income is unknown, and knownAnnualIncome sums the holdings that have one.",
        // Each rate a holding in another currency was converted at, dated, and whether it is stale.
        fxRates: toBase.conversions().filter((conversion) => conversion.currency !== conversion.baseCurrency).map(fxRateRecord),
        complete: unavailablePnl.size === 0 && unavailableCost.size === 0 && unavailableMarketValue.size === 0 && income.gaps.size === 0
          && allocation.unpricedCash.length === 0,
        unavailableSymbols: [...new Set([...unavailablePnl, ...unavailableCost, ...unavailableMarketValue])],
        unavailableCostSymbols: [...unavailableCost], brokerPnlSymbols: [...brokerPnlSymbols],
        // The priced holdings' market value: longs, shorts (negative), net and gross. Cash and unpriced holdings are not in it.
        exposure,
        ...(unknownContractSize.size > 0 ? { unknownContractSizeSymbols: [...unknownContractSize] } : {}),
        ...(unsettled.size > 0 ? { unsettledSymbols: [...unsettled] } : {}),
        // Holdings in another currency whose cost converts at today's rate: no purchase date or cost FX rate, or the date's close was not read.
        ...(costAtTodaysRate.size > 0 ? { costAtTodaysRateSymbols: [...costAtTodaysRate] } : {}),
        accountingBasis, ...(manualAccounting ? { manualAccounting } : {}),
        ...(matchedPortfolio.importedFrom ? { importedFrom: matchedPortfolio.importedFrom } : {}),
        ...(explain ? { glossary: glossaryExport(explained) } : {}),
      }, freshness }, { rows: (data) => [...(data as Record<string, unknown>[]), ...extraRows],
        exportNotes: [
          ...(fxMarks.length ? [`FX: ${fxMarks.map((mark) => baseConversionLabel(mark)).join("; ")}`] : []),
          ...structuredCostFxNotes,
        ],
        exportAppendedKeys: EXTENDED_TIME_APPENDED_KEYS, exportIdentity: bookRowIdentity("valuationAsOf") });
      return;
    }

    const money = (value: number | null | undefined, options?: { signed?: boolean }) => formatAllocationMoney(value, currency, options);
    // Values and trades in whole units keep the table inside 80 columns; prices, costs and P&L keep the minor unit.
    const wholeMoney = (value: number | null | undefined, options?: { signed?: boolean }) => formatAllocationMoney(value, currency, { ...options, whole: true });
    const allocationCells = (
      figures: { weight: number | null; targetWeight: number | null; drift: number | null; tradeValue: number | null; tradeUnits?: number | null } | undefined,
      { unpriced, units, assetCategory }: { unpriced: boolean; units?: number; assetCategory?: string },
    ): string[] => {
      const missing = unpriced ? NOT_AVAILABLE : "—";
      const weight = figures?.weight != null ? formatAllocationWeight(figures.weight) : missing;
      if (!showTargets) return [weight];
      const target = figures?.targetWeight != null ? formatAllocationWeight(figures.targetWeight) : "—";
      const hasTarget = figures?.targetWeight != null;
      const drift = figures?.drift != null ? signed(formatAllocationDrift(figures.drift), figures.drift) : hasTarget ? missing : "—";
      const trade = units == null ? "" : figures?.tradeUnits != null
        ? signed(formatTradeUnits(figures.tradeUnits, { units, assetCategory }), figures.tradeUnits)
        : hasTarget ? missing : "—";
      const tradeValue = figures?.tradeValue != null ? signed(wholeMoney(figures.tradeValue, { signed: true }), figures.tradeValue) : hasTarget ? missing : "—";
      return [weight, target, drift, trade, tradeValue];
    };

    // Income and its yield, once any share or fund has one or only lacks a rate into the portfolio's currency; otherwise the note under the table says why.
    const showIncome = showsIncomeColumns(income);
    const incomeCells = (income: number | null | undefined, yieldPercent: number | null | undefined): string[] =>
      showIncome ? [money(income), formatIncomeYield(yieldPercent)] : [];
    const extendedSessions = extendedSessionsOf(valued.map(({ extended }) => extended?.session));
    const now = Date.now();
    const asOfZone = readerColumnZoneLabel(valued.map(({ valuation }) => parseCellInstant(valuation.valuationAsOf)));
    // Where each ticker's lots end, to put its position line there.
    const lastLot = new Map<string, number>();
    valued.forEach((entry, index) => { if (entry.position) lastLot.set(entry.ticker.metadata.ticker, index); });
    // Each lot's line, and a position's line under its last lot.
    const lines = valued.map(({ ticker, quote, headline, extended, position, metrics, pnl, row, dayMove: holdingMove, valuation: priced, futures: contract }, index): string[][] => {
      const rawAsOf = valuationTimeText(priced.valuationAsOf, now, priced.valuationPriceKind);
      const asOf = asOfZone.kind === "mixed" ? withCellZoneLabel(rawAsOf, parseCellInstant(priced.valuationAsOf)) : rawAsOf;
      const price = position ? priced.valuationPrice : headline?.price;
      const move = position ? valuationChangePercent(holdingMove) : headline?.changePercent;
      const priceText = quote && price != null
        ? colorBySign(formatListPrice(price, quote, ticker), move ?? 0)
        : "—";
      const changeText = move != null ? colorBySign(formatPercentRaw(move), move) : "—";
      const quoteCells = [priceText, changeText, ...extendedCells(extendedSessions, extended, quote, ticker)];
      const exported = positionsExport[index]!;
      const symbol = ticker.metadata.ticker;
      const lots = lotCounts.get(symbol) ?? 0;
      // A lot of several weighs by its own value; its target, drift and trade belong to the position, on the line under its lots.
      const figures = lots > 1
        ? { weight: exported.lotWeight as number | null, targetWeight: null, drift: null, tradeValue: null, tradeUnits: null }
        : exported.weight != null || exported.targetWeight != null || exported.tradeValue != null
          ? { weight: exported.weight, targetWeight: exported.targetWeight, drift: exported.drift, tradeValue: exported.tradeValue, tradeUnits: exported.tradeShares }
          : undefined;
      const symbolUnits = allocationBySymbol.get(symbol)?.units ?? 0;
      if (!position || !metrics) {
        return [[listingLabel(ticker), ...quoteCells, "—", "—", "—",
          ...allocationCells(figures, { unpriced: false, units: symbolUnits, assetCategory: ticker.metadata.assetCategory }),
          ...incomeCells(null, null), "—", asOf]];
      }
      const positionCurrency = metrics.positionCurrency;
      const marketValue = row.marketValue as number | null;
      const unpriced = marketValue == null;
      const quantityOptions = { assetCategory: ticker.metadata.assetCategory, multiplier: position.multiplier, priceBasis: metrics.priceBasis, quantityCurrency: positionCurrency };
      // Futures and listed options count contracts and say what each one is: 1,000 × 100 oz, 100 × 100 sh.
      const optionMultiplier = metrics.isOption ? positionContractMultiplier(ticker, position) : null;
      const quantity = (units: number) => contract
        ? futuresQuantityText(formatMarketQuantity(units, quantityOptions), contract.size
          ?? (position.multiplier ? { size: formatMarketQuantity(position.multiplier) } : null))
        : metrics.isOption && optionMultiplier && optionMultiplier > 1
          ? futuresQuantityText(formatMarketQuantity(units, quantityOptions), { size: optionContractSizeLabel(optionMultiplier) })
          : formatMarketQuantity(units, quantityOptions);
      const costBasis = quote?.priceBasis === "points" ? "points" : metrics.priceBasis;
      const avgCost = formatMarketCostWithCurrency(position.avgCost, positionCurrency,
        { assetCategory: ticker.metadata.assetCategory, multiplier: position.multiplier, priceBasis: costBasis });
      const lotRow = [
        listingLabel(ticker),
        ...quoteCells,
        quantity(metrics.totalShares),
        costBasis === "points" && position.avgCost != null ? `${avgCost} pts` : avgCost,
        unpriced ? NOT_AVAILABLE : wholeMoney(marketValue),
        ...allocationCells(figures, { unpriced, units: symbolUnits, assetCategory: ticker.metadata.assetCategory }),
        ...incomeCells(exported.annualIncome, exported.incomeYield),
        pnl == null || !Number.isFinite(pnl) ? "—" : colorBySign(money(pnl, { signed: true }), pnl),
        asOf,
      ];
      if (lots < 2 || lastLot.get(symbol) !== index) return [lotRow];
      // The whole position under its lots: its shares and value, and the weight, target, drift and trade they add up to.
      const whole = allocationBySymbol.get(symbol);
      const wholeValue = whole?.marketValue ?? null;
      return [lotRow, [`${listingLabel(ticker)} (${lots} lots)`, "", "", ...extendedSessions.map(() => ""),
        quantity(symbolUnits), "", wholeValue == null ? NOT_AVAILABLE : wholeMoney(wholeValue),
        ...allocationCells(whole, { unpriced: wholeValue == null, units: symbolUnits, assetCategory: ticker.metadata.assetCategory }),
        ...(showIncome ? ["", ""] : []), "", ""]];
    });
    // `--limit` and `--tail` keep lots as the export keeps them; the cash and TOTAL lines are the whole book's.
    const holdingsWindow = windowTextRows(lines, ctx.cliOptions ?? {});
    const rows: string[][] = holdingsWindow.rows.flat();
    const cashRow = (label: string, value: number | null, figures: Parameters<typeof allocationCells>[0]) => [label, "", "", ...extendedSessions.map(() => ""), "", "",
      value == null ? NOT_AVAILABLE : wholeMoney(value), ...allocationCells(figures, { unpriced: value == null }), ...(showIncome ? ["", ""] : []), "", ""];
    // Each currency's cash weighs by its own value; the target, drift and trade belong to the whole cash line under them.
    for (const balance of cashBalances ?? []) {
      rows.push(cashRow(cashLineLabel(balance.currency, currency, true), balance.value,
        { weight: balance.weight, targetWeight: null, drift: null, tradeValue: null }));
    }
    if (cashExport) rows.push(cashRow(cashBalances ? CASH_SYMBOL : cashLineLabel(cashExport.currency, currency), cashExport.value, cashExport));
    const total = allocation.total;
    const totalChange = dayMove?.changePercent != null ? colorBySign(formatPercentRaw(dayMove.changePercent), dayMove.change) : "—";
    rows.push([
      cliStyles.bold(partial ? "SUBTOTAL" : "TOTAL"), "", totalChange, ...extendedSessions.map(() => ""), "", "",
      cliStyles.bold(wholeMoney(total)),
      formatAllocationWeight(totalWeight(allocation)),
      ...(showTargets ? [formatAllocationWeight(allocation.targetSum), "", "", ""] : []),
      ...(showIncome ? [cliStyles.bold(money(totalIncomeShown)), formatIncomeYield(totalYieldShown)] : []),
      totalPnlValue == null ? "—" : colorBySign(money(totalPnlValue, { signed: true }), totalPnlValue),
      "",
    ]);

    // Face amounts and contracts (futures and options) are not shares.
    const quantityHeader = filtered.some(ticker => ticker.metadata.assetCategory?.toUpperCase() === "BOND" || isOptionTicker(ticker))
      || positionsExport.some(row => row.quantityUnit === "face")
      || holdsFutures(valuation) ? "Qty" : "Shares";
    // A narrow terminal drops the cost, then the quote, then P&L, before any of the allocation.
    console.log(renderTable(
      [
        { header: "Ticker" },
        { header: "Last", align: "right", optional: true, dropPriority: 1 },
        { header: "Day %", align: "right", optional: true, dropPriority: 2 },
        // Before Chg, after Avg Cost, which is right of it at the same priority.
        ...extendedSessions.map((session) => ({ header: EXTENDED_SESSION_LABELS[session], align: "right" as const, optional: true, dropPriority: 3 })),
        { header: quantityHeader, align: "right" },
        { header: "Avg Cost", align: "right", optional: true, dropPriority: 3 },
        // Value, trade value, income and P&L are in the portfolio's currency, and their headers name it.
        { header: `Value (${currency})`, align: "right" },
        ...allocationHeaders.map((header) => ({ header: header === "Trade Value" ? `${header} (${currency})` : header, align: "right" as const })),
        // A year of trailing dividends on the shares held, dropped after the quote and before P&L.
        ...(showIncome ? [
          { header: `Income (${currency})`, align: "right" as const, optional: true, dropPriority: 0.5 },
          { header: "Yield", align: "right" as const, optional: true, dropPriority: 0.5 },
        ] : []),
        { header: `P&L (${currency})`, align: "right", optional: true },
        // When each row's price is from, so a Friday close never hides behind a newer row.
        { header: asOfZone.kind === "single" ? `As of (${asOfZone.label})` : "As of" },
      ],
      rows,
    ));
    if (holdingsWindow.note) console.log(cliStyles.muted(holdingsWindow.note));
    console.log("");
    if (valued.some((entry) => entry.position)) console.log(dayMoveLine(dayMove, currency, colorBySign, cliStyles.muted, { cashExcluded: !!cashExport }));
    if (valued.some((entry) => entry.position)) console.log(exposureLine(exposure, currency));
    // The rates the holdings in another currency are valued at, dated, so a stale one is seen beside the value it moves.
    const fxLine = fxRatesLine(toBase.conversions(), { warning: cliStyles.warning });
    if (fxLine) console.log(fxLine);
    const notes: string[] = [];
    // TOTAL's yield says what it divides: a hedged book's gross exposure, or, with cash in the book, the holdings alone.
    if (showIncome && portfolioYield != null && yieldBase != null && hedged) {
      notes.push(cliStyles.muted(`TOTAL yield is income over the gross exposure of ${wholeMoney(yieldBase)}, as the book holds a short; cash excluded.`));
    } else if (showIncome && portfolioYield != null && yieldBase != null && cashExport?.balances.some((balance) => balance.value)) {
      notes.push(cliStyles.muted(`TOTAL yield is income over the invested ${wholeMoney(yieldBase)}, cash excluded.`));
    }
    const weightNote = weightBasisLine(allocation, currency);
    if (weightNote) notes.push(cliStyles.muted(weightNote));
    // The notes name the rows as the table does.
    const labels = new Map(filtered.map((ticker) => [ticker.metadata.ticker, listingLabel(ticker)]));
    const named = (symbols: Iterable<string>) => [...symbols].map((symbol) => labels.get(symbol) ?? symbol).join(", ");
    // A future without its contract size or settlement is said once, not as a missing cost, value and P&L.
    const unsized = (symbols: ReadonlySet<string>) => [...symbols].filter((symbol) => !unknownContractSize.has(symbol) && !unsettled.has(symbol));
    if (allocation.unpriced.length > 0) {
      const count = allocation.unpriced.length;
      notes.push(cliStyles.warning(`Total and weights exclude ${count} unpriced holding${count === 1 ? "" : "s"}: ${named(allocation.unpriced)}.`));
    }
    if (cashExport?.source === "broker") notes.push(cliStyles.muted("Cash is the broker account's balance as of its last sync."));
    if (matchedPortfolio.brokerInstanceId && !account) notes.push(cliStyles.warning(BROKER_ACCOUNT_MISSING_NOTE));
    const unpricedCash = unpricedCashNote(allocation.unpricedCash, currency);
    if (unpricedCash) notes.push(cliStyles.warning(unpricedCash));
    const targetNote = describeTargetSum(allocation.targetSum, allocation.weightBasis);
    if (targetNote) notes.push(cliStyles.muted(targetNote));
    if (brokerPnlSymbols.size > 0) notes.push(cliStyles.muted(`P&L for ${named(brokerPnlSymbols)} is the broker's last snapshot.`));
    notes.push(...costBasisFxNotes(valuation, named).map((note) => cliStyles.muted(note)));
    notes.push(...costAtTodaysRateNotes(valuation, named).map((note) => cliStyles.muted(note)));
    if (unknownContractSize.size > 0) {
      notes.push(cliStyles.warning(`No contract size for ${named(unknownContractSize)}, so ${unknownContractSize.size === 1 ? "its" : "their"} value, cost and P&L are not shown.`));
    }
    if (unsettled.size > 0) {
      notes.push(cliStyles.warning(`No confirmed settlement for ${named(unsettled)}, so ${unsettled.size === 1 ? "it is" : "they are"} not valued at the close.`));
    }
    if (unsized(unavailableCost).length > 0) notes.push(cliStyles.muted(`Cost unavailable for ${named(unsized(unavailableCost))}.`));
    if (unsized(unavailablePnl).length > 0) notes.push(cliStyles.muted(`P&L unavailable for ${named(unsized(unavailablePnl))}.`));
    const incomeNote = incomeGapNote(income, { name: named, deadlineMs: dividendDeadlineMs });
    if (incomeNote) notes.push(cliStyles.muted(incomeNote));
    for (const note of notes) console.log(note);
    if (drip) {
      console.log("");
      console.log(renderSection(`DRIP projection, ${drip.years} year${drip.years === 1 ? "" : "s"}`));
      if (dripProjections.length === 0) {
        console.log(cliStyles.muted(dividends.size === 0 ? "No shares or funds to project."
          : income.gaps.size > 0 ? "Nothing to project: the income above is unavailable." : "No holding paid a dividend in the past year."));
      } else {
        const yearNumbers = Array.from({ length: drip.years }, (_, index) => index + 1);
        const finalYear = `Shares Y${drip.years}`;
        const quantity = (value: number, ticker: TickerRecord) => formatMarketQuantity(value, { assetCategory: ticker.metadata.assetCategory });
        // `--limit` and `--tail` keep holdings; TOTAL is the whole book's.
        const dripWindow = windowTextRows(dripProjections, ctx.cliOptions ?? {});
        const dripRows = dripWindow.rows.map(({ ticker, shares, years }) => [
          listingLabel(ticker),
          quantity(shares, ticker),
          quantity(years.at(-1)!.shares, ticker),
          ...years.map((year) => money(year.netIncomeBase)),
        ]);
        dripRows.push([
          cliStyles.bold("TOTAL"), "", "",
          ...yearNumbers.map((year) => cliStyles.bold(money(dripProjections.reduce((sum, entry) => sum + entry.years[year - 1]!.netIncomeBase, 0)))),
        ]);
        console.log(renderTable(
          [
            { header: "Ticker" },
            { header: "Shares", align: "right" },
            { header: finalYear, align: "right" },
            ...yearNumbers.map((year) => ({ header: `Y${year} income`, align: "right" as const })),
          ],
          dripRows,
        ));
        if (dripWindow.note) console.log(cliStyles.muted(dripWindow.note));
        const shorts = dripProjections.some((entry) => entry.shares < 0) ? "; shorts owe each dividend in full" : "";
        console.log(cliStyles.muted(`As of ${dripAsOf}: trailing dividends, prices and FX held flat; ${drip.withholding}% withheld; reinvested once a year${shorts}.`));
      }
      const unprojected = [
        ...(income.gaps.size > 0 && dripProjections.length > 0 ? [`${named([...income.gaps.keys()])} (income unavailable above)`] : []),
        ...(dripNotProjected.size > 0 ? [`${named(dripNotProjected)} (no price to reinvest at)`] : []),
      ];
      if (unprojected.length > 0) console.log(cliStyles.muted(`Not projected: ${unprojected.join("; ")}.`));
    }
  } else {
    // A list with groups runs group by group, as PF shows it, and each row names its group.
    const sections = sectionWatchlistItems(watchlistGroups(config.watchlists.find((entry) => entry.id === id)), filtered, (ticker) => ticker.metadata.ticker);
    const groupOf = new Map(sections?.flatMap((section) => section.items.map((ticker) => [ticker.metadata.ticker, section.name] as const)));
    const valued = await valueWatchlistRows({ nameLanguage, tickers: sections ? sections.flatMap((section) => section.items) : filtered, quotes, dataProvider, currency, toBase });
    const watched = sections ? valued.map((entry) => ({ ...entry, row: { ...entry.row, group: groupOf.get(entry.ticker.metadata.ticker) ?? null } })) : valued;
    if (structured) {
      // Each row's unit as `quote --csv` and QQ name it: index points, pct for a yield, JPY per USD for a pair.
      const units = new Map(valued.map((entry) => [entry.row.symbol, quoteExportUnit(entry.ticker.metadata.ticker, entry.quote ?? null)
        ?? (typeof entry.row.currency === "string" ? entry.row.currency : null)] as const));
      ctx.printResult({
        data: watched.map((entry) => entry.row),
        metadata: { watchlistId: id, watchlistName: displayName, baseCurrency: currency, ...(explain ? { glossary: [] } : {}) },
        freshness,
      }, { exportAppendedKeys: EXTENDED_TIME_APPENDED_KEYS, exportIdentity: bookRowIdentity("quoteAsOf", (row) => units.get(row.symbol)) });
      return;
    }
    // `--limit` and `--tail` keep rows of the table as every list keeps them, and the line under it says of how many.
    const window = windowTextRows(watched, ctx.cliOptions ?? {});
    const shown = window.rows;
    const shownQuotes = shown.map(({ quote }) => quote);
    freshness = quotesFreshness(shownQuotes, { source: bookSource(holdings, shownQuotes, dataProvider.sourceNameOf), datesEachVenue: true });
    const extendedSessions = extendedSessionsOf(shown.map(({ extended }) => extended?.session));
    // Funding is the one column a list earns by holding perpetual markets; any other list's table is unchanged.
    const showFunding = shown.some(({ funding }) => funding !== undefined);
    const rows = shown.map(({ ticker, quote, headline, extended, venue, marketCap, funding, stale: rowStale, lastTrade }) => {
      const priceText = quote && headline
        ? colorBySign(formatListPrice(headline.price, quote, ticker), headline.change)
        : "—";
      // A listing that no longer trades has no day's move: its last session's is years old.
      // A yield moves in basis points (-5.4bp), as `quote` and QQ give it, not a percent of a percent.
      const yieldMove = isYieldIndexSymbol(ticker.metadata.ticker) && headline?.change != null && Number.isFinite(headline.change);
      const changeText = quote?.delisting ? "—" : !headline ? "—"
        : colorBySign(yieldMove ? formatBasisPoints(headline.change!, 1) : formatPercentRaw(headline.changePercent), headline.change);
      const staleText = quote?.delisting ? delistingLabel(quote.delisting) : lastTrade ? `STALE ${lastTrade}` : "STALE";
      const clock = formatQuoteObservationClock(quote ? quoteHeadlineTime(quote) : null);
      const updated = rowStale ? cliStyles.warning(clock && !quote?.delisting ? `STALE · ${clock}` : staleText)
        : formatQuoteSessionAsOf(quote) ?? (clock || "—");
      return [
        ...sections ? [groupOf.get(ticker.metadata.ticker) ?? UNGROUPED_LABEL] : [],
        listingLabel(ticker),
        venue ?? "—",
        priceText,
        changeText,
        updated,
        ...extendedCells(extendedSessions, extended, quote, ticker),
        ...showFunding ? [funding == null ? "—" : colorBySign(formatPerpetualRate(funding, 4), funding)] : [],
        marketCap == null ? "—" : `${formatCompact(marketCap)} ${currency}`,
      ];
    });

    console.log(renderTable(
      [
        ...sections ? [{ header: "Group" }] : [],
        { header: "Ticker" },
        { header: "Exchange" },
        { header: "Last", align: "right" },
        { header: "Chg", align: "right" },
        { header: "Updated" },
        ...extendedSessions.map((session) => ({ header: EXTENDED_SESSION_LABELS[session], align: "right" as const, optional: true, dropPriority: 1 })),
        // As the TUI's FUND 8H: per eight hours whatever interval the venue pays on.
        ...showFunding ? [{ header: "Fund 8H", align: "right" as const, optional: true, dropPriority: 1 }] : [],
        // A narrow terminal drops these first.
        { header: "Mkt Cap", align: "right", optional: true, dropPriority: 2 },
      ],
      rows,
    ));
    if (window.note) console.log(cliStyles.muted(window.note));
    const notes = marketCapNotes(shown);
    if (notes.length > 0) console.log(["", ...notes.map((note) => cliStyles.muted(note))].join("\n"));
  }
  if (freshness) console.log(`\n${cliFreshnessFooter(freshness)}`);
  if (explain) console.log(`\n${renderReportGlossary(EXPLAINED_REPORT, explained)}`);
}

/** One watchlist row: the quote as the table shows it, the market cap in the base currency, and the `--json` and `--csv` row. */
interface WatchlistRowValue {
  ticker: TickerRecord;
  quote: CollectionQuote | undefined;
  headline: ActiveQuoteDisplay | null;
  extended: ExtendedSessionDisplay | null;
  kind: TickerInstrumentKind;
  /** The Exchange column: the quote's venue, else the saved one. */
  venue: string | null;
  marketCap: number | null;
  /** A perpetual market's funding per eight hours, as a fraction; null when its market cannot be read, undefined for any other row. */
  funding: number | null | undefined;
  /** Whether the quote is stale, as the closing line counts it. */
  stale: boolean;
  /** The exchange-local date of the quote's last trade. */
  lastTrade: string | null;
  row: Record<string, unknown>;
}

/** Financials requested at once, the most the app asks for at a time. */
const FINANCIALS_BATCH_SIZE = 64;

/**
 * The financials of the listings whose quote carries no market cap, and of
 * every share, through the same batched request the watchlist pane makes. A
 * lightweight quote, as US listings are served, leaves the capitalization to
 * the fundamentals, and a share's share count prices it at its quote.
 */
async function loadMarketCapFinancials(
  tickers: readonly TickerRecord[],
  quotes: ReadonlyMap<string, CollectionQuote>,
  dataProvider: Pick<DataProvider, "getTickerFinancials" | "getTickerFinancialsBatch">,
): Promise<Map<string, TickerFinancials>> {
  // A share's cap comes at the price beside it (liveMarketCapitalization), on the share count `ticker` shows: the
  // cap a quote carries was measured at another price (BA:LSE's 60.77B GBP beside the 60.96B its close makes).
  const needed = tickers.filter((ticker) => {
    const quote = quotes.get(ticker.metadata.ticker);
    return !selectMarketCapitalization(quote, undefined) || quote?.instrumentType === "EQUITY";
  });
  const financials = new Map<string, TickerFinancials>();
  if (needed.length === 0) return financials;
  const targets = needed.map((ticker) => ({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange }));
  if (dataProvider.getTickerFinancialsBatch) {
    await Promise.all(chunked(targets, FINANCIALS_BATCH_SIZE).map(async (batch) => {
      const results = await dataProvider.getTickerFinancialsBatch!(batch).catch(logFailure("portfolio-list.cli.render", "Load market cap financials batch failed", []));
      batch.forEach((target, index) => {
        const value = (results.find((result) => result.target === target) ?? results[index])?.financials;
        if (value) financials.set(target.symbol, value);
      });
    }));
    return financials;
  }
  await mapWithConcurrency(targets, LIST_FINANCIALS_CONCURRENCY, async (target) => {
    const value = await dataProvider.getTickerFinancials(target.symbol, target.exchange).catch(logFailure("portfolio-list.cli.render", "Load market cap financials failed", null));
    if (value) financials.set(target.symbol, value);
  });
  return financials;
}

/** Perpetual markets read at once, the most the app asks for at a time. */
const PERPETUAL_CONCURRENCY = 8;

/**
 * The funding per eight hours of each perpetual market in a list, by ticker, as `quote` reads it: null for a market
 * that cannot be read. A list without perpetual markets reads nothing.
 */
async function loadPerpetualFunding(tickers: readonly TickerRecord[]): Promise<Map<string, number | null>> {
  const markets = tickers.flatMap((ticker) => {
    const listing = perpetualListing(ticker.metadata.ticker, ticker.metadata.exchange);
    return listing ? [{ symbol: ticker.metadata.ticker, listing }] : [];
  });
  const funding = new Map<string, number | null>();
  await mapWithConcurrency(markets, PERPETUAL_CONCURRENCY, async ({ symbol, listing }) => {
    funding.set(symbol, await loadPerpetualMarket(listing).then((market) => market?.row.fundingRate8h ?? null, logFailure("portfolio-list.cli.render", "Load perpetual funding failed", null)));
  });
  return funding;
}

/** Watchlist rows as `watchlist show` prints them, with the market cap the watchlist pane shows. */
async function valueWatchlistRows({
  nameLanguage,
  tickers,
  quotes,
  dataProvider,
  currency,
  toBase,
}: {
  nameLanguage?: AppLanguage;
  tickers: readonly TickerRecord[];
  quotes: ReadonlyMap<string, CollectionQuote>;
  dataProvider: Pick<DataProvider, "getTickerFinancials" | "getTickerFinancialsBatch">;
  currency: string;
  toBase: ((value: number, fromCurrency: string) => Promise<number>) & { usdRate?: (currency: string) => Promise<unknown> };
}): Promise<WatchlistRowValue[]> {
  const listingColumns = listingColumnsFor(nameLanguage);
  // Every currency's rate asked at once, beside the financials, not one after another as the rows reach a new
  // one: a list across five currencies waited a second and more for them.
  const warmRates = (codes: readonly string[]) => toBase.usdRate ? Promise.all([...new Set(codes)].map((code) => toBase.usdRate!(code))) : null;
  const [financials, perpetualFunding] = await Promise.all([
    loadMarketCapFinancials(tickers, quotes, dataProvider),
    loadPerpetualFunding(tickers),
    warmRates([currency, ...[...quotes.values()].flatMap((quote) => quote?.currency ? [quote.currency] : [])]),
  ]);
  const known = (value: number | null | undefined): number | null => value != null && Number.isFinite(value) ? value : null;
  // The export carries funding on the table's terms: only for a list that holds perpetual markets.
  const hasPerpetuals = perpetualFunding.size > 0;
  const hasYields = tickers.some((ticker) => isYieldIndexSymbol(ticker.metadata.ticker));
  const caps = tickers.map((ticker) => {
    const quote = quotes.get(ticker.metadata.ticker);
    const snapshot = financials.get(ticker.metadata.ticker);
    return liveMarketCapitalization(quote, snapshot?.fundamentals) ?? liveMarketCapitalization(snapshot?.quote, snapshot?.fundamentals);
  });
  await warmRates(caps.flatMap((cap) => cap ? [cap.currency] : []));
  const values: WatchlistRowValue[] = [];
  for (const [index, ticker] of tickers.entries()) {
    const symbol = ticker.metadata.ticker;
    const quote = quotes.get(symbol);
    const snapshot = financials.get(symbol);
    const { headline, extended } = collectionQuoteHeadline(quote);
    const cap = caps[index];
    const marketCap = cap ? listedMarketCapitalization(known(await toBase(cap.value, cap.currency))) : null;
    const kind = resolveTickerInstrumentKind(ticker, { quote: quote ?? snapshot?.quote });
    const venue = exchangeShortName(quote?.tradingExchangeName || quote?.exchangeName, quote?.fullExchangeName) || ticker.metadata.exchange || null;
    const funding = perpetualFunding.get(symbol);
    const stale = quoteFreshnessFields(quote).stale === true;
    const lastTrade = quote ? lastTradeDate(quote) : null;
    const yieldIndex = isYieldIndexSymbol(symbol);
    values.push({
      ticker, quote, headline, extended, kind, venue, marketCap, funding, stale, lastTrade,
      row: {
        // A listing abroad by its venue (ASML:AMS, 2330:TWSE), so a join on the export never meets the US line.
        symbol: watchlistMemberSymbol(ticker.metadata),
        ...listingColumns(ticker, quote),
        exchange: venue,
        kind,
        currency: quote?.currency || ticker.metadata.currency || null,
        price: known(headline?.price),
        change: known(headline?.change),
        changePercent: known(headline?.changePercent),
        // What the move is measured from, as `quote` and QQ say it (`vs Thu 3 Dec close`, `since 00:00 UTC`).
        changeBasis: headline ? changeBasisText(quote) : null,
        // A yield moves in basis points, as `quote` and QQ give it: a column a list earns by holding one.
        ...hasYields ? { changeBasisPoints: yieldIndex && known(headline?.change) != null ? toBasisPoints(headline!.change!, 1) : null } : {},
        ...extendedQuoteFields(extended),
        // An index's or a pair's 0 is volume nobody counts: blank, as `quote` leaves it.
        volume: reportedQuoteVolume(quote),
        ...hasPerpetuals ? { fundingRate8h: known(funding) } : {},
        marketCap,
        marketCapCurrency: marketCap == null ? null : currency,
        // When the price shown was observed, as `quote` dates it, in epoch ms; an export's as_of gives it in ISO.
        quoteAsOf: quote ? known(quoteHeadlineTime(quote)) : null,
        // A stale quote (as the source line counts it) and the exchange-local date it last traded.
        stale,
        lastTradeDate: lastTrade,
        // Only at a nominal price: `quoteAsOf` is the last print, older than the session that price is for.
        ...quotePriceKindField(quote),
        // A listing that no longer trades: its status and last session.
        ...quote?.delisting ? { delisting: quote.delisting } : {},
        ...extendedTimeField(extended, quote),
      },
    });
  }
  return values;
}

/** Kinds of listing that have no market cap at all, as a note names them. */
const NO_MARKET_CAP: Partial<Record<TickerInstrumentKind, string>> = {
  fund: "funds",
  index: "indices",
  currency: "currencies",
  future: "futures",
  perpetual: "perpetuals",
  prediction: "prediction markets",
  option: "options",
  bond: "bonds",
};
const NOTE_NAMES = 10;

function namedList(labels: readonly string[]): string {
  const more = labels.length - NOTE_NAMES;
  return `${labels.slice(0, NOTE_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Why a Mkt Cap cell is blank: funds and indices have none; a company or coin whose figure did not come is unavailable. */
function marketCapNotes(rows: readonly WatchlistRowValue[]): string[] {
  const blank = rows.filter((row) => row.marketCap == null);
  const notes: string[] = [];
  const byKind = new Map<string, string[]>();
  for (const row of blank) {
    const group = NO_MARKET_CAP[row.kind] ?? "";
    byKind.set(group, [...byKind.get(group) ?? [], listingLabel(row.ticker)]);
  }
  for (const [group, labels] of byKind) {
    if (group) notes.push(`No market cap for ${group}: ${namedList(labels)}.`);
  }
  const unavailable = byKind.get("");
  if (unavailable?.length) notes.push(`Market cap unavailable for ${namedList(unavailable)}.`);
  return notes;
}
