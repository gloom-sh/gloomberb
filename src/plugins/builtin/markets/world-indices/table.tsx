import type { DataTableCell, DataTableColumn, DataTableProps } from "../../../../components";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import { tc } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import type { Quote } from "../../../../types/financials";
import { TextAttributes } from "../../../../ui";
import { formatNumber } from "../../../../utils/format";
import { renderQuoteBoardCell, type BoardQuoteMap, type BoardQuoteState } from "../../shared/use-quote-board";
import { isFeedGap, NOT_IN_FEED } from "./client";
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
export const INDEX_DROP_ORDER = ["time", "change", "name", "price"] as const;

/** A colored dot needs a legend; the session word does not, so wide panes spell it out. */
export function usesSessionText(width: number): boolean {
  return width >= SESSION_TEXT_MIN_WIDTH;
}

export function createWorldIndexColumns(width: number): WorldIndexColumn[] {
  const statusWidth = usesSessionText(width) ? 9 : 1;
  const symbolWidth = width < 50 ? 7 : 8;
  const priceWidth = width < 62 ? 10 : 15;
  const changeWidth = 12;
  const changePercentWidth = width < 62 ? 7 : 9;
  // An 8-char TIME SGT header over a 5-char time (or a 6-char "Sep 18" date): the shared table's floating-pane
  // width accounting runs a few cells long, and the slack keeps the header intact.
  const timeWidth = 11;
  const trailing: WorldIndexColumn[] = [
    { id: "price", label: "LAST", width: priceWidth, align: "right" },
    { id: "change", label: "CHG", width: changeWidth, align: "right" },
    { id: "changePercent", label: "CHG%", width: changePercentWidth, align: "right" },
    // Left-aligned on purpose: the shared table trims a few cells off the right
    // edge of a floating pane, and a right-aligned value would lose digits.
    { id: "time", label: "TIME UTC", clockLabel: "TIME", width: timeWidth, align: "left" },
  ];

  const columns: WorldIndexColumn[] = [
    { id: "status", label: usesSessionText(width) ? "SESSION" : "", title: "Session", width: statusWidth, align: "left" },
    { id: "symbol", label: "INDEX", width: symbolWidth, align: "left" },
    // The leftover width lands here rather than being spread across the number
    // columns, which is what left a dead zone between NAME and LAST.
    { id: "name", label: "NAME", width: width < 62 ? 6 : 12, align: "left", flexGrow: 1 },
    ...trailing,
  ];
  return dropColumnsToFit(columns, width - 1, INDEX_DROP_ORDER.slice(0, 3));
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
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "name": {
      const name = tc("world-index", entry.name);
      if (unavailable || failed) {
        const reason = unavailable ? NOT_IN_FEED : "no quote";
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
