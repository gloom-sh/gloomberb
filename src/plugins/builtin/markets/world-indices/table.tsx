import type { DataTableCell, DataTableColumn, DataTableProps } from "../../../../components";
import { getTableWidth, markHiddenTableColumns, TABLE_COLUMN_GAP } from "../../../../components/ui/table-layout";
import { tc } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import type { Quote } from "../../../../types/financials";
import { TextAttributes } from "../../../../ui";
import { formatNumber } from "../../../../utils/format";
import { renderQuoteBoardCell, type BoardQuoteMap, type BoardQuoteState } from "../../shared/use-quote-board";
import { isFeedGap, feedGapReason } from "./client";
import { dollarIndexQuoteStatus } from "./dollar-index";
import { marketStateColor, marketStateDot, marketStateLabel } from "../../../../market-data/market/status";
import { QUOTE_EXPORT_IDENTITY_HEADERS, quoteExportIdentityCells } from "../../../../market-data/quotes/export-identity";
import { INDEX_POINTS_EXPORT_UNIT } from "../../../../market-data/market/index-level";
import {
  worldIndexRowQuote,
  worldIndexShowsObservation,
  type WorldIndexColumnId,
  type WorldIndexTableRow,
} from "./model";

export type WorldIndexColumn = DataTableColumn & { id: WorldIndexColumnId };

const SESSION_TEXT_MIN_WIDTH = 84;
/** Every index name whole, the Dow by its short form: "CBOE Volatility Index". */
const NAME_WIDTH = 21;
/** Under this a name says too little to keep: the index code names the row alone. */
const NAME_MIN_WIDTH = 6;
export const INDEX_DROP_ORDER = ["time", "change", "name", "price"] as const;
/** How much air the columns keep: `tight` trims the code and the point change to what their values need. */
type WorldIndexFit = "roomy" | "compact" | "tight";

/** A colored dot needs a legend; the session word does not, so wide panes spell it out. */
export function usesSessionText(width: number): boolean {
  return width >= SESSION_TEXT_MIN_WIDTH;
}

/**
 * The board's columns for a pane `width` cells wide. A name is read whole before a figure is added beside it: the
 * time, then the point change, leave while the name has under NAME_WIDTH cells, and the percent change still says
 * how far each index moved. The figures take their wider columns only where every column fits beside whole names,
 * and give up their spare cells (`tight`) before a column leaves, which keeps the time in an 80-cell pane.
 * Narrower than that the name keeps what the code, the level and the percent leave it.
 */
export function createWorldIndexColumns(width: number): WorldIndexColumn[] {
  const sessionText = usesSessionText(width);
  const build = (fit: WorldIndexFit, nameWidth: number): WorldIndexColumn[] => [
    { id: "status", label: sessionText ? "SESSION" : "", title: "Session", width: sessionText ? 9 : 1, align: "left" },
    { id: "symbol", label: "INDEX", width: width < 50 || fit === "tight" ? 7 : 8, align: "left" },
    // The leftover width lands here rather than being spread across the number
    // columns, which is what left a dead zone between NAME and LAST.
    { id: "name", label: "NAME", width: nameWidth, align: "left", flexGrow: 1 },
    { id: "price", label: "LAST", width: fit === "roomy" ? 15 : 10, align: "right" },
    // A point change up to "-99,999.99" is ten characters.
    { id: "change", label: "CHG", width: fit === "tight" ? 11 : 12, align: "right" },
    { id: "changePercent", label: "CHG%", width: fit === "roomy" ? 9 : 7, align: "right" },
    // An 8-char TIME SGT header over a 5-char time (or a 6-char "Sep 18" date): the shared table's floating-pane
    // width accounting runs a few cells long, and the slack keeps the header intact.
    // Left-aligned on purpose: the shared table trims a few cells off the right
    // edge of a floating pane, and a right-aligned value would lose digits.
    { id: "time", label: "TIME UTC", clockLabel: "TIME", width: 11, align: "left" },
  ];
  const room = width - 1;
  const without = (columns: readonly WorldIndexColumn[], left: readonly WorldIndexColumnId[]) =>
    columns.filter((column) => !left.includes(column.id));
  const sets: Array<{ fit: WorldIndexFit; left: WorldIndexColumnId[] }> = [
    { fit: "roomy", left: [] },
    { fit: "compact", left: [] },
    { fit: "tight", left: [] },
    { fit: "compact", left: ["time"] },
    { fit: "tight", left: ["time"] },
    { fit: "compact", left: ["time", "change"] },
  ];
  for (const { fit, left } of sets) {
    const columns = build(fit, NAME_WIDTH);
    const shown = without(columns, left);
    if (getTableWidth(shown) <= room) return markHiddenTableColumns(columns, shown);
  }
  const columns = build("compact", NAME_MIN_WIDTH);
  const narrow = without(columns, ["time", "change"]);
  // What the other columns leave the name, its own gap taken off: the width the Dow's short form goes by.
  const nameRoom = room - getTableWidth(without(narrow, ["name"])) - TABLE_COLUMN_GAP;
  return markHiddenTableColumns(columns, nameRoom < NAME_MIN_WIDTH ? without(narrow, ["name"])
    : narrow.map((column) => column.id === "name" ? { ...column, width: nameRoom } : column));
}

const formatIndexPrice = (quote: Quote) => formatNumber(quote.price, 2);
const formatIndexChange = (quote: Quote) =>
  `${quote.change >= 0 ? "+" : "-"}${formatNumber(Math.abs(quote.change), 2)}`;

/** An index the feed has no quote for: not loading, and no figures to show. */
function isUnavailableInFeed(state: BoardQuoteState | undefined): boolean {
  return !!state && !state.quote && !state.loading && isFeedGap(state.error);
}

/** Why an index's quote failed to load (a timeout, an outage), not a gap in the feed; null while it has one or is loading. */
function quoteFailure(state: BoardQuoteState | undefined): string | null {
  return state && !state.quote && !state.loading && state.error && !isFeedGap(state.error) ? state.error : null;
}

/** The selected index's failure in full, under the table: its row says `no quote` (WorldIndicesPane `rowNote`). */
export function worldIndexRowNote(row: WorldIndexTableRow, quotes: BoardQuoteMap): string | null {
  if (row.type !== "row") return null;
  const failure = quoteFailure(quotes.get(row.entry.symbol));
  return failure ? `${row.entry.shortName}: ${failure}` : null;
}

/**
 * What each row of the board's Export CSV is, after the board's own columns in their order: its feed, why a figure
 * is missing, the index, its unit, source and as_of, the time its row is dated by (worldIndexRowQuote), as `fn WEI
 * --csv` dates it. The board's Session column already gives the session.
 */
export function worldIndexExportIdentity(quotes: BoardQuoteMap): NonNullable<DataTableProps<WorldIndexTableRow, WorldIndexColumn>["exportIdentity"]> {
  return {
    headers: QUOTE_EXPORT_IDENTITY_HEADERS.slice(1),
    cells: (row) => {
      if (row.type !== "row") return null;
      const quote = quotes.get(row.entry.symbol)?.quote ?? null;
      const dated = worldIndexRowQuote(row.entry.symbol, quote)?.lastUpdated;
      const asOf = dated != null && Number.isFinite(dated) && dated > 0 ? new Date(dated).toISOString() : null;
      const [, feed, status, listing, , interval, source, at] = quoteExportIdentityCells(row.entry.symbol, quote, Date.now(), undefined, asOf);
      return [feed, status, listing, INDEX_POINTS_EXPORT_UNIT, interval, source, at];
    },
  };
}

function sessionCell(cell: DataTableCell): DataTableCell {
  const text = tc("market-session", cell.text);
  return text === cell.text ? cell : { ...cell, text, reportText: cell.text, value: cell.value ?? cell.text };
}

export function renderWorldIndexCell(
  row: WorldIndexTableRow,
  column: WorldIndexColumn,
  quotes: BoardQuoteMap,
  options?: { sessionText?: boolean },
): DataTableCell {
  if (row.type === "header") return { text: "" };

  const { entry } = row;
  // The figures are blank and the name cell says why, ahead of the name so a narrow pane clips the name, not the reason.
  const unavailable = isUnavailableInFeed(quotes.get(entry.symbol));
  const failed = !!quoteFailure(quotes.get(entry.symbol));
  switch (column.id) {
    case "symbol":
      return {
        text: entry.shortName,
        listing: entry.symbol,
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "name": {
      const name = tc("world-index", entry.name);
      if (unavailable || failed) {
        const reason = unavailable ? feedGapReason() : "no quote";
        const original = `${reason} · ${entry.name}`;
        return {
          text: `${tc("world-index", reason)} · ${name}`,
          value: original,
          reportText: original,
          color: unavailable ? colors.textDim : colors.warning,
        };
      }
      if (name !== entry.name) return { text: name, value: entry.name, reportText: entry.name };
      return column.width < entry.name.length && entry.shortName === "DJIA"
        ? { text: column.width >= 14 ? "Dow Jones Ind." : "Dow Jones", value: entry.name }
        : { text: entry.name };
    }
    default:
      if (unavailable) return { text: "" };
      const state = quotes.get(entry.symbol);
      const dollarIndex = column.id === "status" ? dollarIndexQuoteStatus(entry.symbol, state?.quote) : null;
      if (dollarIndex) {
        const session = dollarIndex.marketState == null ? "UNKNOWN" : marketStateLabel(dollarIndex.marketState);
        const label = tc("market-session", session);
        const stale = dollarIndex.stale || state?.stale;
        if (stale) return { text: options?.sessionText ? `${label} !` : "!", value: `${session} · STALE`, color: colors.warning };
        const marketState = dollarIndex.marketState ?? undefined;
        return { text: options?.sessionText ? label : marketStateDot(marketState), value: session, color: marketState ? marketStateColor(marketState) : colors.textDim };
      }
      const cell = renderQuoteBoardCell(column.id, state, {
        sessionText: options?.sessionText,
        useObservation: worldIndexShowsObservation(entry.symbol),
        formatPrice: formatIndexPrice,
        formatChange: formatIndexChange,
      });
      return column.id === "status" && options?.sessionText ? sessionCell(cell) : cell;
  }
}
