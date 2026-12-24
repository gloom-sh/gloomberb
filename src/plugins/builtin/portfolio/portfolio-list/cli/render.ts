import { collectionDisplayName } from "../../../../../i18n/workspace-names";
import { createBaseConverter } from "../../../../../cli/base-converter";
import { baseConversionLabel } from "../../../../../cli/base-conversion-label";
import { commandWord } from "../../../../../utils/shell-word";
import { withMarketData } from "../../../../../cli/scoped-context";
import { countCollectionTickers, countWatchlistRows } from "../../../../../cli/helpers";
import { windowTextRows } from "../../../../../cli/row-window";
import {
  cliStyles,
  colorBySign,
  renderSection,
  renderTable,
} from "../../../../../utils/cli-output";
import { formatCompact, formatPercentRaw } from "../../../../../utils/format";
import { getLanguage } from "../../../../../i18n";
import { formatMarketCostWithCurrency, formatMarketQuantity } from "../../../../../market-data/market/format";
import {
  isOptionTicker,
  optionContractSizeLabel,
  positionContractMultiplier,
} from "../../../../../portfolio/position-metrics";
import {
  type PortfolioValuationBasis,
} from "../../../../../portfolio/valuation-basis";
import {
  futuresQuantityText,
  isFuturesTicker,
} from "../../../../../portfolio/futures-positions";
import { dailyFuturesHistory, loadPortfolioFuturesTerms, type PortfolioFuturesSources } from "../../../../../portfolio/futures-terms";
import { loadPurchaseDateCostFx, type CostFxHistoryClient } from "../../../../../portfolio/cost-fx";
import { apiClient } from "../../../../../api-client";
import { parseCellInstant, readerColumnZoneLabel, withCellZoneLabel } from "../../../../../utils/utc-time";
import { bookSource, quoteFreshnessFields } from "../../../shared/report-freshness";
import { resolvePortfolioTotalsCurrency } from "../summary/totals";
import {
  EXTENDED_SESSION_LABELS,
  quoteHeadlineTime,
} from "../../../../../market-data/market/status";
import { formatPerpetualRate } from "../../../../../portfolio/column-values";
import type { AppConfig } from "../../../../../types/config";
import type { CliCommandContext } from "../../../../../types/plugin";
import type { MarketContext } from "../../../../../cli/types";
import type { Portfolio, TickerRecord, Watchlist } from "../../../../../types/ticker";
import { delistingLabel } from "../../../../../market-data/quotes/delisting";
import { portfolioDisplayTicker } from "../../../../../portfolio/display-ticker";
import { quoteExportUnit } from "../../../../../market-data/quotes/export-identity";
import { isYieldIndexSymbol } from "../../../../../tickers/index-roots";
import { formatBasisPoints } from "../../../../../utils/basis-points";
import { formatQuoteObservationClock, formatQuoteSessionAsOf } from "../../../../../market-data/quotes/time";
import { cliFreshnessFooter } from "../../../../../cli/result";
import { renderReportGlossary, reportGlossary, type GlossaryEntry } from "../../../../../cli/glossary";
import { quotesFreshness } from "../../../../../cli/freshness";
import {
  BROKER_ACCOUNT_MISSING_NOTE,
  CASH_SYMBOL,
  cashLineLabel,
  describeTargetSum,
  formatAllocationDrift,
  formatAllocationMoney,
  formatAllocationWeight,
  formatTradeUnits,
  hasTargetWeights,
  lotWeight,
  resolvePortfolioCash,
} from "../../../../../portfolio/allocation";
import { findCachedPortfolioAccount } from "../cached-account";
import { importedFromText } from "../imported-from";
import {
  collectionsStartingWith,
  findNamedCollection,
  type CollectionNameOptions,
} from "../../../../../portfolio/collection-name";
import { isoDateToday } from "../../../../../utils/calendar-date";
import type { PriceWindow } from "../../../../../utils/price-window";
import { showPeriodPnl } from "./period-report";
import { sectionWatchlistItems, UNGROUPED_LABEL, watchlistGroups } from "../../../../../portfolio/watchlist-groups";
import { DIVIDEND_READ_DEADLINE_MS, incomeGapNote, loadHoldingDividends, portfolioIncome, projectDrip, showsIncomeColumns, type DripYear, type HoldingDividend } from "../income";
import {
  type CollectionMatch,
  type CollectionQuote,
  loadCollectionQuotes,
  listingLabel,
  EXTENDED_TIME_APPENDED_KEYS,
  NOT_AVAILABLE,
  extendedSessionsOf,
  formatListPrice,
  extendedCells,
} from "./collection-quotes";
import {
  valuePortfolioPositions,
  valuePortfolioAllocation,
  costFxColumns,
  portfolioDayMove,
  totalWeight,
  costBasisFxNotes,
  fxRateRecord,
  valuationChangePercent,
  dayMoveLine,
  exposureLine,
  fxRatesLine,
  weightBasisLine,
  unpricedCashNote,
  costAtTodaysRateNotes,
} from "./valuation";
import {
  valuationBasisLine,
  marketsStillTrading,
  portfolioValuationFreshness,
  bookRowIdentity,
  valuationTimeText,
  holdsFutures,
} from "./valuation-basis";
import { valueWatchlistRows, marketCapNotes } from "./watchlist-rows";
import { formulaChangeCell, formulaExportRow, formulaValueText, listFormulaLegs, valueFormulas } from "./formula-quotes";
import { legKey } from "../../../../../portfolio/formula-rows/spec";
import { lastTradeDate } from "../../../../../tickers/listing-fate";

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
        String(countWatchlistRows(tickers, watchlist)),
      ]),
    ));
  }
  // Nothing in any of them: the commands that fill one, as `alerts` names the one that adds an alert.
  const empty = [
    ...config.portfolios.map((portfolio) => countCollectionTickers(tickers, "portfolios", portfolio.id)),
    ...config.watchlists.map((watchlist) => countWatchlistRows(tickers, watchlist)),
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

/** Colors a signed figure only when its text shows a nonzero digit. */
function signed(text: string, value: number | null | undefined): string {
  return /[1-9]/.test(text) ? colorBySign(text, value) : text;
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
  ).map(portfolioDisplayTicker);
  // A portfolio reports in its own currency, as its pane totals; a watchlist in the base currency.
  const currency = resolvePortfolioTotalsCurrency(matchedPortfolio, config.baseCurrency);
  const toBase = createBaseConverter(dataProvider, currency);
  const account = matchedPortfolio ? findCachedPortfolioAccount(config, matchedPortfolio, persistence?.resources) : null;
  const hasCash = !!resolvePortfolioCash(matchedPortfolio, account) || hasTargetWeights(matchedPortfolio);

  const watchlist = isPortfolio ? undefined : config.watchlists.find((entry) => entry.id === id);
  const legs = listFormulaLegs(watchlist, tickers, filtered);
  const formulaCount = Object.keys(legs.formulas).length;

  if (filtered.length === 0 && formulaCount === 0 && !structured && !hasCash) {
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
  // A formula's listings are quoted beside the list's own, dated so that sessions apart are told apart.
  const quotesRead = loadCollectionQuotes([...filtered, ...legs.extra], collection, dataProvider, { datesChangeBasis: isPortfolio || structured || formulaCount > 0 });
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

  const valuation = matchedPortfolio
    ? await valuePortfolioPositions({ tickers: filtered, quotes, portfolioId: id, currency, baseCurrency: config.baseCurrency, toBase, basis, futures, purchaseDateFx,
      previousRate: toBase.previousRate })
    : null;

  if (!structured) {
    console.log(cliStyles.bold(displayName + (isPortfolio ? ` (${currency})` : "")));
    const count = filtered.length + formulaCount;
    console.log(cliStyles.muted(`${count} ${formulaCount > 0 ? "row" : "ticker"}${count === 1 ? "" : "s"}`));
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
    // A list with groups runs group by group, as PF shows it, and each row names its group. A formula sits among the tickers by its text.
    const formulas = new Map((await valueFormulas(legs, quotes, dataProvider)).map((entry) => [entry.key, entry] as const));
    const items: Array<{ key: string; label: string; ticker: TickerRecord | null }> = filtered.map((ticker) => ({ key: ticker.metadata.ticker, label: ticker.metadata.ticker, ticker }));
    if (formulas.size > 0) {
      items.push(...[...formulas.values()].map(({ key, formula }) => ({ key, label: formula.expression, ticker: null })));
      items.sort((left, right) => left.label.localeCompare(right.label));
    }
    const sections = sectionWatchlistItems(watchlistGroups(watchlist), items, (item) => item.key);
    const groupOf = new Map(sections?.flatMap((section) => section.items.map((item) => [item.key, section.name] as const)));
    const ordered = sections ? sections.flatMap((section) => section.items) : items;
    const valued = await valueWatchlistRows({ tickers: ordered.flatMap(({ ticker }) => ticker ?? []), quotes, dataProvider, currency, toBase });
    const byKey = new Map(valued.map((entry) => [entry.ticker.metadata.ticker, entry]));
    const watched = ordered.map(({ key }) => byKey.get(key) ?? formulas.get(key)!);
    const keyOf = (entry: typeof watched[number]) => "ticker" in entry ? entry.ticker.metadata.ticker : entry.key;
    if (structured) {
      // Each row's unit as `quote --csv` and QQ name it: index points, pct for a yield, JPY per USD for a pair.
      const units = new Map<unknown, string | null>([
        ...valued.map((entry) => [entry.row.symbol, quoteExportUnit(entry.ticker.metadata.ticker, entry.quote ?? null)
          ?? (typeof entry.row.currency === "string" ? entry.row.currency : null)] as const),
        ...[...formulas.values()].map(({ formula, value }) => [formula.expression, value.series?.statedUnit ?? value.series?.unit ?? null] as const),
      ]);
      ctx.printResult({
        data: watched.map((entry) => ({ ..."ticker" in entry ? entry.row : formulaExportRow(entry), ...sections ? { group: groupOf.get(keyOf(entry)) ?? null } : {} })),
        metadata: { watchlistId: id, watchlistName: displayName, baseCurrency: currency, ...(explain ? { glossary: [] } : {}) },
        freshness,
      }, { exportAppendedKeys: EXTENDED_TIME_APPENDED_KEYS, exportIdentity: bookRowIdentity("quoteAsOf", (row) => units.get(row.symbol)) });
      return;
    }
    // `--limit` and `--tail` keep rows of the table as every list keeps them, and the line under it says of how many.
    const window = windowTextRows(watched, ctx.cliOptions ?? {});
    const shown = window.rows.flatMap((entry) => "ticker" in entry ? [entry] : []);
    const shownFormulas = window.rows.flatMap((entry) => "ticker" in entry ? [] : [entry]);
    // A leg off the list is read for its formula all the same, so its quote dates and sources the report too.
    const shownQuotes = [...shown.map(({ quote }) => quote), ...shownFormulas.flatMap(({ formula }) => formula.legs.map((leg) => quotes.get(legs.records.get(legKey(leg))?.metadata.ticker ?? "")))];
    freshness = quotesFreshness(shownQuotes, { source: bookSource(holdings, shownQuotes, dataProvider.sourceNameOf), datesEachVenue: true });
    const extendedSessions = extendedSessionsOf(shown.map(({ extended }) => extended?.session));
    // Funding is the one column a list earns by holding perpetual markets; any other list's table is unchanged.
    const showFunding = shown.some(({ funding }) => funding !== undefined);
    const updatedCell = (quote: CollectionQuote | null | undefined, stale: boolean, lastTrade: string | null) => {
      const staleText = quote?.delisting ? delistingLabel(quote.delisting) : lastTrade ? `STALE ${lastTrade}` : "STALE";
      const clock = formatQuoteObservationClock(quote ? quoteHeadlineTime(quote) : null);
      return stale ? cliStyles.warning(clock && !quote?.delisting ? `STALE · ${clock}` : staleText)
        : formatQuoteSessionAsOf(quote) ?? (clock || "—");
    };
    const rows = window.rows.map((entry) => {
      if (!("ticker" in entry)) {
        const { key, formula, value } = entry;
        const live = (text: string) => value.apart ? cliStyles.muted(text) : colorBySign(text, value.change);
        return [
          ...sections ? [groupOf.get(key) ?? UNGROUPED_LABEL] : [],
          formula.expression, "", live(formulaValueText(value)), live(formulaChangeCell(value)),
          updatedCell(value.dated, quoteFreshnessFields(value.dated).stale === true, value.dated ? lastTradeDate(value.dated) : null),
          ...extendedSessions.map(() => ""), ...showFunding ? [""] : [], "",
        ];
      }
      const { ticker, quote, headline, extended, venue, marketCap, funding, stale: rowStale, lastTrade } = entry;
      const priceText = quote && headline
        ? colorBySign(formatListPrice(headline.price, quote, ticker), headline.change)
        : "—";
      // A listing that no longer trades has no day's move: its last session's is years old.
      // A yield moves in basis points (-5.4bp), as `quote` and QQ give it, not a percent of a percent.
      const yieldMove = isYieldIndexSymbol(ticker.metadata.ticker) && headline?.change != null && Number.isFinite(headline.change);
      const changeText = quote?.delisting ? "—" : !headline ? "—"
        : colorBySign(yieldMove ? formatBasisPoints(headline.change!, 1) : formatPercentRaw(headline.changePercent), headline.change);
      return [
        ...sections ? [groupOf.get(ticker.metadata.ticker) ?? UNGROUPED_LABEL] : [],
        listingLabel(ticker),
        venue ?? "—",
        priceText,
        changeText,
        updatedCell(quote, rowStale, lastTrade),
        ...extendedCells(extendedSessions, extended, quote, ticker),
        ...showFunding ? [funding == null ? "—" : colorBySign(formatPerpetualRate(funding, 4), funding)] : [],
        marketCap == null ? "—" : `${formatCompact(marketCap, { locale: getLanguage() })} ${currency}`,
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
    const notes = [...shownFormulas.flatMap(({ formula, value }) => value.note ? [`${formula.expression}: ${value.note}`] : []), ...marketCapNotes(shown)];
    if (notes.length > 0) console.log(["", ...notes.map((note) => cliStyles.muted(note))].join("\n"));
  }
  if (freshness) console.log(`\n${cliFreshnessFooter(freshness)}`);
  if (explain) console.log(`\n${renderReportGlossary(EXPLAINED_REPORT, explained)}`);
}

