import { earningsBasisCell, earningsCell, earningsColumn, earningsDate } from "./display";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import type { DataTableCell, DataTableColumn } from "../../../../components";
import { dropColumnsToFit, TABLE_COLUMN_GAP, tableColumnWidth } from "../../../../components/ui/table-layout";
import { colors } from "../../../../theme/colors";
import { TextAttributes } from "../../../../ui";
import { datedYear, epsText, impliedText, moneyText, TIMING_LABEL, type Surprise } from "./format";
import { signedSurpriseCell } from "./board-table";
import { ACTUAL_PENDING, actualPending, epsBasisName, estimateEarningsEpsBasis, lacksConsensus, NO_CONSENSUS_SHORT } from "../../shared/earnings-report";
import { displayPeriodText, periodText, type HistoryRow } from "./history-model";

type HistoryColumnId =
  | "date" | "when" | "period" | "epsEstimate" | "analysts" | "epsActual" | "basis" | "epsSurprise"
  | "revenueEstimate" | "revenueActual" | "revenueSurprise" | "implied" | "move" | "ratio";

export type HistoryColumn = DataTableColumn & { id: HistoryColumnId };

const ALL_COLUMNS: HistoryColumn[] = [
  { id: "date", label: "DATE", width: 11, align: "left" },
  { id: "when", label: "WHEN", width: 4, align: "left" },
  { id: "period", label: "QTR", width: 8, align: "left" },
  { id: "epsEstimate", label: "EPS EST", width: 7, align: "right" },
  { id: "analysts", label: "ESTS", width: 4, align: "right" },
  { id: "epsActual", label: "EPS ACT", width: 7, align: "right" },
  { id: "basis", label: "ACT/EST BASIS", displayLabel: "EPS BASIS", width: 16, align: "left", mayBeBlank: true, omitWhenEmpty: true },
  { id: "epsSurprise", label: "EPS SURP", width: 8, align: "right" },
  { id: "revenueEstimate", label: "SALES EST", width: 9, align: "right" },
  { id: "revenueActual", label: "SALES ACT", width: 9, align: "right" },
  { id: "revenueSurprise", label: "SALES SURP", width: 10, align: "right" },
  { id: "implied", label: "IMPLIED", width: 7, align: "right" },
  // The move so far on a report out today fills it before any row's own does.
  { id: "move", label: "MOVE", width: 7, align: "right", omitWhenEmpty: true },
  { id: "ratio", label: "VS IMPL", width: 7, align: "right" },
];

/** Dropped first when the pane is narrow: the table keeps dates, the two moves and EPS. */
const DROP_ORDER: HistoryColumnId[] = [
  "period", "analysts", "revenueSurprise", "ratio", "revenueEstimate", "when", "epsSurprise", "revenueActual", "epsEstimate",
];

/** The sales columns and what fills them; a company with no revenue on record shows none of them. */
const SALES_COLUMNS: Partial<Record<HistoryColumnId, (row: HistoryRow) => Surprise>> = {
  revenueEstimate: (row) => row.revenueEstimate,
  revenueActual: (row) => row.revenueActual,
  revenueSurprise: (row) => row.revenueSurprise,
};

/** What fills the move columns: a listing abroad has no options or moves read, and a small company may have none on record. */
const MOVE_COLUMNS: Partial<Record<HistoryColumnId, (row: HistoryRow) => number | null>> = {
  implied: (row) => row.implied,
  move: (row) => row.move,
  ratio: (row) => row.moveRatio,
};

/**
 * Columns a history can hold nothing in: an A share's reports state no time where its exchange gave none, and
 * no count of estimates is served for it. One blank in every row is left out, as the sales columns are.
 */
const OPTIONAL_COLUMNS: ReadonlySet<HistoryColumnId> = new Set(["when", "analysts", "epsEstimate", "epsActual", "basis", "epsSurprise"]);

/** Amount columns that carry a listing abroad's currency after each figure ("7.22 CNY"), and the room it takes. */
const AMOUNT_COLUMNS: ReadonlySet<HistoryColumnId> = new Set(["epsEstimate", "epsActual", "revenueEstimate", "revenueActual"]);
const CURRENCY_WIDTH = 4;

/** A listing abroad's figure with its currency; a US listing's dollars stay bare. */
const inCurrency = (text: string, row: HistoryRow, currency = row.currency) => (currency && text !== MISSING_VALUE ? `${text} ${currency}` : text);

/**
 * The columns that fit `width`. A listing abroad's (`abroad`, Hong Kong's)
 * read the same whatever its rows hold: PERIOD, since its rows may be halves
 * or years, a currency after every amount, and no move columns.
 */
export function historyColumns(width: number, rows: readonly HistoryRow[], options: { abroad?: boolean } = {}): HistoryColumn[] {
  const abroad = options.abroad === true;
  const labelled = abroad || rows.some((row) => row.currency != null);
  // A US listing that reports its revenue in another currency labels those columns alone.
  const revenueActualLabelled = !labelled && rows.some((row) => row.revenueCurrency != null);
  const revenueEstimateLabelled = !labelled && rows.some((row) => row.revenueEstimateCurrency != null);
  const periods = abroad || rows.some((row) => row.periodKind !== "quarter");
  let columns = ALL_COLUMNS.filter((column) => {
    if (OPTIONAL_COLUMNS.has(column.id) && rows.length > 0)
      return rows.some((row) => renderHistoryCell(row, column).text !== MISSING_VALUE);
    const value = SALES_COLUMNS[column.id] ?? (labelled || column.id !== "move" ? MOVE_COLUMNS[column.id] : undefined);
    // Before a report's rows are in, every column a US listing can fill keeps its place.
    return !value || (!labelled && rows.length === 0) || rows.some((row) => value(row) != null);
  }).map((column): HistoryColumn => {
    if (labelled && AMOUNT_COLUMNS.has(column.id)) return { ...column, width: column.width + CURRENCY_WIDTH };
    if (revenueActualLabelled && column.id === "revenueActual") return { ...column, width: column.width + CURRENCY_WIDTH };
    if (revenueEstimateLabelled && column.id === "revenueEstimate") return { ...column, width: column.width + CURRENCY_WIDTH };
    if (column.id === "period") {
      // A Chinese month (2026年12月) is wider than a quarter's name.
      const width = Math.max(column.width, ...rows.map((row) => displayWidth(displayPeriodText(row))));
      // A half or a year is no quarter: the column names what it holds.
      return periods ? { ...column, label: "PERIOD", width: Math.max(width, "PERIOD".length) } : { ...column, width };
    }
    return column;
  }).map(earningsColumn);
  const used = (list: readonly HistoryColumn[]) => list.reduce((sum, column) => sum + tableColumnWidth(column) + TABLE_COLUMN_GAP, 2);
  return dropColumnsToFit(columns, width, DROP_ORDER, used);
}

/**
 * The move so far on a report out today (reportMove), as EVTS shows it, until
 * the first close after the report settles the row's own; "loading" while its
 * quote is.
 */
export type LiveMove = (row: HistoryRow) => number | "loading" | null;

export function renderHistoryCell(row: HistoryRow, column: HistoryColumn, liveMove?: LiveMove): DataTableCell {
  const dim = colors.textDim;
  switch (column.id) {
    case "date":
      return { ...earningsCell(datedYear(row.date), earningsDate(row.date, true)), value: row.date, color: row.upcoming ? colors.textBright : colors.text, attributes: row.upcoming ? TextAttributes.BOLD : undefined };
    case "when":
      return { ...earningsCell(row.timing ? TIMING_LABEL[row.timing] : MISSING_VALUE), color: row.expectedTiming ? colors.textMuted : dim };
    case "period": {
      const text = displayPeriodText(row);
      const original = periodText(row);
      return text === original ? { text, color: dim } : { text, value: original, reportText: original, color: dim };
    }
    case "epsEstimate":
      // A reported quarter with no consensus on record says so; its surprise stays blank.
      if (lacksConsensus(row)) return { ...earningsCell(NO_CONSENSUS_SHORT), color: dim };
      return { text: inCurrency(epsText(row.epsEstimate), row), color: dim };
    case "analysts":
      return { text: row.epsAnalysts == null ? MISSING_VALUE : String(row.epsAnalysts), color: dim };
    case "epsActual":
      // A report out with no actual yet says so; the company's press release's figure reads quieter until the calendar's replaces it.
      // A listing abroad's rows carry their own currency; a US listing's are dollars (null).
      if (actualPending(row, row.currency != null)) return { ...earningsCell(ACTUAL_PENDING), color: dim };
      return { text: inCurrency(epsText(row.epsActual), row), color: row.provisional ? colors.textMuted : colors.text };
    case "basis":
      return { ...earningsBasisCell(row.epsActual == null ? null : row.epsDilution === "basic" ? "basic" : epsBasisName(row.epsBasis),
        estimateEarningsEpsBasis(row)), color: dim };
    case "epsSurprise":
      return signedSurpriseCell(row.epsSurprise);
    case "revenueEstimate":
      return { text: inCurrency(moneyText(row.revenueEstimate), row, row.revenueEstimateCurrency ?? row.currency), color: dim };
    case "revenueActual":
      return { text: inCurrency(moneyText(row.revenueActual), row, row.revenueCurrency ?? row.currency), color: row.revenueProvisional ? colors.textMuted : colors.text };
    case "revenueSurprise":
      return signedSurpriseCell(row.revenueSurprise);
    case "implied":
      return { text: impliedText(row.implied), color: row.upcoming ? colors.textBright : colors.text };
    case "move": {
      // The averages, VS IMPL and the chart wait for the settled move; the cell shows the move so far.
      const live = row.move == null ? liveMove?.(row) ?? null : null;
      return live === "loading" ? { text: "…", color: dim } : signedSurpriseCell(row.move ?? live);
    }
    case "ratio":
      return { text: row.moveRatio == null ? MISSING_VALUE : `${row.moveRatio.toFixed(1)}x`, color: row.moveRatio != null && row.moveRatio > 1 ? colors.warning : dim };
  }
}
