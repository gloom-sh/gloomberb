import type { DataTableCell, DataTableColumn } from "../../../../components";
import { withCompanyLogo } from "../../../../components/company-logo";
import { getTableWidth, tableColumnWidth } from "../../../../components/ui/table-layout";
import { TextAttributes } from "../../../../ui";
import { getLanguage, tc } from "../../../../i18n";
import { colors, priceColor } from "../../../../theme/colors";
import { MISSING_VALUE, displayWidth, formatCompact, formatPercentRaw } from "../../../../utils/format";
import { extendedSessionStateLabel, type ExtendedSession } from "../../../../market-data/market/status";
import type { MarketMoverColumn, MarketMoverRow } from "./model";
import { fiftyTwoWeekPositionPercent, formatMoverPrice, moverExtendedMove, moverReferencePrice } from "./model";
import { publicTickerKey } from "../../../../utils/exchanges";
import { shortCompanyName } from "../../../../tickers/company-name";

export function formatVolRatio(ratio: number | null): string {
  if (ratio == null || !Number.isFinite(ratio) || ratio < 0) return MISSING_VALUE;
  if (ratio >= 10) return `${Math.round(ratio)}x`;
  return `${ratio.toFixed(1)}x`;
}

export function volRatioColor(ratio: number | null): string {
  if (ratio != null && ratio >= 3) return colors.textBright;
  if (ratio != null && ratio >= 1.5) return colors.text;
  return colors.textDim;
}

function fiftyTwoWeekPosition(price: number | null, low: number | undefined, high: number | undefined): string {
  const pct = fiftyTwoWeekPositionPercent(price, low, high);
  return pct == null ? MISSING_VALUE : `${Math.round(pct)}%`;
}

const EXTENDED_COLUMN_WIDTH = 9;
/** A narrow pane drops 52W%, then MCAP, before the name gets narrower than this. */
export const MIN_NAME_WIDTH = 12;

/** A mover's name without its legal form, whose room its own words need; exports keep the listing's full name. */
export function moverNameCell(name: string): DataTableCell {
  const text = shortCompanyName(name) || name;
  return text === name ? { text } : { text, reportText: name };
}

/** The figure columns no wider than their rows' longest text: the cells they leave go to the name. */
export function fitFigureColumns<Row, Column extends DataTableColumn>(
  columns: readonly Column[],
  rows: readonly Row[],
  cell: (row: Row, column: Column) => DataTableCell,
): Column[] {
  if (rows.length === 0) return [...columns];
  return columns.map((column) => column.align !== "right" ? column : {
    // The heading in the reader's language counts too, or it would widen the table past the pane.
    ...column, width: Math.min(column.width, Math.max(tableColumnWidth({ width: 1, label: tc("table-header", column.label) }),
      ...rows.map((row) => displayWidth(cell(row, column).text)))),
  });
}

/**
 * The list's columns at `width`. A pre-market or after-hours column follows
 * CHG% for each session in `extendedSessions`, and FLOAT ends the row while a
 * minimum float is set (`float`); a narrow pane gives up 52W%, then MCAP,
 * before it cuts the names short. Trending's rows are quotes,
 * which carry no average volume or market cap: it has no V/AVG or MCAP.
 * With `rows`, a figure column is as wide as they need.
 */
export function buildMarketMoverColumns(
  width: number,
  extendedSessions: readonly ExtendedSession[] = [],
  options: { float?: boolean; trending?: boolean; rows?: readonly MarketMoverRow[] } = {},
): MarketMoverColumn[] {
  const lead: MarketMoverColumn[] = [
    { id: "rank", label: "#", width: 3, align: "left" },
    { id: "symbol", label: "TICKER", width: 8, align: "left" },
  ];
  const fit = (columns: MarketMoverColumn[]) => fitFigureColumns(columns, options.rows ?? [], renderMarketMoverCell);
  const quote = fit([
    { id: "price", label: "LAST", width: 11, align: "right" },
    { id: "changePercent", label: "CHG%", width: 9, align: "right" },
    ...extendedSessions.map((session): MarketMoverColumn => ({
      id: session === "PRE" ? "preMarket" : "afterHours",
      // Named for the session it trades in, as the header labels it.
      label: extendedSessionStateLabel(session),
      width: EXTENDED_COLUMN_WIDTH,
      align: "right",
    })),
  ]);
  const trailing = fit([
    { id: "volume", label: "VOL", width: 8, align: "right" },
    ...(options.trending ? [] : [{ id: "volumeRatio" as const, label: "V/AVG", width: 6, align: "right" as const }]),
    { id: "range", label: "52W%", width: 6, align: "right" },
    ...(options.trending ? [] : [{ id: "marketCap" as const, label: "MCAP", width: 8, align: "right" as const, omitWhenEmpty: true }]),
    ...(options.float ? [{ id: "floatShares" as const, label: "FLOAT", width: 7, align: "right" as const }] : []),
  ]);
  // Measured the way the table draws them (a header and its sort mark widen a
  // column, gaps between them); the name adds its own width and a gap.
  const nameRoom = () => width - getTableWidth([...lead, ...quote, ...trailing]) - 1;
  for (const id of ["range", "marketCap"] as const) {
    if (nameRoom() >= MIN_NAME_WIDTH) break;
    const at = trailing.findIndex((column) => column.id === id);
    if (at >= 0) trailing.splice(at, 1);
  }
  return [...lead, { id: "name", label: "NAME", width: Math.max(6, nameRoom()), align: "left", flexGrow: 1 }, ...quote, ...trailing];
}

/** `logos`: the desktop and the web lead each name with the company's logo; the terminal draws none. */
export function renderMarketMoverCell(
  row: MarketMoverRow,
  column: MarketMoverColumn,
  logos = false,
): DataTableCell {
  switch (column.id) {
    case "rank":
      return { text: String(row.rank), color: colors.textDim };
    case "symbol":
      return {
        text: row.symbol,
        listing: publicTickerKey(row.symbol, row.exchange),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "name":
      return withCompanyLogo(moverNameCell(row.name), row, logos);
    case "price":
      return { text: formatMoverPrice(row.price, row.currency, moverReferencePrice(row), row.exchange) };
    case "changePercent":
      return {
        text: formatPercentRaw(row.changePercent ?? undefined),
        value: row.changePercent,
        color: priceColor(row.changePercent ?? 0),
      };
    case "preMarket":
    case "afterHours": {
      // The extended print's move from the close in LAST.
      const move = moverExtendedMove(row, column.id === "preMarket" ? "PRE" : "POST");
      return {
        text: formatPercentRaw(move ?? undefined),
        value: move,
        color: move == null ? colors.textDim : priceColor(move),
      };
    }
    case "volume":
      return { text: formatCompact(row.volume ?? undefined, { fixedDecimals: true, locale: getLanguage() }), value: row.volume, color: colors.textDim };
    case "volumeRatio":
      return {
        text: formatVolRatio(row.volumeRatio),
        value: row.volumeRatio != null && row.volumeRatio >= 0 ? row.volumeRatio : null,
        color: volRatioColor(row.volumeRatio),
      };
    case "range":
      return {
        text: fiftyTwoWeekPosition(row.price, row.fiftyTwoWeekLow, row.fiftyTwoWeekHigh),
        value: fiftyTwoWeekPositionPercent(row.price, row.fiftyTwoWeekLow, row.fiftyTwoWeekHigh),
        color: colors.textDim,
      };
    case "marketCap":
      return {
        text: row.marketCap != null ? formatCompact(row.marketCap, { fixedDecimals: true, locale: getLanguage() }) : MISSING_VALUE,
        value: row.marketCap,
        color: colors.textDim,
      };
    case "floatShares":
      return {
        text: row.floatShares != null ? formatCompact(row.floatShares, { fixedDecimals: true, locale: getLanguage() }) : MISSING_VALUE,
        value: row.floatShares ?? null,
        color: colors.textDim,
      };
  }
}
