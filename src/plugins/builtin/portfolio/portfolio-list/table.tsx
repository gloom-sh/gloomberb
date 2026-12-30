import { useUiCapabilities } from "../../../../ui";
import type { AppLanguage } from "../../../../i18n";
import { displayBookCell } from "../../../../components/price-selector-display";
import { scopedText } from "../../../../i18n/scoped-display";
import { useCallback, useMemo, useRef, type ReactNode } from "react";
import {
  TickerListTableView,
  type DataTableKeyEvent,
  type TickerListVisibleRange,
} from "../../../../components";
import { followLiveSparklinePrice } from "../../../../components/price-sparkline/model";
import { PRICE_SPARKLINE_COLUMN_ID } from "../../../../components/price-sparkline/view";
import type { QuoteFlashDirection } from "../../../../components/quote-flash";
import type { TickerRowMove, TickerTableCell, TickerTableGroup, TickerTableSummaryRow } from "../../../../components/ticker/list-table-view";
import type { ContextMenuItem } from "../../../../types/context-menu";
import { createRowValueCache } from "../../../../components/ui/row-value-cache";
import type { DataTableColumnReorder } from "../../../../components/ui";
import { tc } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import type { ColumnConfig } from "../../../../types/config";
import type { PricePoint, TickerFinancials } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { useThemeColors } from "../../../../theme/theme-context";
import type { ThemeColors } from "../../../../theme/colors";
import { objectVersion } from "../../../../utils/object-version";
import { columnContextVersion, PERPETUAL_COLUMN_IDS } from "./cell-version";
import { getColumnValue, type ColumnContext } from "./metrics";
import { RANGE_FROM_BARS_NOTE, getRowAsOfIso, periodPnlFigure, tickerDisplayName } from "../../../../portfolio/column-values";
import { listedSymbol } from "../../../../portfolio/listed-symbol";
import { formulaCell } from "../../../../portfolio/formula-rows/cells";
import { formulaKeyOfRow, formulaRowOf, listedRowLabel } from "../../../../portfolio/formula-rows/row";
import { displayWidth } from "../../../../utils/format";
import { QUOTE_BOOK_CELL_MAX_WIDTH } from "../../../../market-data/quotes/time";
import { dropColumnsToFit, fitColumnsToWidth, getTableWidth, keepUnfittedTableColumns, markHiddenTableColumns } from "../../../../components/ui/table-layout";
import { sinceLastSeenTint, type SinceLastSeenRecap } from "./since-last-seen";
import { isOptionTicker, portfolioPnlLabel } from "../../../../portfolio/position-metrics";
import { PORTFOLIO_ROW_MENU_KEYS } from "./row-actions";
import { clipListingName, inlineListingName, shortestListingWidth, type PortfolioNameColumn } from "./name-column";
import { isFuturesTicker } from "../../../../portfolio/futures-positions";

export type { QuoteFlashDirection };

/** Columns whose amounts read in the book's currency, whatever the listing's: market cap, cost, value, trade value, day and P&L. */
const BOOK_CURRENCY_COLUMN_IDS: ReadonlySet<string> = new Set(["market_cap", "cost_basis", "mkt_value", "trade_value", "day_pnl", "pnl"]);

/** Translate the final heading before appending the currency shared by the book. */
function portfolioHeader(column: ColumnConfig, currency: string, language: AppLanguage): ColumnConfig {
  const heading = column.clockLabel ?? column.label;
  const translated = language === "zh-CN" && ["book_time", "spread_pct", "bid_ask_size"].includes(column.id)
    ? scopedText("book:", heading, language) : tc("table-header", heading);
  const suffix = BOOK_CURRENCY_COLUMN_IDS.has(column.id) ? ` (${currency})` : "";
  if (!suffix && translated === heading) return column;

  const label = column.label + suffix;
  const displayLabel = translated + suffix;
  return {
    ...column,
    label,
    ...(translated !== heading ? { displayLabel } : {}),
    width: Math.max(column.width, displayWidth(label), displayWidth(displayLabel)),
  };
}

/** The market-state dot and the space after it, before each symbol in the Ticker column. */
const TICKER_DOT_WIDTH = 2;
/**
 * The widest the Ticker column grows for its symbols: a perpetual as its venue writes it (`xyz:BRENTOIL`) and an
 * option as its terms (`NVDA C $1250 Dec'26`) fit, so only a list holding options is given the width.
 */
const MAX_TICKER_COLUMN_WIDTH = 22;
// The automatic name and a full listing share one cell on a narrow board.
const MAX_INLINE_LISTING_WIDTH = 32;
/** The same cell where the other columns leave room (`● Taiwan Semiconductor Manufacturing 2330:TWSE`). */
const MAX_ROOMY_LISTING_WIDTH = 48;
/** A dot, a four-character name and a full listing (`● 水晶光电 002273:SZSE`): a watchlist's day change stays beside it. */
const SHORT_INLINE_LISTING_WIDTH = 22;
/** Two-line rows need room for a fund's name (`沪深300ETF华泰柏瑞`) and a price (`1,501.52`), whatever the list holds. */
const STACKED_NAME_WIDTH = 18;
const STACKED_PRICE_WIDTH = 8;
/** The widest a US price gets in extended hours (`AH 10,000.00`), in a book that also holds letter tickers. */
const MARKED_PRICE_WIDTH = 12;
/** A value or P&L as a book writes it (`+12,345.67`), whatever its one-line heading takes. */
const STACKED_FIGURE_WIDTH = 10;
/** WEIGHT's header on a book that holds a short: its weights are shares of gross exposure. As wide as WEIGHT. */
const GROSS_WEIGHT_LABEL = "GROSS WT";
/** P&L%'s header over a period: each position's P&L as a share of the book at the start. */
const CONTRIBUTION_LABEL = "CONTRIB";

/** What an extended-hours print's session mark adds to LAST: `AH `, `PM ` or `ON `. */
const SESSION_MARK_WIDTH = 3;

/** The widest a futures quantity grows the QTY column: `-12,000 × 5,000 bushels` fits. */
const MAX_QUANTITY_COLUMN_WIDTH = 24;

/** Columns that describe the company. */
const COMPANY_COLUMN_IDS: ReadonlySet<string> = new Set([
  "market_cap", "pe", "forward_pe", "dividend_yield", "target", "target_pct", "rating", "ex_div", "next_earn", "sector", "industry",
]);
/**
 * What a narrow book gives up, in order, so its value and P&L stay on screen: the valuation columns,
 * then cost and the sparkline. Keep totals visible even when only ticker, market value and P&L fit.
 */
const SECONDARY_COLUMNS = ["forward_pe", "pe", "dividend_yield", "market_cap", "cost_basis", PRICE_SPARKLINE_COLUMN_ID];
const NARROW_BOOK_COLUMN_DROP_ORDER = ["avg_cost", "shares", "pnl_pct", "weight", "currency", "day_pnl", "change_pct", "as_of", "price"] as const;
const NARROW_BOOK_DROP_ORDER = [...SECONDARY_COLUMNS, ...NARROW_BOOK_COLUMN_DROP_ORDER];
// A period's contribution belongs next to P&L, ahead of today's price and change.
const NARROW_PERIOD_DROP_ORDER = [...SECONDARY_COLUMNS, "day_pnl", "change_pct", "avg_cost", "shares", "currency", "as_of", "price"];
// Beside target weights a book keeps WEIGHT, as it keeps the targets: the drift is the one less the other.
const TARGETS_BOOK_COLUMN_DROP_ORDER: readonly string[] = NARROW_BOOK_COLUMN_DROP_ORDER.filter((id) => id !== "weight");
const TARGETS_BOOK_DROP_ORDER: readonly string[] = NARROW_BOOK_DROP_ORDER.filter((id) => id !== "weight");
const showsTargets = (columns: readonly ColumnConfig[]) => columns.some((column) => column.id === "target_weight");

/**
 * What a watchlist with names beside its codes gives up on the desktop and the web, where columns leave rather than
 * scroll: its price and currency stay, and its day change leaves last.
 */
const INLINE_WATCHLIST_DROP_ORDER: readonly string[] = [
  PRICE_SPARKLINE_COLUMN_ID, "forward_pe", "pe", "dividend_yield", "market_cap", "as_of", "latency", "change_pct",
];

/** What the names of a few rows may cost a list of tickers: the time of its prices, never a figure. */
const PRICE_TIME_COLUMN_IDS: ReadonlySet<string> = new Set(["as_of", "latency"]);

/** Columns of a held position: a list that shows one is a book, whose value outranks its valuation. */
const POSITION_COLUMN_IDS: ReadonlySet<string> = new Set(["shares", "avg_cost", "cost_basis", "mkt_value", "weight", "day_pnl", "pnl", "pnl_pct"]);

const isEmptyCell = (text: string) => /^[\s—–-]*$/.test(text);

/** Listings no company figures exist for: their quote is all a company column waits on. */
const NO_COMPANY_DATA_TYPES: ReadonlySet<string> = new Set(["FUTURE", "FUTURES", "FUT", "CURRENCY", "CRYPTO", "CRYPTOCURRENCY", "INDEX", "OPTION", "BOND", "PERP"]);

/**
 * Whether a row's company columns say all they will: its quote is in, and so are its fundamentals, or
 * its snapshot answered without them (`answered`).
 */
function companyDataSettled(financials: TickerFinancials | undefined, answered: boolean): boolean {
  const quote = financials?.quote;
  if (!quote) return false;
  if (financials.fundamentals || answered) return true;
  const type = quote.instrumentType?.trim().toUpperCase();
  return !!type && NO_COMPANY_DATA_TYPES.has(type);
}

/** The columns a book can show: a company column no row has a figure for is hidden once every row has settled. */
export function eligiblePortfolioColumns(
  columns: readonly ColumnConfig[],
  rows: readonly { cell: (column: ColumnConfig) => string; settled: boolean }[],
  hidden: ReadonlySet<string> = new Set(),
): ColumnConfig[] {
  const settled = rows.length > 0 && rows.every((row) => row.settled);
  const figured = (column: ColumnConfig) => rows.some((row) => row.settled && !isEmptyCell(row.cell(column)));
  return columns.filter((column) => !COMPANY_COLUMN_IDS.has(column.id)
    || (settled ? figured(column) : !hidden.has(column.id) || figured(column)));
}

const tickerCellLabel = (ticker: TickerRecord, homeMarket: ColumnContext["homeMarket"]) =>
  formulaKeyOfRow(ticker.metadata.ticker) == null ? listedSymbol(ticker, tickerDisplayName(ticker), homeMarket) : listedRowLabel(ticker);

/** Size listing symbols and give the column carrying the front contract note any spare room. */
export function portfolioListingColumns(
  columns: readonly PortfolioNameColumn[],
  tickers: readonly TickerRecord[],
  homeMarket: ColumnContext["homeMarket"],
  futuresTerms: ColumnContext["futuresTerms"],
  summaryLabels = "",
) {
  const noteColumnId = columns.some((column) => column.id === "name" && !column.displayOnly) ? "name" : "ticker";
  const hasFrontReference = tickers.some((ticker) => futuresTerms?.get(ticker.metadata.ticker)?.front);
  const tickerWidth = Math.min(MAX_TICKER_COLUMN_WIDTH, tickers.reduce(
    (widest, ticker) => Math.max(widest, TICKER_DOT_WIDTH + displayWidth(tickerCellLabel(ticker, homeMarket))),
    summaryLabels ? Math.max(...summaryLabels.split("\n").map((label) => TICKER_DOT_WIDTH + displayWidth(label))) : 0,
  ));
  const listingColumns = columns.map((column) => {
    const sized = column.id === "ticker" && tickerWidth > column.width ? { ...column, width: tickerWidth } : column;
    return hasFrontReference && column.id === noteColumnId ? { ...sized, flexGrow: 1 } : sized;
  });
  return { noteColumnId, listingColumns };
}

/**
 * LAST at its plain width and the other columns that grow with a quote at their widest (BOOK UTC with its session and
 * feed marks, 52W% read from bars), for a choice between one and two lines that no quote can flip.
 */
export const quoteFreeColumn = (column: PortfolioNameColumn): PortfolioNameColumn =>
  column.id === "book_time" ? { ...column, width: Math.max(column.width, QUOTE_BOOK_CELL_MAX_WIDTH) }
  : column.id === "range_52w" ? { ...column, width: column.width + displayWidth(RANGE_FROM_BARS_NOTE) + 1 } : column;

/** What a narrow book shows whichever way it draws its names: the listing, its price and currency, the value and P&L. */
const keptInNarrowBook = (column: PortfolioNameColumn) => !column.showOnlyWhenItFits
  && (column.id === "price" || column.id === "currency" || !NARROW_BOOK_DROP_ORDER.includes(column.id));

/** A two-line book's columns: shorter headings, and a price no wider than it has to be. */
const compactBookColumns = (columns: readonly PortfolioNameColumn[], priceWidth: number) => columns.map((column) => {
  if (column.id === "price" && priceWidth) return { ...column, width: Math.min(column.width, priceWidth) };
  if (column.id !== "mkt_value" && column.id !== "pnl") return column;
  const displayLabel = (column.displayLabel ?? column.label).replace(/^MKT VAL/, "VAL").replace(/ \(([A-Z]{3})\)$/, " $1");
  return { ...column, displayLabel, width: Math.min(column.width, Math.max(STACKED_FIGURE_WIDTH, displayWidth(displayLabel))) };
});

/** The columns under the headings the reader sees, which a translation can make wider. */
const drawnColumns = (columns: readonly PortfolioNameColumn[]) => columns.map((column) => ({ ...column, label: column.displayLabel ?? column.label }));

/** The room for names above their codes, once the rest of a two-line book has its own. */
const stackedNameRoom = (columns: readonly PortfolioNameColumn[], width: number, listingWidth: number, priceWidth: number) =>
  listingWidth + width - getTableWidth(drawnColumns(compactBookColumns(columns.filter(keptInNarrowBook), priceWidth)));

/**
 * Whether a narrow book draws each name above its code: only where one line would show at most half of the names
 * whole, and only for a book where at least three quarters of the `holdings` have a name to draw, so a view of
 * tickers does not take double rows. `listings` holds the width of each name beside its code, and `columns` widths no
 * quote can change, so a tick cannot change the row height.
 */
export function stacksListingNames(columns: readonly PortfolioNameColumn[], width: number, listings: readonly number[], holdings: number): boolean {
  const listing = columns.find((column) => column.id === "ticker");
  if (!listing || listings.length === 0 || listings.length * 4 < holdings * 3) return false;
  const oneLine = listing.width + width - 1 - getTableWidth(columns.filter(keptInNarrowBook));
  if (oneLine >= Math.min(MAX_INLINE_LISTING_WIDTH, Math.max(...listings))) return false;
  const whole = oneLine < listing.width ? 0 : listings.filter((needed) => needed <= oneLine).length;
  if (whole * 2 > listings.length) return false;
  // Room for a code that is never cut beside the widest price and a scrollbar, as well as for a name.
  const widestPrice = Math.max(columns.find((column) => column.id === "price")?.width ?? 0, listings.length < holdings ? MARKED_PRICE_WIDTH : 0);
  const needed = Math.max(STACKED_NAME_WIDTH, listing.width + 1 + Math.max(0, widestPrice - STACKED_PRICE_WIDTH));
  return stackedNameRoom(columns, width, listing.width, STACKED_PRICE_WIDTH) >= needed;
}

/** The heading over a name and its code, where the language has a word for both; TICKER stays TICKER elsewhere. */
function listingHeading(column: PortfolioNameColumn): string | undefined {
  const heading = tc("table-header", "SECURITY");
  return heading === "SECURITY" ? column.displayLabel : heading;
}

/**
 * The cells a listing takes beside its code in a list of few names: `needed` for a name worth the time of the prices, and
 * `least` for one cut as far as it still says whose it is, which only takes room no column uses.
 */
interface ListingNeeds { needed: number; least: number }

/**
 * A list of tickers with the names of its few number-coded rows beside their codes: the columns it shows without them
 * (`shown`), less the time of its prices where a name needs that room. Null where there is no room for a name.
 */
function fitFewNames(
  listed: readonly PortfolioNameColumn[], shown: readonly PortfolioNameColumn[], name: PortfolioNameColumn, width: number,
  inlineWidth: number, { needed, least }: ListingNeeds, sortColumnId: string | null, tableFits: boolean,
): PortfolioNameColumn[] | null {
  const listing = shown.find((column) => column.id === "ticker");
  if (!listing) return null;
  // A scrollbar that takes room leaves the table a cell or two narrower than the pane.
  const roomBeside = (columns: readonly PortfolioNameColumn[]) => listing.width + Math.max(0, Math.floor(width) - 1 - getTableWidth(columns));
  // The table always draws its first column and the one it is sorted by.
  const leaves = (column: PortfolioNameColumn) => PRICE_TIME_COLUMN_IDS.has(column.id) && column.id !== sortColumnId && column.id !== listed[0]?.id;
  const untimed = shown.filter((column) => !leaves(column));
  // Beside codes and times alone nothing leaves: the table keeps one column of those too.
  const figures = shown.some((column) => column !== listing && !PRICE_TIME_COLUMN_IDS.has(column.id));
  const kept = figures && roomBeside(shown) < needed && roomBeside(untimed) >= needed ? untimed : shown;
  const room = roomBeside(kept);
  if (room < least) return null;
  const named = listed.map((column) => column.id !== "ticker" ? column : {
    ...column, width: Math.max(column.width, Math.min(room, inlineWidth, MAX_ROOMY_LISTING_WIDTH)), displayLabel: listingHeading(column), foldedColumn: name,
  });
  // A table that leaves columns out itself still copies a row whole: it only learns which one goes first.
  if (tableFits) return kept === shown ? named : named.map((column) => leaves(column) ? { ...column, leavesFirst: true } : column);
  return keepUnfittedTableColumns(named.filter((column) => kept.some(({ id }) => id === column.id)), named);
}

/**
 * The columns a list draws in `width` cells, each name beside or above its code where that leaves room. `scrolls` is a
 * list that keeps every column and scrolls sideways (a watchlist in the terminal) where the desktop and the web leave
 * some out.
 */
export function fitPortfolioColumns(
  eligible: PortfolioNameColumn[], width: number | undefined, period = false, inlineWidth = 0, sortColumnId: string | null = null,
  { stacked, few, scrolls = false }: { stacked?: { nameWidth: number; priceWidth: number }; few?: ListingNeeds; scrolls?: boolean } = {},
): PortfolioNameColumn[] {
  if (width == null) return eligible;
  const book = eligible.some((column) => POSITION_COLUMN_IDS.has(column.id));
  const targets = showsTargets(eligible);
  const order: readonly string[] = period ? NARROW_PERIOD_DROP_ORDER : targets ? TARGETS_BOOK_DROP_ORDER : NARROW_BOOK_DROP_ORDER;
  let dropOrder = order;
  // The automatic column is display-only. A compact list still exports the
  // original fields and keeps its quote currency beside the price.
  const name = eligible.find((column) => column.id === "name" && column.showOnlyWhenItFits);
  const listed = name ? eligible.filter((column) => column !== name) : eligible;
  const beside = name?.automatic !== "column";
  const roomy = getTableWidth(eligible) <= width - 1;
  if (beside) eligible = listed;
  if (name?.automatic === "few") {
    const plain = drawnColumns(book ? dropColumnsToFit(listed, width - 1, order) : listed);
    // The table rounds its own width to a whole cell, which can be one more than the pane's.
    const shown = scrolls ? plain : fitColumnsToWidth(plain, width + 1, {
      dropOrder: book ? targets ? TARGETS_BOOK_COLUMN_DROP_ORDER : NARROW_BOOK_COLUMN_DROP_ORDER : undefined, identifier: plain.slice(0, 1).map((column) => column.id), sorted: sortColumnId,
    });
    const named = few && fitFewNames(listed, shown, name, width, inlineWidth, few, sortColumnId, !book && !scrolls);
    if (named) return named;
  } else if (name && inlineWidth > 0 && (beside || !roomy)) {
    const leaves = book ? order : INLINE_WATCHLIST_DROP_ORDER;
    const roomBeside = (...kept: (string | null)[]) => width - 1 - getTableWidth(
      listed.filter((column) => kept.includes(column.id) || !leaves.includes(column.id)));
    // Price and its listing currency are a pair. Spend only the room left beside
    // them and the book's value and P&L, or the watchlist's day change and sort, on a long name.
    let room = book ? roomBeside("price", "currency") : roomBeside("price", "currency", "change_pct", sortColumnId);
    const listingWidth = listed.find((column) => column.id === "ticker")?.width ?? 0;
    const roomBesideAll = (shown: readonly PortfolioNameColumn[]) => Math.floor(width) - 1 - getTableWidth(shown);
    if (!book && listingWidth + room < Math.min(inlineWidth, SHORT_INLINE_LISTING_WIDTH)) {
      room = roomBeside("price", "currency", sortColumnId);
    }
    if (book && stacked) {
      // On narrow books spend the second line on the code. Keep the original
      // headings for exports, sizing only the headers the reader sees. A name
      // wider than its column is cut, so one long name cannot decide for the list.
      const nameRoom = stackedNameRoom(listed, width, listingWidth, stacked.priceWidth);
      const compact = compactBookColumns(listed, stacked.priceWidth).map((column) => column.id !== "ticker" ? column : {
        ...column, width: Math.max(listingWidth, Math.min(stacked.nameWidth, nameRoom)), displayLabel: listingHeading(column), foldedColumn: name, stacked: true,
        // Names that leave no room for a scrollbar give it some of theirs, before a column leaves.
        ...(stacked.nameWidth > nameRoom - 2 ? { flexGrow: 1, fitFloor: listingWidth } : {}),
      });
      return keepUnfittedTableColumns(markHiddenTableColumns(compact, compact.filter(keptInNarrowBook)), compact);
    }
    // Without room for the pair, the list narrows as one without names does.
    if (room >= 0) {
      dropOrder = order.filter((id) => id !== "currency" && id !== "price");
      eligible = listed.map((column) => column.id === "ticker" ? {
        ...column,
        width: Math.max(column.width, Math.min(column.width + room, inlineWidth, MAX_INLINE_LISTING_WIDTH)),
        displayLabel: listingHeading(column),
        foldedColumn: name,
      } : column);
      if (beside) {
        // Room no other column takes goes to the names a list always draws beside its codes.
        const left = roomBesideAll(book ? dropColumnsToFit(eligible, width - 1, dropOrder) : eligible);
        if (left > 0) eligible = eligible.map((column) => column.foldedColumn
          ? { ...column, width: Math.max(column.width, Math.min(column.width + left, inlineWidth, MAX_ROOMY_LISTING_WIDTH)) } : column);
      }
    }
  }
  if (!book) return eligible;
  const fitted = dropColumnsToFit(eligible, width - 1, dropOrder);
  if (fitted.length === eligible.length) return eligible;
  const shownIds = new Set(fitted.map((column) => column.id));
  const disclosure = eligible.filter((column) => shownIds.has(column.id) || !COMPANY_COLUMN_IDS.has(column.id));
  return keepUnfittedTableColumns(markHiddenTableColumns(disclosure, eligible.filter((column) => shownIds.has(column.id))), eligible);
}

/** A cell recomputes only when its row's records or a context input it reads change. */
function buildCellVersion(
  column: ColumnConfig,
  ticker: TickerRecord,
  financials: TickerFinancials | undefined,
  context: ColumnContext,
  palette: ThemeColors,
): string {
  return `${column.id}|${objectVersion(ticker)}|${objectVersion(financials)}|${objectVersion(palette)}|${columnContextVersion(column.id, context)}`;
}

interface LiveSparklineEntry {
  source: TickerFinancials;
  history: PricePoint[];
  financials: TickerFinancials;
}

/**
 * The rows' financials with each sparkline closed by its live price. A row's
 * entry is rebuilt only when its financials change, and keeps its series when
 * the move is too small to draw.
 */
function useLiveSparklineFinancials(
  financialsMap: Map<string, TickerFinancials>,
  tickers: TickerRecord[],
  enabled: boolean,
): Map<string, TickerFinancials> {
  const entriesRef = useRef(new Map<string, LiveSparklineEntry>());
  return useMemo(() => {
    if (!enabled) {
      entriesRef.current.clear();
      return financialsMap;
    }
    const entries = entriesRef.current;
    const result = new Map(financialsMap);
    const next = new Map<string, LiveSparklineEntry>();
    for (const ticker of tickers) {
      const symbol = ticker.metadata.ticker;
      const source = financialsMap.get(symbol);
      // A formula's history already ends at its legs' live prices.
      if (!source || formulaRowOf(source)) continue;
      const cached = entries.get(symbol);
      let entry = cached?.source === source ? cached : undefined;
      if (!entry) {
        const history = followLiveSparklinePrice(source.priceHistory, source.quote, {
          assetCategory: source.quote?.instrumentType ?? ticker.metadata.assetCategory,
          previous: cached?.source.priceHistory === source.priceHistory ? cached.history : undefined,
        });
        entry = {
          source,
          history,
          financials: history === source.priceHistory ? source : { ...source, priceHistory: history },
        };
      }
      next.set(symbol, entry);
      result.set(symbol, entry.financials);
    }
    entriesRef.current = next;
    return result;
  }, [enabled, financialsMap, tickers]);
}

export function PortfolioTickerTable({
  columns,
  focused,
  sortColumnId,
  sortDirection,
  onHeaderClick,
  sortedTickers,
  cursorSymbol,
  setCursorSymbol,
  onCursorChange,
  financialsMap,
  columnContext,
  futuresFrontNotes,
  flashSymbols,
  sinceLastSeen,
  onRootKeyDown,
  onTableMouseDown,
  onVisibleRangeChange,
  visibleRangeBuffer,
  resetScrollKey,
  onRowActivate,
  addTickerShortcut,
  emptyActions,
  emptyExample,
  onOpenPerpetual,
  rootHeight,
  width,
  answeredSnapshots,
  exportName,
  allocationRows,
  columnReorder,
  rowMove,
  onClearSort,
  groups,
  onToggleGroup,
  rowMenuItems,
  rowSummary,
}: {
  columns: PortfolioNameColumn[];
  focused?: boolean;
  sortColumnId: string | null;
  sortDirection: "asc" | "desc";
  onHeaderClick: (columnId: string) => void;
  sortedTickers: TickerRecord[];
  cursorSymbol: string | null;
  setCursorSymbol: (symbol: string) => void;
  onCursorChange?: (ticker: TickerRecord, index: number) => void;
  financialsMap: Map<string, TickerFinancials>;
  columnContext: ColumnContext;
  futuresFrontNotes?: ReadonlyMap<string, string>;
  flashSymbols: Map<string, QuoteFlashDirection>;
  /** For a few seconds after coming back to the pane, LAST is tinted by each row's move since the user left. */
  sinceLastSeen?: SinceLastSeenRecap | null;
  onRootKeyDown?: (event: DataTableKeyEvent) => boolean | void;
  /** Any press in the table: a row, a cell, the header or the empty body. */
  onTableMouseDown?: () => void;
  onVisibleRangeChange?: (range: TickerListVisibleRange) => void;
  visibleRangeBuffer?: number;
  resetScrollKey?: unknown;
  onRowActivate?: (ticker: TickerRecord) => void;
  /** The key of the add row, which the empty table names. The pane shows the row itself, once. */
  addTickerShortcut?: string;
  /** Buttons under the empty table's title (`TickerListTableViewProps.emptyActions`). */
  emptyActions?: ReactNode;
  emptyExample?: ReactNode;
  /** Opens PERP on a row's stock perpetual: its PERP% and FUND 8H cells link to it. */
  onOpenPerpetual?: (marketId: string) => void;
  rootHeight?: number;
  /** The pane's width in cells: a narrow book gives up its valuation columns first. */
  width?: number;
  /** Rows whose financial snapshot answered: until then a company column's dash may still fill in. */
  answeredSnapshots?: ReadonlySet<string>;
  /** The list's name, which names its exported file. */
  exportName?: string;
  /** The book's CASH and TOTAL rows under its holdings (`allocationSummaryRows`). */
  allocationRows?: readonly TickerTableSummaryRow[];
  /** Header drags rewrite the pane's Columns setting (`DataTableProps.columnReorder`). */
  columnReorder?: DataTableColumnReorder;
  /** A personal watchlist's rows move to an order of the reader's own. */
  rowMove?: TickerRowMove;
  /** Offers Clear Sort in the pane menu while a column is sorted. */
  onClearSort?: () => void;
  /** A watchlist's groups, each holding its share of `sortedTickers` in their order. */
  groups?: readonly TickerTableGroup[];
  onToggleGroup?: (id: string) => void;
  /** The pane's own items in a row's menu. */
  rowMenuItems?: (ticker: TickerRecord) => ContextMenuItem[];
  /** One-line identity shown above the table when an automatic Name column did not fit. */
  rowSummary?: string | null;
}) {
  const cellCacheRef = useRef(createRowValueCache<string, ReturnType<typeof getColumnValue> & TickerTableCell>(5000));
  const openPerpetualRef = useRef(onOpenPerpetual);
  openPerpetualRef.current = onOpenPerpetual;
  const sparklineVisible = columns.some((column) => column.id === PRICE_SPARKLINE_COLUMN_ID);
  const tableFinancialsMap = useLiveSparklineFinancials(financialsMap, sortedTickers, sparklineVisible);
  const summaryLabels = columnContext.periodPnl?.lines?.map((line) => line.label).join("\n") ?? "";
  const { noteColumnId, listingColumns } = useMemo(() => portfolioListingColumns(
    columns, sortedTickers, columnContext.homeMarket, columnContext.futuresTerms, summaryLabels,
  ), [columns, sortedTickers, columnContext.homeMarket, columnContext.futuresTerms, summaryLabels]);
  const language = useAppLanguage();
  const themeColors = useThemeColors();
  const resolveCell = useCallback(
    (column: ColumnConfig, ticker: TickerRecord, financials: TickerFinancials | undefined) => {
      const key = `${ticker.metadata.ticker}:${column.id}`;
      const version = buildCellVersion(column, ticker, financials, columnContext, themeColors);
      const cached = cellCacheRef.current.get(key, version, () => {
        const formula = formulaRowOf(financials);
        if (formula) return formulaCell(column, ticker, formula, columnContext);
        const cell = getColumnValue(column, ticker, financials, columnContext);
        const marketId = PERPETUAL_COLUMN_IDS.has(column.id) ? columnContext.perpetuals?.get(ticker.metadata.ticker)?.marketId : undefined;
        return marketId ? { ...cell, onPress: () => openPerpetualRef.current?.(marketId) } : cell;
      });
      if (column.id === "book_time" && language === "zh-CN") {
        return { ...cached, text: displayBookCell(cached.text, language), reportText: cached.text, value: cached.value ?? cached.text };
      }
      const note = column.id === noteColumnId ? futuresFrontNotes?.get(ticker.metadata.ticker) : undefined;
      const cell = note ? { ...cached, note } : cached;
      // LAST keeps its price: a move since the user last looked only tints the cell.
      if (column.id !== "price" || !sinceLastSeen) return cell;
      const move = sinceLastSeen.moves.get(ticker.metadata.ticker);
      return move == null ? cell : { ...cell, backgroundColor: sinceLastSeenTint(move, sinceLastSeen.fading) };
    },
    [columnContext, futuresFrontNotes, language, noteColumnId, sinceLastSeen, themeColors],
  );
  const pnlColumn = columns.find((column) => column.id === "pnl" || column.id === "pnl_pct");
  const period = !!columnContext.periodPnl;
  // Reads the same cached P&L cells the rows show; only changed rows recompute. A period's P&L is one basis: the closes.
  const pnlLabel = pnlColumn && !period ? portfolioPnlLabel(sortedTickers.map((ticker) =>
    resolveCell(pnlColumn.id === "pnl" ? pnlColumn : { ...pnlColumn, id: "pnl" }, ticker, tableFinancialsMap.get(ticker.metadata.ticker)).pnlBasis ?? "unavailable")) : "P&L";
  // Face amounts, futures contracts, and option contracts are not shares.
  const heldContracts = useMemo(() => sortedTickers.filter((ticker) => (isFuturesTicker(ticker) || isOptionTicker(ticker)) && ticker.metadata.positions.some((position) =>
    (!columnContext.activeTab || position.portfolio === columnContext.activeTab) && position.shares !== 0)),
  [columnContext.activeTab, sortedTickers]);
  const hasNonShareQuantity = useMemo(() => heldContracts.length > 0 || sortedTickers.some(ticker => ticker.metadata.positions.some(position =>
    (!columnContext.activeTab || position.portfolio === columnContext.activeTab) && position.shares !== 0 && (position.priceBasis === "percent-of-par" || ticker.metadata.assetCategory?.toUpperCase() === "BOND"))),
  [columnContext.activeTab, heldContracts, sortedTickers]);
  // Contract quantities say what a contract is (-1,000 × 100 oz, -100 × 100 sh), so the column grows to the longest.
  const sharesColumn = columns.find((column) => column.id === "shares");
  const sharesWidth = sharesColumn ? Math.min(MAX_QUANTITY_COLUMN_WIDTH, heldContracts.reduce(
    (widest, ticker) => Math.max(widest, displayWidth(resolveCell(sharesColumn, ticker, tableFinancialsMap.get(ticker.metadata.ticker)).text)),
    sharesColumn.width,
  )) : 0;
  // A book at the latest print marks an extended-hours print in LAST (AH 158.78), so the column grows to fit the mark.
  const priceColumn = columns.find((column) => column.id === "price");
  const priceWidth = useMemo(() => priceColumn && columnContext.valuationBasis === "latest-print"
    ? Math.min(priceColumn.width + SESSION_MARK_WIDTH, sortedTickers.reduce(
      (widest, ticker) => Math.max(widest, displayWidth(resolveCell(priceColumn, ticker, tableFinancialsMap.get(ticker.metadata.ticker)).text)),
      priceColumn.width,
    ))
    : 0, [columnContext.valuationBasis, priceColumn, resolveCell, sortedTickers, tableFinancialsMap]);
  // BOOK UTC grows to show a book's session and feed marks whole (◷AH 24 Nov 23:40), as LAST grows for its session mark.
  const bookColumn = columns.find((column) => column.id === "book_time");
  const bookWidth = useMemo(() => bookColumn ? Math.min(QUOTE_BOOK_CELL_MAX_WIDTH, sortedTickers.reduce(
    (widest, ticker) => Math.max(widest, displayWidth(resolveCell(bookColumn, ticker, tableFinancialsMap.get(ticker.metadata.ticker)).text)),
    bookColumn.width,
  )) : 0, [bookColumn, resolveCell, sortedTickers, tableFinancialsMap]);
  // 52W% grows to show a range read from daily bars as one ("+45.30% bars"), as LAST grows for its session mark.
  const rangeColumn = columns.find((column) => column.id === "range_52w");
  const rangeWidth = useMemo(() => rangeColumn && sortedTickers.some((ticker) =>
    tableFinancialsMap.get(ticker.metadata.ticker)?.quote?.yearRangeBasis === "daily-bars")
    ? rangeColumn.width + displayWidth(RANGE_FROM_BARS_NOTE) + 1
    : 0, [rangeColumn, sortedTickers, tableFinancialsMap]);
  // A book that holds a short weighs its positions against gross exposure, and the header says so.
  const grossWeights = columnContext.portfolioWeightBasis === "gross";
  // Market caps, values and P&L read in the book's currency, which their headers name (MKT VAL (CAD)), as the CLI's do.
  const capCurrency = columnContext.baseCurrency;
  const automaticNames = columns.find((column) => column.id === "name" && column.showOnlyWhenItFits)?.automatic;
  const sizedColumns = useMemo(() => listingColumns.map((column) => column.id === "shares" && hasNonShareQuantity
    ? { ...column, label: "QTY", ...(sharesWidth > column.width ? { width: sharesWidth } : {}) }
    : column.id === "weight" && grossWeights ? { ...column, label: GROSS_WEIGHT_LABEL }
    : column.id === "price" && priceWidth > column.width ? { ...column, width: priceWidth }
    : column.id === "book_time" && bookWidth > column.width ? { ...column, width: bookWidth }
    : column.id === "range_52w" && rangeWidth > column.width ? { ...column, width: rangeWidth }
    : column.id === "pnl_pct" && period ? { ...column, label: CONTRIBUTION_LABEL }
    : pnlLabel !== "P&L" && (column.id === "pnl" || column.id === "pnl_pct") ? {
    ...column,
    label: column.id === "pnl_pct" ? pnlLabel.replace("P&L", "%") : pnlLabel,
  } : column).map((column) => portfolioHeader(column, capCurrency, language)),
  [bookWidth, capCurrency, grossWeights, hasNonShareQuantity, language, listingColumns, period, pnlLabel, priceWidth, rangeWidth, sharesWidth]);
  // Read again as the rows' data moves, from the cells the rows show; the columns change only when what is hidden does.
  // The company columns hidden last time, per list, stay hidden while a row added since settles.
  const hiddenCompanyRef = useRef<{ list: string | undefined; ids: ReadonlySet<string> }>({ list: undefined, ids: new Set() });
  if (hiddenCompanyRef.current.list !== columnContext.activeTab) hiddenCompanyRef.current = { list: columnContext.activeTab, ids: new Set() };
  const ineligibleColumnIds = useMemo(() => {
    const eligible = new Set(eligiblePortfolioColumns(sizedColumns, sortedTickers.map((ticker) => {
      const financials = tableFinancialsMap.get(ticker.metadata.ticker);
      return {
        cell: (column: ColumnConfig) => resolveCell(column, ticker, financials).text,
        // A formula has no company to wait for.
        settled: !!formulaRowOf(financials) || companyDataSettled(financials, !!answeredSnapshots?.has(ticker.metadata.ticker)),
      };
    }), hiddenCompanyRef.current.ids).map((column) => column.id));
    return sizedColumns.filter((column) => !eligible.has(column.id)).map((column) => column.id).join(",");
  }, [answeredSnapshots, resolveCell, sizedColumns, sortedTickers, tableFinancialsMap]);
  hiddenCompanyRef.current.ids = new Set(ineligibleColumnIds ? ineligibleColumnIds.split(",") : []);
  const desktop = useUiCapabilities().nativePaneChrome;
  const { listings, inlineWidth, neededWidth, leastWidth, stackedWidth, compactPriceWidth } = useMemo(() => {
    const listings: number[] = [];
    if (!automaticNames || !columns.some((column) => column.id === "ticker")) return { listings, inlineWidth: 0, neededWidth: 0, leastWidth: 0, stackedWidth: 0, compactPriceWidth: 0 };
    // Measure listings with a name only. A long fund name can use a few extra
    // cells, but cannot consume the rest of the table.
    let nameWidth = 0;
    let measuredPrice = 0;
    let neededWidth = Infinity;
    let leastWidth = Infinity;
    for (const ticker of sortedTickers) {
      const financials = tableFinancialsMap.get(ticker.metadata.ticker);
      if (desktop && priceColumn) {
        measuredPrice = Math.max(measuredPrice, displayWidth(resolveCell(priceColumn, ticker, financials).text));
      }
      const name = columnContext.collectionName?.(ticker, financials?.quote);
      if (!name) continue;
      const label = tickerCellLabel(ticker, columnContext.homeMarket);
      nameWidth = Math.max(nameWidth, displayWidth(name));
      listings.push(TICKER_DOT_WIDTH + displayWidth(name) + 1 + displayWidth(label));
      if (automaticNames !== "few") continue;
      neededWidth = Math.min(neededWidth, shortestListingWidth(name, label, SHORT_INLINE_LISTING_WIDTH));
      leastWidth = Math.min(leastWidth, shortestListingWidth(name, label, 0));
    }
    return { listings, inlineWidth: Math.max(0, ...listings), neededWidth, leastWidth, stackedWidth: nameWidth, compactPriceWidth: measuredPrice };
  }, [automaticNames, columns, columnContext.collectionName, columnContext.homeMarket, desktop, priceColumn, resolveCell, sortedTickers, tableFinancialsMap]);
  // Per list, the width only grows: a price that crosses 10,000 and back must not move the columns each time.
  const stackedPriceRef = useRef<{ list: string | undefined; width: number }>({ list: undefined, width: 0 });
  if (stackedPriceRef.current.list !== columnContext.activeTab) stackedPriceRef.current = { list: columnContext.activeTab, width: 0 };
  const stackedPriceWidth = stackedPriceRef.current.width = Math.max(stackedPriceRef.current.width, compactPriceWidth);
  const stacks = useMemo(() => desktop && !period && width != null
    && ["mkt_value", "pnl"].every((id) => sizedColumns.some((column) => column.id === id))
    && stacksListingNames(sizedColumns.map((column, index) => ["price", "book_time", "range_52w"].includes(column.id)
      ? portfolioHeader(quoteFreeColumn(listingColumns[index]!), capCurrency, language) : column), width, listings, sortedTickers.length),
  [capCurrency, desktop, language, listingColumns, listings, period, sizedColumns, sortedTickers.length, width]);
  const displayColumns = useMemo(() => {
    const hidden = new Set(ineligibleColumnIds.split(","));
    const eligible = ineligibleColumnIds ? sizedColumns.filter((column) => !hidden.has(column.id)) : sizedColumns;
    const stacked = stacks ? { nameWidth: stackedWidth, priceWidth: stackedPriceWidth } : undefined;
    return fitPortfolioColumns(eligible, width, period, inlineWidth, sortColumnId, { stacked, few: { needed: neededWidth, least: leastWidth }, scrolls: !desktop });
  }, [desktop, ineligibleColumnIds, inlineWidth, leastWidth, neededWidth, period, sizedColumns, sortColumnId, stackedPriceWidth, stackedWidth, stacks, width]);
  const inlineNames = displayColumns.some((column) => column.foldedColumn);
  // A list that draws its names beside the codes needs no line above for the selected one where it had room for a Name column.
  const roomy = automaticNames === "beside" && width != null && getTableWidth(sizedColumns) <= width - 1;
  // Decorate outside the raw cell cache: both the available width and the
  // language-specific directory can change without a quote update.
  const resolveListingCell = useCallback((column: PortfolioNameColumn, ticker: TickerRecord, financials: TickerFinancials | undefined) => {
    const cell = resolveCell(column, ticker, financials);
    if (column.id !== "ticker" || cell.note || formulaKeyOfRow(ticker.metadata.ticker) != null) return cell;
    const verified = columnContext.collectionName?.(ticker, financials?.quote);
    if (!verified) return cell;
    const code = tickerCellLabel(ticker, columnContext.homeMarket);
    const name = column.stacked ? clipListingName(verified, column.width) : inlineListingName(verified, code, column.width);
    if (!name) return cell;
    const mark = cell.text.split(" ", 1)[0]!;
    const labelWidth = column.stacked ? Math.max(displayWidth(name), displayWidth(code) + TICKER_DOT_WIDTH)
      : displayWidth(`${mark} ${name} ${code}`);
    return { ...cell, listingLabel: { mark, name, code, width: labelWidth, stacked: column.stacked } };
  }, [columnContext.collectionName, columnContext.homeMarket, resolveCell]);
  // A watchlist's day change is what it is for; only a book gives it up before its P&L.
  const book = displayColumns.some((column) => POSITION_COLUMN_IDS.has(column.id));
  const dropOrder = book ? showsTargets(displayColumns) ? TARGETS_BOOK_COLUMN_DROP_ORDER : NARROW_BOOK_COLUMN_DROP_ORDER : inlineNames && automaticNames !== "few" ? INLINE_WATCHLIST_DROP_ORDER
    : displayColumns.filter((column) => column.leavesFirst).map((column) => column.id);
  // The Export CSV dates each row as its AS OF does: a book at the latest print by the print its LAST is.
  const exportAsOf = useCallback(
    (ticker: TickerRecord) => formulaKeyOfRow(ticker.metadata.ticker) == null ? getRowAsOfIso(ticker, tableFinancialsMap.get(ticker.metadata.ticker), columnContext) : null,
    [columnContext, tableFinancialsMap],
  );
  // Over a period, each currency's part under the rows, so P&L adds up to the header's total as portfolio show --from prints it.
  const periodLines = columnContext.periodPnl?.lines ?? null;
  const summaryRows = useMemo<TickerTableSummaryRow[] | undefined>(() => {
    // A row's label goes in TICKER, or the first column when the pane shows none.
    const labelColumn = displayColumns.some((column) => column.id === "ticker") ? "ticker" : displayColumns[0]?.id ?? "ticker";
    const labelled = (row: TickerTableSummaryRow): TickerTableSummaryRow => labelColumn === "ticker" || !row.cells.ticker ? row
      : { ...row, cells: { ...row.cells, [labelColumn]: row.cells.ticker } };
    const rows = [
      ...(periodLines ?? []).map((line) => ({
        id: line.id,
        cells: {
          ticker: { text: line.label },
          pnl: periodPnlFigure(line.pnl, "pnl"),
          pnl_pct: periodPnlFigure(line.contribution, "contribution"),
        },
      })),
      ...(allocationRows ?? []),
    ].map(labelled);
    return rows.length > 0 ? rows : undefined;
  }, [allocationRows, displayColumns, periodLines, themeColors]);
  const tableTop = useCallback((shownColumns: readonly ColumnConfig[]) => (
    automaticNames && rowSummary && !roomy && !shownColumns.some((column) => column.id === "name")
      ? rowSummary
      : null
  ), [automaticNames, roomy, rowSummary]);
  return (
    <TickerListTableView
      focused={focused}
      columns={displayColumns}
      tickers={sortedTickers}
      cursorSymbol={cursorSymbol}
      setCursorSymbol={setCursorSymbol}
      onCursorChange={onCursorChange}
      resolveCell={inlineNames ? resolveListingCell : resolveCell}
      financialsMap={tableFinancialsMap}
      flashSymbols={flashSymbols}
      sortColumnId={sortColumnId}
      sortDirection={sortDirection}
      onHeaderClick={onHeaderClick}
      onRootKeyDown={onRootKeyDown}
      onTableMouseDown={onTableMouseDown}
      onVisibleRangeChange={onVisibleRangeChange}
      visibleRangeBuffer={visibleRangeBuffer}
      resetScrollKey={resetScrollKey}
      onRowActivate={onRowActivate}
      rowMenuAccelerators={PORTFOLIO_ROW_MENU_KEYS}
      addTickerShortcut={addTickerShortcut}
      emptyActions={emptyActions}
      emptyExample={emptyExample}
      summaryRows={summaryRows}
      rootHeight={rootHeight}
      exportName={exportName}
      exportAsOf={exportAsOf}
      columnReorder={columnReorder}
      rowMove={rowMove}
      onClearSort={onClearSort}
      columnDropOrder={dropOrder.length > 0 ? dropOrder : undefined}
      groups={groups}
      onToggleGroup={onToggleGroup}
      rowMenuItems={rowMenuItems}
      tableTop={tableTop}
    />
  );
}
