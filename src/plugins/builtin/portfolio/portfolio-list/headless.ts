import { createBaseConverter } from "../../../../cli/base-converter";
import { baseConversionLabel } from "../../../../cli/base-conversion-label";
import { heldCurrencyUnit } from "../../../../utils/currency-units";
import type {
  HeadlessPaneColumn,
  HeadlessPaneContext,
  HeadlessPaneDefinition,
  HeadlessPaneRow,
  HeadlessRowsResult,
} from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import type { Quote } from "../../../../types/financials";
import { formatNumber, formatPercentRaw } from "../../../../utils/format";
import { displayTickerKey } from "../../../../utils/exchanges";
import { quoteExportFeed } from "../../../../market-data/quotes/export-identity";
import { formatQuoteObservationClock } from "../../../../market-data/quotes/time";
import { findCollection } from "./cli/render";
import type { PortfolioValuationBasis } from "../../../../portfolio/valuation-basis";
import { futuresQuantityText, isFuturesTicker } from "../../../../portfolio/futures-positions";
import { isOptionTicker, optionContractSizeLabel, positionContractMultiplier } from "../../../../portfolio/position-metrics";
import { portfolioDisplayTicker } from "../../../../portfolio/display-ticker";
import { dailyFuturesHistory, loadPortfolioFuturesTerms } from "../../../../portfolio/futures-terms";
import { loadPurchaseDateCostFx } from "../../../../portfolio/cost-fx";
import {
  extendedPrintTime, quoteHeadlineTime, quoteSessionStateLabel, regularSessionMove, type ExtendedSession,
} from "../../../../market-data/market/status";
import {
  BROKER_ACCOUNT_MISSING_NOTE,
  CASH_SYMBOL,
  cashLineLabel,
  describeTargetSum,
  formatAllocationDrift,
  formatAllocationWeight,
  formatTradeUnits,
  lotWeight,
  type PortfolioAllocation,
} from "../../../../portfolio/allocation";
import { currencyPriceMinDigits, formatMarketCostWithCurrency, formatMarketPrice, formatMarketQuantity } from "../../../../market-data/market/format";
import { resolvePortfolioTotalsCurrency } from "./summary/totals";
import { bookSource, brokerNameOf, quoteFreshnessFields } from "../../shared/report-freshness";
import { extendedPriceColumn, extendedPrintTimeColumn } from "../../shared/extended-print";
import { importedFromText } from "./imported-from";
import { collectionsStartingWith, describeCollections } from "../../../../portfolio/collection-name";
import { currentListingName } from "../../../../tickers/listing-name";
import { clampLimit, limitOption } from "../../shared/headless-options";
import { readPriceWindow, type PriceWindow } from "../../../../utils/price-window";
import { loadPeriodPnl, periodBasisText, periodBoughtText, periodCurrencyParts, periodFxLabel, periodFxMarks, periodUnpricedText } from "./period-pnl";
import { holdsFutures, marketsStillTrading, valuationBasisText, valuationTimeText } from "./cli/valuation-basis";
import {
  collectionQuoteHeadline,
  extendedQuoteFields,
  extendedSessionsOf,
  listingLabel,
  loadCollectionQuotes,
  type CollectionMatch,
} from "./cli/collection-quotes";
import { listFormulaLegs, valueFormulas, type ValuedFormula } from "./cli/formula-quotes";
import { formulaName } from "../../../../portfolio/formula-rows/add";
import { formulaCurrency, formulaDigits } from "../../../../portfolio/formula-rows/cells";
import {
  costAtTodaysRateNotes,
  costBasisFxLabel,
  costBasisFxNotes,
  costFxColumns,
  dayMoveLine,
  directFxFields,
  exposureLine,
  portfolioDayMove,
  totalWeight,
  unpricedCashNote,
  valuePortfolioAllocation,
  valuePortfolioPositions,
  weightBasisLine,
  type PortfolioValuation,
} from "./cli/valuation";

/** The regular session's move (regularSessionMove), and its basis when there is one. */
function regularChangeFields(quote: Quote | undefined, change: unknown) {
  const value = regularSessionMove(quote, change);
  return { changePercent: value, changeBasis: value == null ? null : "regular-session" };
}

const DEFAULT_ROW_LIMIT = 50;
const MAX_ROW_LIMIT = 200;

const amount = (value: unknown) => formatNumber(typeof value === "number" ? value : undefined, 2);
/** Market values and trades in whole units, as `portfolio show` prints them. */
const wholeAmount = (value: unknown) => formatNumber(typeof value === "number" ? value : undefined, 0);
const signedAmount = (value: unknown) => (
  typeof value === "number" && Number.isFinite(value) ? `${value > 0 && /[1-9]/.test(wholeAmount(value)) ? "+" : ""}${wholeAmount(value)}` : formatNumber(undefined)
);
const percent = (value: unknown) => formatPercentRaw(typeof value === "number" ? value : undefined);
const weight = (value: unknown) => formatAllocationWeight(typeof value === "number" ? value : null);
const drift = (value: unknown) => formatAllocationDrift(typeof value === "number" ? value : null);
/** Shares, or a future's contracts and what each one is: 1,000 × 100 oz. */
const quantity = (value: unknown, row: HeadlessPaneRow) => {
  if (typeof value !== "number") return formatNumber(undefined);
  const text = formatMarketQuantity(value, { assetCategory: textOf(row.assetCategory) });
  const size = textOf(row.contractSize) ?? (typeof row.contractMultiplier === "number" ? formatMarketQuantity(row.contractMultiplier) : undefined);
  return size ? futuresQuantityText(text, { size }) : text;
};
const tradeUnits = (value: unknown, row: HeadlessPaneRow) => (
  typeof value === "number" ? formatTradeUnits(value, { units: finite(row.shares) ?? 0, assetCategory: textOf(row.assetCategory) }) : formatNumber(undefined)
);
/** Money per unit at the currency's minor digits: $230.00, not 230. */
const unitMoney = (currencyKey: string) => (value: unknown, row: HeadlessPaneRow) => (
  typeof value === "number"
    ? formatMarketPrice(value, { assetCategory: textOf(row.assetCategory), minimumFractionDigits: currencyPriceMinDigits(textOf(row[currencyKey])) })
    : formatNumber(undefined)
);

/**
 * The average cost as Ccy reads it, or with its own unit where the position
 * is held in another (3,450.00p beside a GBP Last), as `portfolio show` writes
 * it: a cost in pence read as pounds was a hundred times Last.
 */
const avgCostText = (value: unknown, row: HeadlessPaneRow) => {
  const held = textOf(row.positionCurrency);
  return typeof value === "number" && held && (held !== textOf(row.priceCurrency) || heldCurrencyUnit(held).divisor !== 1)
    ? formatMarketCostWithCurrency(value, held, { assetCategory: textOf(row.assetCategory) })
    : unitMoney("positionCurrency")(value, row);
};

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

const POSITION_COLUMNS: HeadlessPaneColumn[] = [
  { key: "symbol", header: "Ticker" },
  { key: "name", header: "Name" },
  { key: "exchange", header: "Exchange" },
  { key: "shares", header: "Qty", align: "right", format: quantity },
  { key: "avgCost", header: "Avg Cost", align: "right", format: unitMoney("positionCurrency"), textFormat: avgCostText, unitKey: "positionCurrency",
    // The unit column came after the export's columns were set: it closes the row, so none of them moves.
    unitColumn: "last", description: "Per unit, in the position's currency, which exports name in their last column." },
  { key: "price", header: "Last", align: "right", format: unitMoney("priceCurrency"), description: "In the quote's currency." },
  { key: "priceCurrency", header: "Ccy" },
  { key: "changePercent", header: "Regular %", align: "right", format: percent },
  { key: "marketValue", header: "Mkt Val", align: "right", format: wholeAmount, description: "In the portfolio's currency; negative for shorts." },
  { key: "unrealizedPnl", header: "P&L", align: "right", format: amount, description: "Unrealized, in the portfolio's currency." },
  { key: "weight", header: "Weight", align: "right", format: weight, description: "Percent of the total value, cash included; unpriced holdings are left out." },
];

/** Columns whose amounts are in the portfolio's currency, whatever the listing's. */
const BOOK_CURRENCY_KEYS: ReadonlySet<string> = new Set(["marketValue", "unrealizedPnl", "tradeValue", "pnl"]);

/** `columns` with the portfolio's currency in the header of each column in it: Mkt Val (CAD) beside a USD Last. */
function withBookCurrency(columns: HeadlessPaneColumn[], currency: string): HeadlessPaneColumn[] {
  return columns.map((column) => BOOK_CURRENCY_KEYS.has(column.key) ? { ...column, header: `${column.header} (${currency})` } : column);
}

/** The weight of a book that holds a short: a share of its gross exposure. */
const GROSS_WEIGHT_DESCRIPTION = "Percent of gross exposure, longs plus shorts at their absolute value, as the book holds a short; negative for a short, cash and unpriced holdings left out.";

/** Last, after the targets: when the price each row is valued at is from. */
const VALUATION_TIME_COLUMN: HeadlessPaneColumn = {
  key: "valuationAsOf",
  header: "As of (UTC)",
  clockHeader: "As of",
  // Exports keep the ISO time; the text reads on the reader's clock.
  textFormat: (value, row) => valuationTimeText(value, undefined,
    row.valuationPriceKind === "settle" || row.valuationPriceKind === "nominal" ? row.valuationPriceKind : undefined),
  shrink: false,
  description: "When the price the row is valued at is from: its print, or the regular close with --close (a future's settlement).",
};

/** Shown once the portfolio has a target weight. */
const TARGET_COLUMNS: HeadlessPaneColumn[] = [
  { key: "targetWeight", header: "Target", align: "right", format: weight, description: "Target weight, in percent." },
  { key: "drift", header: "Drift", align: "right", format: drift, description: "Weight minus target, in percentage points." },
  { key: "tradeShares", header: "Trade", align: "right", format: tradeUnits, description: "Units to buy (+) or sell (-) to reach the target at the current price." },
  { key: "tradeValue", header: "Trade Value", align: "right", format: signedAmount, description: "The trade in the portfolio's currency." },
];

/** The pre-market or after-hours print and its move from the regular close, for the rows that have one. */
const extendedColumn = (session: ExtendedSession): HeadlessPaneColumn => extendedPriceColumn(
  session,
  (value, row) => `${unitMoney("priceCurrency")(value, row)} ${percent(row.extendedChangePercent)}`,
  {
    empty: () => formatNumber(undefined),
    withTimeInText: true,
    description: "Measured from the regular close in Last.",
  },
);

/** `columns` with an extended column after Chg for each session a row has a print for. */
function withExtendedColumns(columns: HeadlessPaneColumn[], sessions: readonly ExtendedSession[]): HeadlessPaneColumn[] {
  if (sessions.length === 0) return columns;
  const at = columns.findIndex((column) => column.key === "changePercent") + 1;
  return [...columns.slice(0, at), ...sessions.map(extendedColumn), ...columns.slice(at)];
}

const WATCHLIST_COLUMNS: HeadlessPaneColumn[] = [
  { key: "symbol", header: "Ticker" },
  { key: "name", header: "Name" },
  { key: "exchange", header: "Exchange" },
  { key: "price", header: "Last", align: "right" },
  { key: "priceCurrency", header: "Ccy" },
  { key: "changePercent", header: "Regular %", align: "right", format: percent },
  { key: "session", header: "Session" },
  { key: "feed", header: "Feed", optional: true },
  { key: "updatedAt", header: "Updated", textFormat: (value) => formatQuoteObservationClock(value) ?? "—" },
];

/** A watchlist's columns; with an extended print, when it was observed ends an export's row, the text saying it beside the print. */
function watchlistColumns(
  tickers: readonly TickerRecord[], formulas: ReadonlyMap<string, string>, sessions: readonly ExtendedSession[],
): { columns: HeadlessPaneColumn[]; textColumns?: HeadlessPaneColumn[] } {
  // A formula's value reads to the decimals its chart gives it (0.2942); an export keeps the number whole.
  const last: HeadlessPaneColumn[] = formulas.size === 0 ? WATCHLIST_COLUMNS : WATCHLIST_COLUMNS.map((column) => column.key !== "price" ? column
    : { ...column, textFormat: (value, row) => formulas.get(String(row.symbol)) ?? (typeof value === "number" ? String(value) : formatNumber(undefined)) });
  const columns = withListingLabels(withExtendedColumns(last, sessions), tickers);
  return sessions.length > 0 ? { columns: [...columns, ...sessions.map(extendedPrintTimeColumn)], textColumns: columns } : { columns };
}

/**
 * `columns` with the text report's Ticker column naming each listing as
 * `portfolio show` does (SAN:EPA, SAN:NYSE), not by the key it is stored under,
 * which leaves two listings of one symbol looking alike. `textFormat` is text
 * only: JSON and CSV keep the stored key in `symbol`, and the rows stay keyed
 * by it.
 */
function withListingLabels(columns: HeadlessPaneColumn[], tickers: readonly TickerRecord[]): HeadlessPaneColumn[] {
  const labels = new Map(tickers.map((ticker) => [ticker.metadata.ticker, listingLabel(ticker)]));
  return columns.map((column) => column.key !== "symbol" ? column : {
    ...column,
    textFormat: (value, row) => {
      // The cash line is not a listing, even when a ticker is called CASH; its row carries no exchange.
      if (typeof value !== "string" || !("exchange" in row)) return textOf(value) ?? formatNumber(undefined);
      return labels.get(value) ?? value;
    },
  });
}

/** When the price a row shows was observed: in a pre-market nothing has traded in, the close it stands at; once the session is over, its close. */
function headlineTime(quote: Quote | undefined): number | null {
  return quote ? quoteHeadlineTime(quote) : null;
}

/** When a row's extended print was observed, beside the close `headlineTime` dates; null without one. */
function extendedTime(extended: unknown, quote: Quote | undefined): number | null {
  return extended ? extendedPrintTime(quote) : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function exposure(marketValue: number | null): number {
  return marketValue == null ? -1 : Math.abs(marketValue);
}

const rowLimit = (value: unknown) => clampLimit(value, DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT);

function bySymbol(left: TickerRecord, right: TickerRecord): number {
  return left.metadata.ticker.localeCompare(right.metadata.ticker);
}

function resolveTarget(rawArgument: string, ctx: HeadlessPaneContext): CollectionMatch {
  const config = ctx.config;
  const raw = rawArgument.trim();
  if (!raw) {
    const portfolio = config.portfolios[0];
    if (portfolio) return { kind: "portfolio", id: portfolio.id, name: portfolio.name, portfolio };
    const watchlist = config.watchlists[0];
    if (watchlist) return { kind: "watchlist", id: watchlist.id, name: watchlist.name };
    throw new Error("No portfolios or watchlists are set up.");
  }
  const match = findCollection(config, raw, { prefix: true });
  if (match) return match;
  const collections = [...config.portfolios, ...config.watchlists];
  const started = collectionsStartingWith(collections, raw);
  if (started.length > 1) {
    throw new Error(`"${raw}" starts more than one portfolio or watchlist. Type more of ${describeCollections(started)}.`);
  }
  throw new Error(
    collections.length
      ? `Unknown portfolio or watchlist "${raw}". Portfolios and watchlists: ${describeCollections(collections)}.`
      : `Unknown portfolio or watchlist "${raw}". No portfolios or watchlists are set up.`,
  );
}

/**
 * What a report cannot price, said for each cause. A holding without a market
 * value is out of the totals and weights; one with a value but no cost is in
 * them, and only its P&L is unknown.
 */
function unavailableFigureErrors(
  { unavailableMarketValue, unavailablePnl, unavailableCost, unknownContractSize, unsettled }:
    Pick<PortfolioValuation, "unavailableMarketValue" | "unavailablePnl" | "unavailableCost" | "unknownContractSize" | "unsettled">,
): string[] {
  // A future without its contract size or settlement is said once, for that cause.
  const explained = (symbol: string) => unknownContractSize.has(symbol) || unsettled.has(symbol);
  const noValue = [...unavailableMarketValue].filter((symbol) => !explained(symbol));
  const pnlOnly = [...unavailablePnl].filter((symbol) => !unavailableMarketValue.has(symbol) && !explained(symbol));
  const noCost = [...unavailableCost].filter((symbol) => !unavailableMarketValue.has(symbol) && !explained(symbol));
  const noPnl = pnlOnly.filter((symbol) => !unavailableCost.has(symbol));
  const them = (symbols: readonly string[]) => (symbols.length === 1 ? "it" : "them");
  const unsized = [...unknownContractSize];
  const unpriced = [...unsettled];
  return [
    ...(unsized.length ? [`No contract size for ${unsized.join(", ")}, so ${unsized.length === 1 ? "its" : "their"} value, cost and P&L are unknown; totals and weights leave ${them(unsized)} out.`] : []),
    ...(unpriced.length ? [`No confirmed settlement for ${unpriced.join(", ")}, so ${unpriced.length === 1 ? "it is" : "they are"} not valued at the close; totals and weights leave ${them(unpriced)} out.`] : []),
    ...(noValue.length ? [`No market value for ${noValue.join(", ")}; totals and weights leave ${them(noValue)} out.`] : []),
    ...(noCost.length ? [`No cost for ${noCost.join(", ")}; totals and weights still count ${them(noCost)}.`] : []),
    ...(noPnl.length ? [`P&L unavailable for ${noPnl.join(", ")}; totals and weights still count ${them(noPnl)}.`] : []),
  ];
}

/** What a position line fills in; every other column of it prints blank. */
const POSITION_LINE_KEYS = new Set(["symbol", "shares", "marketValue", "weight", "targetWeight", "drift", "tradeShares", "tradeValue"]);
/** What the TOTAL line fills in, as `portfolio show` does. */
const TOTAL_LINE_KEYS = new Set(["symbol", "marketValue", "unrealizedPnl", "weight", "targetWeight"]);

/**
 * The text report of a ticker held in several lots, or of cash held in
 * several currencies. Each lot weighs by its own value, and a line under its
 * lots gives the whole position: its shares, value, weight, target, drift and
 * trade, which no single lot owns. Each currency's cash (`CASH HKD`) weighs by
 * its own value too, and the `CASH` line under them is the whole cash line,
 * with its target. The `total` line ends the report, as `portfolio show`'s
 * TOTAL does. Null when there is none of them, so the report is the rows as
 * they are. JSON and CSV keep one row per lot and per currency, and the
 * totals in their metadata.
 */
function withPositionLines(
  rows: readonly HeadlessPaneRow[],
  columns: HeadlessPaneColumn[],
  positions: ReadonlyMap<string, PortfolioAllocation["rows"][number]>,
  cash: PortfolioAllocation["cash"],
  total: HeadlessPaneRow | null,
): { rows: HeadlessPaneRow[]; columns: HeadlessPaneColumn[] } | null {
  const lotted = (row: HeadlessPaneRow): row is HeadlessPaneRow & { lots: number } => typeof row.lots === "number";
  const cashPart = (row: HeadlessPaneRow): row is HeadlessPaneRow & { balances: number } => typeof row.balances === "number";
  if (!rows.some(lotted) && !rows.some(cashPart) && !total) return null;
  const lastLot = new Map<string, number>();
  rows.forEach((row, index) => { if (lotted(row)) lastLot.set(String(row.symbol), index); });
  const lastCash = rows.findLastIndex(cashPart);
  // What a line under several rows is called: AAPL (2 lots), or CASH under its currencies.
  const lineLabel = (row: HeadlessPaneRow) => typeof row.positionLots === "number" ? `(${row.positionLots} lots)` : null;
  const isLine = (row: HeadlessPaneRow) => typeof row.positionLots === "number" || row.cashLine === true || row.totalLine === true;
  return {
    rows: [...rows, ...total ? [{ ...total, totalLine: true }] : []].flatMap((row, index): HeadlessPaneRow[] => {
      if (cashPart(row)) {
        const part = { ...row, cashLabel: cashLineLabel(String(row.priceCurrency ?? ""), "", true), weight: row.balanceWeight,
          targetWeight: null, drift: null, tradeShares: null, tradeValue: null };
        if (!cash || index !== lastCash) return [part];
        return [part, {
          cashLine: true, symbol: CASH_SYMBOL, marketValue: cash.value, weight: cash.weight, targetWeight: cash.targetWeight,
          drift: cash.drift, tradeShares: null, tradeValue: cash.tradeValue,
        }];
      }
      if (!lotted(row)) return [row];
      const symbol = String(row.symbol);
      const lot = { ...row, weight: row.lotWeight, targetWeight: null, drift: null, tradeShares: null, tradeValue: null };
      const whole = positions.get(symbol);
      if (!whole || lastLot.get(symbol) !== index) return [lot];
      return [lot, {
        positionLots: row.lots, symbol, exchange: row.exchange, assetCategory: row.assetCategory, shares: whole.units,
        marketValue: whole.marketValue, weight: whole.weight, targetWeight: whole.targetWeight, drift: whole.drift,
        tradeShares: whole.tradeUnits, tradeValue: whole.tradeValue,
      }];
    }),
    columns: columns.map((column) => {
      const text = (value: unknown, row: HeadlessPaneRow) => (column.textFormat ?? column.format)?.(value, row) ?? textOf(value) ?? formatNumber(undefined);
      if (column.key === "symbol") {
        return { ...column, textFormat: (value, row) => typeof row.cashLabel === "string" ? row.cashLabel
          : lineLabel(row) ? `${text(value, row)} ${lineLabel(row)}` : text(value, row) };
      }
      // The cash line counts no units: its quantity is blank, as everything else it does not fill in is.
      const blank = (row: HeadlessPaneRow) => isLine(row) && (row.totalLine === true ? !TOTAL_LINE_KEYS.has(column.key)
        : !POSITION_LINE_KEYS.has(column.key) || (row.cashLine === true && column.key === "shares"));
      return { ...column, textFormat: (value, row) => blank(row) ? "" : text(value, row) };
    }),
  };
}

async function loadPortfolioQuoteInputs(
  target: Extract<CollectionMatch, { kind: "portfolio" }>,
  ctx: HeadlessPaneContext,
  options: { datesChangeBasis?: boolean; settlement: boolean; loadPurchaseDateFx?: boolean },
) {
  const resolved = await ctx.resolvePortfolio?.(target.id);
  if (!resolved) throw new Error(`Holdings for ${target.id} are not available here.`);
  const tickers = resolved.tickers.map(portfolioDisplayTicker).sort(bySymbol);
  const currency = resolvePortfolioTotalsCurrency(target.portfolio, ctx.config.baseCurrency);
  const futuresHeld = tickers.filter((ticker) => isFuturesTicker(ticker)
    && ticker.metadata.positions.some((position) => position.portfolio === target.id && position.shares !== 0));
  const [quotes, futures, purchaseDateFx] = await Promise.all([
    loadCollectionQuotes(tickers, target, ctx.marketData, options.datesChangeBasis ? { datesChangeBasis: true } : undefined),
    loadPortfolioFuturesTerms(futuresHeld, {
      settlement: options.settlement,
      sources: { history: dailyFuturesHistory(ctx.marketData) },
    }),
    options.loadPurchaseDateFx
      ? loadPurchaseDateCostFx(tickers, { into: currency, history: ctx.apiClient, portfolioId: target.id })
      : Promise.resolve(undefined),
  ]);
  ctx.signal.throwIfAborted();
  return { resolved, tickers, currency, quotes, futures, purchaseDateFx };
}

async function portfolioHoldings(
  target: Extract<CollectionMatch, { kind: "portfolio" }>,
  limit: number,
  ctx: HeadlessPaneContext,
  basis: PortfolioValuationBasis,
): Promise<HeadlessRowsResult> {
  const { resolved, tickers, currency, quotes, futures, purchaseDateFx } = await loadPortfolioQuoteInputs(target, ctx, {
    datesChangeBasis: basis === "regular-close",
    settlement: basis === "regular-close",
    loadPurchaseDateFx: true,
  });
  const toBase = createBaseConverter(ctx.marketData, currency);
  const valuation = await valuePortfolioPositions({
    tickers,
    quotes,
    portfolioId: target.id,
    currency,
    baseCurrency: ctx.config.baseCurrency,
    toBase,
    basis,
    futures,
    purchaseDateFx,
    previousRate: toBase.previousRate,
  });
  const { allocation, cash } = await valuePortfolioAllocation({ valuation, portfolio: resolved.portfolio, account: resolved.account, toBase });
  ctx.signal.throwIfAborted();
  const fxMarks = toBase.conversions();
  const fxByCurrency = new Map(fxMarks.map((mark) => [mark.currency, baseConversionLabel(mark)]));

  const allocationBySymbol = new Map(allocation.rows.map((row) => [row.symbol, row]));
  const held = valuation.positions.filter((entry) => entry.position);
  const hasValuation = !held.length || held.some((entry) => finite(entry.row.marketValue) != null);
  // A partial book still has a priced subtotal. No priced lots is different from a genuine zero.
  const costs = held.map((entry) => finite(entry.row.costBasis)).filter((value) => value != null);
  const knownCost = held.length && !costs.length ? null : costs.reduce((total, value) => total + value, 0);
  const seen = new Set<string>();
  const extendedSessions = extendedSessionsOf(held.map(({ extended }) => extended?.session));
  const lotCounts = new Map<string, number>();
  // What a position is worth sorts its lots together; one lot without a market value leaves the whole position last.
  const positionExposure = new Map<string, number>();
  for (const { ticker, row } of held) {
    const symbol = ticker.metadata.ticker;
    const value = finite(row.marketValue);
    lotCounts.set(symbol, (lotCounts.get(symbol) ?? 0) + 1);
    positionExposure.set(symbol, positionExposure.get(symbol) === -1 || value == null ? -1 : (positionExposure.get(symbol) ?? 0) + Math.abs(value));
  }
  // Largest position first, its lots together, the largest lot first; a position without a market value sorts last.
  const ordered = [...held].sort((left, right) => (
    positionExposure.get(right.ticker.metadata.ticker)! - positionExposure.get(left.ticker.metadata.ticker)!
    || left.ticker.metadata.ticker.localeCompare(right.ticker.metadata.ticker)
    || exposure(finite(right.row.marketValue)) - exposure(finite(left.row.marketValue))
  ));
  const rows = ordered
    .map((entry) => {
      const { ticker, headline, extended, row, valuation: priced, futures: contract, position } = entry;
      const marketValue = finite(row.marketValue);
      // A ticker held in several lots carries its allocation, the whole position's, on its first row.
      const figures = seen.has(ticker.metadata.ticker) ? undefined : allocationBySymbol.get(ticker.metadata.ticker);
      seen.add(ticker.metadata.ticker);
      const lots = lotCounts.get(ticker.metadata.ticker) ?? 0;
      const costFxMark = costBasisFxLabel(entry);
      return {
        ...quoteFreshnessFields(quotes.get(ticker.metadata.ticker)),
        // When the price shown was observed, as `quote` dates it (quoteHeadlineTime).
        updatedAt: headlineTime(quotes.get(ticker.metadata.ticker)),
        symbol: ticker.metadata.ticker,
        // The name the listing's quote gives now, as `quote` names it, else the saved one.
        name: currentListingName(ticker, quotes.get(ticker.metadata.ticker)) ?? ticker.metadata.name ?? null,
        exchange: ticker.metadata.exchange || null,
        assetCategory: ticker.metadata.assetCategory ?? null,
        shares: finite(row.shares),
        avgCost: finite(row.avgCost),
        costBasis: finite(row.costBasis),
        positionCurrency: row.positionCurrency ?? null,
        // Last and Chg are the regular session; market value and P&L are at `valuationPrice`.
        price: finite(row.quotePrice),
        priceCurrency: row.quoteCurrency ?? null,
        ...regularChangeFields(quotes.get(ticker.metadata.ticker), headline?.changePercent),
        extendedChangeBasis: extended ? "from-regular-close" : null,
        ...extendedQuoteFields(extended),
        extendedUpdatedAt: extendedTime(extended, quotes.get(ticker.metadata.ticker)),
        marketValue,
        unrealizedPnl: finite(row.unrealizedPnl),
        weight: figures?.weight ?? null,
        targetWeight: figures?.targetWeight ?? null,
        drift: figures?.drift ?? null,
        tradeShares: figures?.tradeUnits ?? null,
        tradeValue: figures?.tradeValue ?? null,
        ...priced,
        // Only on a ticker held in several lots: `lots` says the allocation on its first row is the whole position's, `lotWeight` is this lot's own share.
        ...(lots > 1 ? { lots, lotWeight: lotWeight(marketValue, allocation.weightBase) } : {}),
        // Futures and listed options count contracts, each `contractMultiplier` units of the price.
        ...(contract && position ? { contractMultiplier: position.multiplier ?? null, contractSize: contract.size?.size ?? null }
          : entry.metrics?.isOption && position ? (() => {
            const multiplier = positionContractMultiplier(ticker, position);
            return { contractMultiplier: multiplier, contractSize: multiplier && multiplier > 1 ? optionContractSizeLabel(multiplier) : null };
          })() : {}),
        dateAcquired: position?.dateAcquired ?? null,
        ...costFxColumns(entry, currency, fxMarks),
        ...(costFxMark ? { costFxMark } : {}),
      };
    });
  const shown: HeadlessPaneRow[] = rows.slice(0, limit);
  // The cash line follows the positions, whatever the limit. Cash in several currencies is a row per currency, the whole
  // line's weight, target, drift and trade on the first as a ticker's lots carry their position's; `balanceWeight` is each
  // currency's own share.
  if (allocation.cash) {
    const name = cash?.source === "broker" ? "Cash (broker account)" : "Cash";
    const line = allocation.cash;
    const balances = cash && cash.balances.length > 1 ? cash.balances : null;
    if (balances) {
      balances.forEach((balance, index) => shown.push({
        symbol: CASH_SYMBOL,
        name,
        priceCurrency: balance.currency,
        cashAmount: balance.amount,
        marketValue: finite(balance.value),
        weight: index === 0 ? line.weight : null,
        targetWeight: index === 0 ? line.targetWeight : null,
        drift: index === 0 ? line.drift : null,
        tradeShares: null,
        tradeValue: index === 0 ? line.tradeValue : null,
        balances: balances.length,
        balanceWeight: balance.weight,
      }));
    } else {
      shown.push({
        symbol: CASH_SYMBOL,
        name,
        priceCurrency: cash?.currency ?? null,
        marketValue: finite(line.value),
        weight: line.weight,
        targetWeight: line.targetWeight,
        drift: line.drift,
        tradeShares: null,
        tradeValue: line.tradeValue,
      });
    }
  }
  const errors = unavailableFigureErrors(valuation);
  const broker = !!(target.portfolio.brokerId || target.portfolio.brokerInstanceId);
  const showTargets = allocation.targetSum != null;
  const targetNote = describeTargetSum(allocation.targetSum, allocation.weightBasis);
  const imported = importedFromText(target.portfolio);
  const dayMove = basis === "regular-close" ? portfolioDayMove(valuation) : null;
  const notices = [
    ...(imported ? [imported] : []),
    // At the close, Mkt Val is Last times the shares; the day's move from the close before gets its own line.
    ...(basis === "regular-close" ? [dayMoveLine(dayMove, currency, undefined, undefined, { cashExcluded: !!allocation.cash })] : []),
    ...(held.length > 0 ? [exposureLine(valuation.exposure, currency)] : []),
    ...[weightBasisLine(allocation, currency)].filter((line): line is string => !!line),
    ...(rows.length > limit
      ? [`${rows.length - limit} more position${rows.length - limit === 1 ? "" : "s"} not shown; totals include every position.`]
      : []),
    ...(targetNote ? [targetNote] : []),
    ...(target.portfolio.brokerInstanceId && !resolved.account ? [BROKER_ACCOUNT_MISSING_NOTE] : []),
    ...[unpricedCashNote(allocation.unpricedCash, currency)].filter((line): line is string => !!line),
    ...costAtTodaysRateNotes(valuation, (symbols) => [...symbols].join(", ")),
  ];

  const positionColumns = allocation.weightBasis === "gross"
    ? POSITION_COLUMNS.map((column) => column.key === "weight" ? { ...column, description: GROSS_WEIGHT_DESCRIPTION } : column)
    : POSITION_COLUMNS;
  for (const row of shown) {
    const quoteCurrency = typeof row.valuationCurrency === "string" ? row.valuationCurrency : row.priceCurrency;
    if (typeof quoteCurrency !== "string") continue;
    const from = heldCurrencyUnit(quoteCurrency).currency;
    if (from !== heldCurrencyUnit(currency).currency) row.fxMark = fxByCurrency.get(from) ?? "Rate unavailable";
  }
  const columns = withListingLabels(
    withExtendedColumns(withBookCurrency([...positionColumns, ...(showTargets ? TARGET_COLUMNS : []), VALUATION_TIME_COLUMN], currency), extendedSessions),
    tickers,
  );
  // The TOTAL line under the rows: everything the book holds, cash included, as `portfolio show` totals it.
  const totalLine = held.length > 0 || allocation.cash ? {
    symbol: allocation.unpriced.length || allocation.unpricedCash.length ? "SUBTOTAL" : "TOTAL",
    marketValue: allocation.total, unrealizedPnl: valuation.unavailablePnl.size > 0 ? null : valuation.totalPnl,
    weight: totalWeight(allocation), targetWeight: showTargets ? allocation.targetSum : null,
  } : null;
  const lotted = withPositionLines(shown, columns, allocationBySymbol, allocation.cash, totalLine);
  const printTimeColumns = extendedSessions.map(extendedPrintTimeColumn);

  const labels = new Map(tickers.map((ticker) => [ticker.metadata.ticker, listingLabel(ticker)]));
  const named = (symbols: Iterable<string>) => [...symbols].map((symbol) => labels.get(symbol) ?? symbol).join(", ");
  const costFxNotes = costBasisFxNotes(valuation, named);
  const hasMarketFx = shown.some((row) => row.fxMark);
  const hasCostFx = shown.some((row) => row.costFxMark);
  const exportFxColumns: HeadlessPaneColumn[] = [
    ...(hasMarketFx ? [{ key: "fxMark", header: "Market-value FX" }] : []),
    ...(hasCostFx ? [{ key: "costFxMark", header: "Cost-basis FX" }] : []),
  ];
  const footerNotes = [
    ...(fxMarks.length ? [`Market-value FX: ${[...fxByCurrency.values()].join("; ")}`] : []),
    ...costFxNotes,
  ];

  return {
    // Dated by the prices the value uses, and the oldest of them in exports, with the basis in the closing line.
    freshness: {
      source: bookSource(broker ? "Your broker account" : "Local portfolio", quotes.values(), brokerNameOf(ctx)),
      observedKey: "valuationAsOf",
      citeOldest: true,
      note: `priced at ${valuationBasisText(basis, holdsFutures(valuation), marketsStillTrading(valuation))}`,
    },
    // When each extended print was observed ends an export's row; the text report says it beside the print.
    columns: [...columns, ...exportFxColumns, ...printTimeColumns],
    notes: footerNotes.length ? footerNotes : undefined,
    ...(!lotted && (exportFxColumns.length > 0 || printTimeColumns.length > 0) ? { textColumns: columns } : {}),
    rows: shown,
    // Each exported row is dated by the price its value uses, as the closing lines date the newest and oldest.
    rowAsOfKey: "valuationAsOf",
    ...(lotted ? { textColumns: lotted.columns, textRows: lotted.rows } : {}),
    complete: errors.length === 0 && allocation.unpricedCash.length === 0,
    ...(errors.length ? { errors } : {}),
    metadata: {
      collection: { kind: "portfolio", id: target.id, name: target.name, broker },
      ...(target.portfolio.importedFrom ? { importedFrom: target.portfolio.importedFrom } : {}),
      currency,
      ...(fxMarks.length ? { fxMarks: fxMarks.map((mark) => ({ ...mark, ...directFxFields(mark.rate) })) } : {}),
      valuationBasis: basis,
      positions: rows.length,
      ...(valuation.unavailableMarketValue.size ? { unpricedSymbols: [...valuation.unavailableMarketValue] } : {}),
      ...(valuation.unavailableCost.size ? { unavailableCostSymbols: [...valuation.unavailableCost] } : {}),
      totals: {
        marketValue: hasValuation ? valuation.exposure.net : null,
        grossMarketValue: hasValuation ? valuation.exposure.gross : null,
        // The priced holdings on each side: longs, and shorts as a negative value.
        longMarketValue: hasValuation ? valuation.exposure.long : null,
        shortMarketValue: hasValuation ? valuation.exposure.short : null,
        costBasis: valuation.unavailableCost.size ? null : knownCost,
        ...(valuation.unavailableCost.size ? { knownCostBasis: knownCost } : {}),
        unrealizedPnl: valuation.unavailablePnl.size ? null : valuation.totalPnl,
        cash: allocation.cash ? finite(allocation.cash.value) : null,
        total: allocation.total,
        // At the regular close, the holdings' move from the close before.
        ...(basis === "regular-close" ? { dayChange: dayMove?.change ?? null, dayChangePercent: dayMove?.changePercent ?? null, dayChangeBasis: dayMove?.basis ?? null,
          dayChangeFx: dayMove?.fx ?? null } : {}),
      },
      // Only on a book that holds a short: its weights are shares of `weightBase`, its gross exposure, not of the total.
      ...(allocation.weightBasis === "gross" ? { weightBasis: allocation.weightBasis, weightBase: allocation.weightBase } : {}),
      ...(cash ? { cash } : {}),
      ...(showTargets ? { targetSum: allocation.targetSum } : {}),
      unpricedCount: allocation.unpriced.length,
      // Only while a currency's cash has no rate into the portfolio's: left out of the total and weights as an unpriced holding is.
      ...(allocation.unpricedCash.length > 0 ? { unpricedCashCurrencies: allocation.unpricedCash } : {}),
      ...(notices.length > 0 ? { notices } : {}),
    },
  };
}

/** `fn PF --from`: a position's P&L between two closes and its share of the book, then the FX line and the total. */
const PERIOD_COLUMNS: HeadlessPaneColumn[] = [
  { key: "symbol", header: "Ticker" },
  { key: "shares", header: "Qty", align: "right", format: quantity },
  { key: "startPrice", header: "Start", align: "right", format: unitMoney("priceCurrency"), description: "The close before the window, in the quote's currency." },
  { key: "endPrice", header: "End", align: "right", format: unitMoney("priceCurrency"), description: "The last close in the window, in the quote's currency." },
  { key: "changePercent", header: "Period %", align: "right", format: percent },
  { key: "pnl", header: "P&L", align: "right", format: amount, description: "The price move times the units held now, in the portfolio's currency at the end's rate." },
  { key: "contribution", header: "Contribution", align: "right", format: percent, description: "P&L over the book's value at the start, gross when it holds a short, in percent." },
];

/** `fn PF --from` on a book in more than one currency: each currency's price P&L, FX and total, and the book's. */
const PERIOD_CURRENCY_COLUMNS: HeadlessPaneColumn[] = [
  { key: "currency", header: "Currency" },
  { key: "local", header: "Local", align: "right", format: amount, description: "Its holdings' price P&L, in the portfolio's currency at the end's rate." },
  { key: "fx", header: "FX", align: "right", format: amount, description: "The currency's move on its holdings' start value." },
  { key: "total", header: "Total", align: "right", format: amount },
  { key: "contribution", header: "Contribution", align: "right", format: percent, description: "The total over the book's value at the start, in percent." },
  { key: "leftOut", header: "Left out", description: "Its holdings with no P&L over the window, which the figures leave out." },
];

/**
 * PF over a period (`--from`, `--to`): P&L and contribution by position
 * between two closes, as `portfolio show --from` reads them, on the
 * holdings held now, largest at the start first; the FX line and the total
 * cover every position, whatever the limit.
 */
async function portfolioPeriodHoldings(
  target: Extract<CollectionMatch, { kind: "portfolio" }>,
  limit: number,
  ctx: HeadlessPaneContext,
  window: PriceWindow,
): Promise<HeadlessRowsResult> {
  const { resolved, tickers, currency, quotes, futures } = await loadPortfolioQuoteInputs(target, ctx, { settlement: true });
  const result = await loadPeriodPnl({ tickers, portfolioId: target.id, currency, window, provider: ctx.marketData, fxHistory: ctx.apiClient, quotes, futures });
  ctx.signal.throwIfAborted();
  const bySymbolTicker = new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker]));
  // Largest at the start first, as PF lists its positions; a holding without a start close after them.
  const ordered = [...result.rows].sort((a, b) => Math.abs(b.startValue ?? -1) - Math.abs(a.startValue ?? -1) || a.symbol.localeCompare(b.symbol));
  const rows: HeadlessPaneRow[] = ordered.slice(0, limit).map((row) => {
    const ticker = bySymbolTicker.get(row.symbol);
    const shares = ticker?.metadata.positions.filter((position) => position.portfolio === target.id).reduce((sum, position) => sum + position.shares, 0) ?? null;
    return {
      symbol: row.symbol,
      exchange: ticker?.metadata.exchange || null,
      assetCategory: ticker?.metadata.assetCategory ?? null,
      shares,
      ...(ticker && isFuturesTicker(ticker) ? { contractSize: futures.get(row.symbol)?.size?.size ?? null }
        : ticker && isOptionTicker(ticker) ? (() => {
          const lot = ticker.metadata.positions.find((position) => position.portfolio === target.id && position.shares !== 0);
          const multiplier = lot ? positionContractMultiplier(ticker, lot) : null;
          return multiplier && multiplier > 1 ? { contractMultiplier: multiplier, contractSize: optionContractSizeLabel(multiplier) } : {};
        })() : {}),
      priceCurrency: row.currency,
      startDay: row.start?.day ?? null,
      startPrice: row.start?.price ?? null,
      endDay: row.end?.day ?? null,
      endPrice: row.end?.price ?? null,
      changePercent: row.changePercent,
      pnl: row.pnl,
      fx: row.fx,
      contribution: row.contribution,
      ...periodFxMarks(result, row),
    };
  });
  // An FX line per currency, then the total; the book by currency under them, as portfolio show --from prints it.
  const parts = periodCurrencyParts(result);
  for (const part of parts) if (!part.own) rows.push({ symbol: periodFxLabel(part.currency), pnl: part.fx, contribution: part.fxContribution });
  rows.push({ symbol: "TOTAL", pnl: result.total, contribution: result.totalContribution });
  // A holding by the listing it is (ES3:SGX), not the key it is saved under (ES3:XSES).
  const listing = (symbol: string) => { const ticker = bySymbolTicker.get(symbol); return ticker ? listingLabel(ticker) : displayTickerKey(symbol); };
  const byCurrency = parts.length > 1 ? [
    ...parts.map((part) => ({ currency: part.currency, local: part.local, fx: part.own ? null : part.fx, total: part.total, contribution: part.contribution,
      ...(part.unpriced.length ? { leftOut: part.unpriced.map(listing).join(", ") } : {}) })),
    { currency: "TOTAL", local: result.total - result.fx, fx: result.fx, total: result.total, contribution: result.totalContribution,
      ...(result.unpriced.length ? { leftOut: result.unpriced.map(listing).join(", ") } : {}) },
  ] : [];
  // The Left out column only when a holding is: each currency's figures name the ones they leave out.
  const byCurrencyColumns = PERIOD_CURRENCY_COLUMNS.filter((column) => column.key !== "leftOut" || result.unpriced.length > 0)
    .map((column) => column.align === "right" && column.key !== "contribution" ? { ...column, header: `${column.header} (${currency})` } : column);
  const futuresHeldNow = result.rows.some((row) => { const ticker = bySymbolTicker.get(row.symbol); return !!ticker && isFuturesTicker(ticker); });
  const bought = periodBoughtText(result, listing);
  const notices = [
    `${periodBasisText(result, { futuresHeld: futuresHeldNow })}, in ${currency}.`,
    ...(result.contributionBase == null ? [] : [`Contribution is P&L over the book's ${result.contributionBasis === "gross" ? "gross exposure" : "value"} at the start, longs plus shorts at their absolute value when it holds a short; cash excluded.`]),
    ...(bought ? [bought] : []),
    ...(ordered.length > limit ? [`${ordered.length - limit} more position${ordered.length - limit === 1 ? "" : "s"} not shown; the FX line and the total include every position.`] : []),
  ];
  const unpricedText = periodUnpricedText(result, listing);
  const errors = unpricedText ? [unpricedText] : [];
  return {
    freshness: {
      source: resolved.portfolio.brokerId || resolved.portfolio.brokerInstanceId ? "Your broker account and Gloom Cloud" : "Local portfolio and Gloom Cloud",
      observedKey: "endDay",
      status: "not-a-feed",
      basis: `daily closes, ${window.from} to ${window.to}`,
    },
    columns: withListingLabels(withBookCurrency(rows.some((row) => row.startFx || row.endFx) ? [...PERIOD_COLUMNS,
      { key: "startFx", header: "Start FX" }, { key: "endFx", header: "End FX" }] : PERIOD_COLUMNS, currency), tickers),
    rows,
    ...(byCurrency.length ? {
      textSections: [{ title: "By currency", columns: byCurrencyColumns, rows: byCurrency }],
      exportTables: [{ title: "By currency", columns: byCurrencyColumns, rows: byCurrency, unit: currency }],
    } : {}),
    complete: errors.length === 0,
    ...(errors.length ? { errors, incompleteDetail: `the total leaves out ${result.unpriced.map(listing).join(", ")}` } : {}),
    metadata: {
      collection: { kind: "portfolio", id: target.id, name: target.name },
      currency,
      from: window.from,
      to: window.to,
      fx: result.fx,
      total: result.total,
      totalContribution: result.totalContribution,
      contributionBase: result.contributionBase,
      contributionBasis: result.contributionBasis,
      notices,
      boughtInWindowSymbols: result.boughtInWindow,
      // The whole reading, as the PF pane draws it over the same period (a capture's).
      periodPnl: result,
    },
  };
}

/** A formula's row among a watchlist's tickers, dated by the listing its value is. */
function formulaHoldingRow({ formula, value }: ValuedFormula) {
  return {
    ...quoteFreshnessFields(value.dated),
    updatedAt: value.asOf,
    symbol: formula.expression,
    name: formulaName(formula),
    exchange: null,
    price: value.value,
    priceCurrency: formulaCurrency(value),
    session: quoteSessionStateLabel(value.dated ?? undefined),
    feed: quoteExportFeed(value.dated ?? undefined),
    changePercent: value.changePercent,
    changeBasis: value.changePercent == null ? null : "regular-session",
  };
}

async function watchlistHoldings(
  target: Extract<CollectionMatch, { kind: "watchlist" }>,
  limit: number,
  ctx: HeadlessPaneContext,
): Promise<HeadlessRowsResult> {
  const members = await ctx.resolveWatchlist?.(target.id);
  if (!members) throw new Error(`Watchlist ${target.id} is not available here.`);
  const tickers = members.map(portfolioDisplayTicker).sort(bySymbol);
  const legs = listFormulaLegs(ctx.config.watchlists.find((entry) => entry.id === target.id), tickers, tickers);
  // A ratio or a spread sits among the tickers by its text, as the pane lists them.
  const listed: Array<{ label: string; ticker: TickerRecord } | { label: string; formula: string }> = tickers.map((ticker) => ({ label: ticker.metadata.ticker, ticker }));
  const formulas = Object.entries(legs.formulas);
  if (formulas.length > 0) {
    listed.push(...formulas.map(([key, { expression }]) => ({ label: expression, formula: key })));
    listed.sort((left, right) => left.label.localeCompare(right.label));
  }
  const visible = listed.slice(0, limit);
  const visibleKeys = new Set(visible.flatMap((entry) => "formula" in entry ? [entry.formula] : []));
  const quotes = await loadCollectionQuotes([...visible.flatMap((entry) => "ticker" in entry ? [entry.ticker] : []), ...visibleKeys.size > 0 ? legs.extra : []],
    target, ctx.marketData, { datesChangeBasis: visibleKeys.size > 0 });
  ctx.signal.throwIfAborted();
  const valued = new Map((await valueFormulas({ ...legs, formulas: Object.fromEntries(formulas.filter(([key]) => visibleKeys.has(key))) }, quotes, ctx.marketData))
    .map((entry) => [entry.key, entry] as const));
  ctx.signal.throwIfAborted();
  const shown = visible.map((entry) => {
    if ("formula" in entry) return formulaHoldingRow(valued.get(entry.formula)!);
    const { ticker } = entry;
    const quote = quotes.get(ticker.metadata.ticker);
    // As the watchlist pane shows it: the regular session, then any extended print from its close.
    const { headline, extended } = collectionQuoteHeadline(quote);
    return {
      ...quoteFreshnessFields(quote),
      updatedAt: headlineTime(quote),
      symbol: ticker.metadata.ticker,
      name: currentListingName(ticker, quote) ?? ticker.metadata.name ?? null,
      exchange: ticker.metadata.exchange || null,
      price: finite(headline?.price ?? quote?.price),
      priceCurrency: quote?.currency ?? null,
      session: quoteSessionStateLabel(quote),
      feed: quoteExportFeed(quote),
      ...regularChangeFields(quote, headline ? headline.changePercent : quote?.changePercent),
      extendedChangeBasis: extended ? "from-regular-close" : null,
      ...extendedQuoteFields(extended),
      extendedUpdatedAt: extendedTime(extended, quote),
    };
  });
  const hidden = listed.length - shown.length;
  const notices = [
    ...[...valued.values()].flatMap(({ formula, value }) => value.note ? [`${formula.expression}: ${value.note}`] : []),
    ...hidden > 0 ? [`${hidden} more ${formulas.length > 0 ? "row" : "ticker"}${hidden === 1 ? "" : "s"} not shown.`] : [],
  ];
  return {
    freshness: { source: bookSource("Local watchlist", quotes.values(), brokerNameOf(ctx)), datesEachVenue: true },
    ...watchlistColumns(tickers, new Map([...valued.values()].map(({ formula, value }) => [formula.expression, formulaDigits(value)])), extendedSessionsOf(shown.map((row) => "extendedSession" in row ? row.extendedSession : null))),
    rows: shown,
    // Each exported row is dated by its own quote: Hong Kong's close is no observation of New York's.
    rowAsOfKey: "updatedAt",
    metadata: {
      collection: { kind: "watchlist", id: target.id, name: target.name },
      tickers: tickers.length,
      ...(formulas.length > 0 ? { formulas: formulas.length } : {}),
      ...(notices.length > 0 ? { notices } : {}),
    },
  };
}

/**
 * PF as a report: the positions of a portfolio, broker or manual, valued as
 * `portfolio show` values them, or the tickers of a watchlist with their
 * quotes. Rows are bounded; totals always cover every position.
 */
export const collectionHoldingsHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  description:
    "Positions held in a portfolio, broker or manual: symbol, exchange, shares, average cost, last price, market value, unrealized P&L, weight of the total with cash (of the gross exposure for a book that holds a short) and when each row's price is from, largest first, then the cash line (a row per currency when it is held in several, the line's weight, target, drift and trade on the first) and totals. Values are at the latest print, extended hours included, or at the regular close with close. With target weights set, each row adds its target, drift and the trade to reach it. For a watchlist, its tickers with quotes. Takes a portfolio or watchlist ID; the first portfolio when omitted.",
  discovery: {
    dataRequirements: ["Local portfolios, watchlists and synced broker positions; current quotes"],
    limitations: ["Unrealized P&L on current positions; excludes realized trades, distributions and cash flows."],
  },
  argument: {
    kind: "free-text",
    optional: true,
    placeholder: "portfolio-or-watchlist",
    description: "Portfolio or watchlist ID or name. Leave it out for the first portfolio.",
  },
  options: [
    limitOption({ defaultValue: DEFAULT_ROW_LIMIT, maximum: MAX_ROW_LIMIT, description: "Largest positions, or first tickers, to list. Totals cover all of them." }),
    { key: "close", type: "boolean", defaultValue: false, settingKey: "valueAtClose", description: "Value the portfolio at the regular close, not the latest print: Value is Last times the shares." },
    {
      key: "from", type: "string", defaultValue: "", placeholder: "date", settingKey: "pnlFrom", example: "--from 2026-10-26 --to 2026-10-30",
      description: "P&L and contribution by position from the close before this date, as portfolio show --from reads them, instead of P&L since cost.",
    },
    { key: "to", type: "string", defaultValue: "", placeholder: "date", settingKey: "pnlTo", description: "The period's last day, with from; the latest close when left out." },
  ],
  columns: POSITION_COLUMNS,
  describe: (args) => (args.rawArgument ? `Holdings | ${args.rawArgument}` : "Holdings"),
  async load(args, ctx) {
    const target = resolveTarget(args.rawArgument, ctx);
    const limit = rowLimit(args.options.limit);
    const from = typeof args.options.from === "string" && args.options.from.trim() ? args.options.from.trim() : undefined;
    const to = typeof args.options.to === "string" && args.options.to.trim() ? args.options.to.trim() : undefined;
    const window = readPriceWindow(from, to);
    if (window) {
      if (target.kind !== "portfolio") throw new Error("--from reads a portfolio's P&L between two closes; a watchlist holds no positions.");
      if (args.options.close === true) throw new Error("--from values each position at its closes already; leave out --close.");
      return portfolioPeriodHoldings(target, limit, ctx, window);
    }
    const result = await (target.kind === "portfolio"
      ? portfolioHoldings(target, limit, ctx, args.options.close === true ? "regular-close" : "latest-print")
      : watchlistHoldings(target, limit, ctx));
    if (args.rawArgument.trim() || result.rows.length > 0) return result;
    // Left out, PF reads the first collection; an empty one says which it was and how to name another.
    return { ...result, empty: emptyDefaultText(target, ctx) };
  },
};

/** `The first portfolio, Main, holds nothing. Name one: gloom fn PF <portfolio or watchlist>, such as Plan (plan).` */
function emptyDefaultText(target: CollectionMatch, ctx: HeadlessPaneContext): string {
  const others = [...ctx.config.portfolios, ...ctx.config.watchlists].filter((collection) => collection.id !== target.id);
  return `The first ${target.kind}, ${target.name}, holds nothing. Name one: gloom fn PF <portfolio or watchlist>${others.length ? `, such as ${describeCollections(others)}` : ""}.`;
}
