import type { CloudSessionMoversCategory } from "../../../../api-client/market-movers";
import type { DataTableCell, DataTableColumn } from "../../../../components";
import { withCompanyLogo } from "../../../../components/company-logo";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { isPublishedUsEquityEarlyClose } from "../../../../market-data/published-us-sessions";
import { getLanguage, tc } from "../../../../i18n";
import { colors, priceColor } from "../../../../theme/colors";
import { TextAttributes } from "../../../../ui";
import { MISSING_VALUE, formatCompact, formatPercentRaw } from "../../../../utils/format";
import { US_LIST_VENUE } from "./footer";
import { formatMoverPrice, moverReferencePrice } from "./model";
import { leadCatalyst, type SessionMoverColumnId, type SessionMoverRow } from "./session";
import { MIN_NAME_WIDTH, fitFigureColumns, formatVolRatio, moverNameCell, volRatioColor } from "./table";
import { publicTickerKey } from "../../../../utils/exchanges";

export type SessionMoverColumn = DataTableColumn & { id: SessionMoverColumnId };

const VOLUME_LABEL: Record<CloudSessionMoversCategory, string> = {
  premarket: "PRE VOL",
  afterhours: "AH VOL",
  gaps: "VOL",
};

/**
 * Pre-market and after hours: last, change from the reference close, session volume, relative volume,
 * float and the catalyst. With `rows`, a figure column is as wide as they need.
 */
export function buildSessionMoverColumns(
  view: CloudSessionMoversCategory,
  width: number,
  options: { float?: boolean; sessionDate?: string | null; rows?: readonly SessionMoverRow[] } = {},
): SessionMoverColumn[] {
  const earlyAfterHours = view === "afterhours" && options.sessionDate != null
    && isPublishedUsEquityEarlyClose(US_LIST_VENUE, options.sessionDate);
  const columns = fitFigureColumns<SessionMoverRow, SessionMoverColumn>([
    { id: "rank", label: "#", width: 3, align: "left" },
    { id: "symbol", label: "TICKER", width: 8, align: "left" },
    { id: "name", label: "NAME", width: 6, align: "left", flexGrow: 1 },
    { id: "price", label: "LAST", width: 10, align: "right" },
    ...(view === "gaps" ? [{ id: "gapPercent" as const, label: "GAP%", width: 8, align: "right" as const }] : []),
    { id: "changePercent", label: "CHG%", width: 8, align: "right" },
    { id: "volume", label: VOLUME_LABEL[view], width: 8, align: "right" },
    { id: "relativeVolume", label: "RVOL", width: 6, align: "right", omitWhenEmpty: earlyAfterHours },
    ...(view === "gaps" ? [{ id: "vwapPercent" as const, label: "VWAP%", width: 7, align: "right" as const }] : []),
    { id: "floatShares", label: "FLOAT", width: 7, align: "right" },
    { id: "catalyst", label: "EVENT", width: 6, align: "left" },
  ], options.rows ?? [], renderSessionMoverCell);
  const optional: SessionMoverColumnId[] = [...(view === "gaps" ? ["volume" as const] : []), ...(options.float ? [] : ["floatShares" as const])];
  // Measured the way the table draws it: a header widens its column, and a left-aligned column after a right-aligned one gets a lead gap.
  const nameRoom = () => width - getTableWidth(columns.filter((column) => column.id !== "name")) - 1;
  for (const id of optional) {
    if (nameRoom() >= MIN_NAME_WIDTH) break;
    columns.splice(columns.findIndex((column) => column.id === id), 1);
  }
  columns.find((column) => column.id === "name")!.width = Math.max(6, nameRoom());
  return columns;
}

const CATALYST_LABEL = { halt: "Halt", filing: "8-K", news: "News" } as const;

function signedPercent(value: number | null): DataTableCell {
  return {
    text: value == null ? MISSING_VALUE : formatPercentRaw(value),
    value,
    color: value == null ? colors.textDim : priceColor(value),
  };
}

/** `logos`: the desktop and the web lead each name with the company's logo; the terminal draws none. */
export function renderSessionMoverCell(row: SessionMoverRow, column: SessionMoverColumn, logos = false): DataTableCell {
  switch (column.id) {
    case "rank":
      return { text: String(row.rank), color: colors.textDim };
    case "symbol":
      return { text: row.symbol, listing: publicTickerKey(row.symbol, row.exchange), color: colors.textBright, attributes: TextAttributes.BOLD };
    case "name":
      return withCompanyLogo(moverNameCell(row.name), row, logos);
    case "price":
      return { text: formatMoverPrice(row.price, row.currency, moverReferencePrice({ ...row, previousClose: row.referenceClose })), value: row.price };
    case "gapPercent":
      return signedPercent(row.gapPercent);
    case "changePercent":
      return signedPercent(row.changePercent);
    case "vwapPercent":
      return signedPercent(row.vwapPercent);
    case "volume":
      return { text: formatCompact(row.volume, { fixedDecimals: true, locale: getLanguage() }), value: row.volume, color: colors.textDim };
    case "relativeVolume":
      return { text: formatVolRatio(row.relativeVolume), value: row.relativeVolume, color: volRatioColor(row.relativeVolume) };
    case "floatShares":
      return {
        text: row.floatShares == null ? MISSING_VALUE : formatCompact(row.floatShares, { fixedDecimals: true, locale: getLanguage() }),
        value: row.floatShares,
        color: colors.textDim,
      };
    case "catalyst": {
      const lead = leadCatalyst(row);
      // No catalyst is an empty cell, never a dash: a marker some rows leave out is no blank column to a capture.
      if (!lead) return { text: "", value: null };
      // A halt is the one marker that changes what can be traded right now.
      const label = CATALYST_LABEL[lead];
      return { text: tc("movers", label), value: label, reportText: label, color: lead === "halt" ? colors.warning : colors.text };
    }
  }
}
