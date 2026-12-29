import { ownershipCell, ownershipDay, ownershipText } from "../ownership-display";
import { MISSING_VALUE } from "../../../../utils/format";
import { createElement } from "react";
import { TickerBadgeList } from "../../../../components/ticker/badge/list";
import { TextAttributes } from "../../../../ui";
import type { DataTableCell } from "../../../../components";
import { registeredName } from "../../../../tickers/company-name";
import { colors, priceColor } from "../../../../theme/colors";
import {
  actionLabel,
  holdingActionLabel,
  formatChangeShares,
  formatMoneyCompact,
  formatPercentMaybe,
  formatWeightMaybe,
  formatRawPercentMaybe,
  formatShares,
} from "./format";
import { amendmentKind, positionType } from "./model";
import type {
  FilingPositionColumn,
  FilingPositionColumnId,
  FilingPositionRow,
  FundBrowserColumn,
  FundBrowserRow,
  FundHoldingColumn,
  FundHoldingColumnId,
  FundHoldingRow,
  FundTimelineColumn,
  FundTimelineRow,
} from "./types";

export function renderBrowserCell(
  row: FundBrowserRow,
  column: FundBrowserColumn,
): DataTableCell {
  switch (column.id) {
    case "return1": case "return2": case "return3": {
      const value = row.priorReturns?.[Number(column.id.at(-1)) - 1]?.value;
      return { text: formatRawPercentMaybe(value), color: value == null ? colors.textDim : priceColor(value) };
    }
    case "fund":
      return {
        text: registeredName(row.name),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "cik":
      return { text: row.cik, color: colors.textDim };
    case "period":
      return { ...ownershipDay(row.periodOfReport), color: colors.textDim };
    case "filed":
      // With its year, as PERIOD: a fund that stopped filing did so years ago.
      return { ...ownershipDay(row.filedAsOfDate), color: colors.textDim };
    case "value":
      return { text: formatMoneyCompact(row.tableValueTotal), color: colors.text };
    case "rows":
      return { text: row.tableEntryTotal == null ? MISSING_VALUE : row.tableEntryTotal.toLocaleString("en-US"), color: colors.textDim };
    case "estQuarterReturn":
      return {
        text: formatRawPercentMaybe(row.estQuarterReturn),
        color: row.estQuarterReturn == null ? colors.textDim : priceColor(row.estQuarterReturn),
      };
  }
}

type PositionColumnId = FundHoldingColumnId & FilingPositionColumnId;

/** The columns fund holdings and a filing's positions share; an unmapped holding shows its CUSIP. */
function renderPositionCell(
  row: FundHoldingRow | FilingPositionRow,
  columnId: PositionColumnId,
  width: number,
  selected: boolean,
): DataTableCell {
  switch (columnId) {
    case "ticker":
      if (row.ticker) {
        return {
          text: row.ticker,
          content: createElement(TickerBadgeList, {
            symbols: [row.ticker],
            width,
            listed: true,
            fallbackColor: selected ? colors.selectedText : colors.textBright,
          }),
          color: colors.textBright,
        };
      }
      return {
        text: row.cusip,
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "type":
      return { text: positionType(row), color: colors.textDim };
    case "issuer":
      return { text: row.issuer, color: colors.text };
    case "value":
      return { text: formatMoneyCompact(row.value), color: colors.text };
    case "weight":
      return { text: formatWeightMaybe(row.weight), color: colors.textDim };
    case "shares":
      return { text: formatShares(row.shares), color: colors.text };
  }
}

export function renderHoldingCell(
  row: FundHoldingRow,
  column: FundHoldingColumn,
  _index: number,
  rowState: { selected: boolean },
): DataTableCell {
  switch (column.id) {
    case "mine": return { text: "" };
    case "estimatedPnl":
      return {
        text: formatMoneyCompact(row.estimatedPnl),
        color: row.estimatedPnl == null ? colors.textDim : priceColor(row.estimatedPnl),
      };
    case "sharesChange":
      return {
        text: formatChangeShares(row.sharesChange),
        color: row.sharesChange == null ? colors.textDim : priceColor(row.sharesChange),
      };
    case "action": {
      const action = ownershipText(actionLabel(row.action));
      const text = holdingActionLabel(row, action);
      return { ...ownershipCell(holdingActionLabel(row), text), color: actionColor(row.action) };
    }
    default:
      return renderPositionCell(row, column.id, column.width, rowState.selected);
  }
}

export function renderFilingPositionCell(
  row: FilingPositionRow,
  column: FilingPositionColumn,
  _index: number,
  rowState: { selected: boolean },
): DataTableCell {
  switch (column.id) {
    case "cusip":
      return { text: row.cusip, color: colors.textDim };
    case "discretion":
      return { text: row.investmentDiscretion || MISSING_VALUE, color: colors.textDim };
    default:
      return renderPositionCell(row, column.id, column.width, rowState.selected);
  }
}

function amendmentLabel(row: FundTimelineRow): string | null {
  const kind = amendmentKind(row);
  if (!kind) return null;
  return kind === "restatement" ? "Restatement" : kind === "new-holdings" ? "New holdings" : "Amendment (unknown)";
}

export function renderTimelineCell(
  row: FundTimelineRow,
  column: FundTimelineColumn,
): DataTableCell {
  switch (column.id) {
    case "period":
      return {
        ...ownershipDay(row.periodOfReport),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "filed":
      // The whole day, as the period beside it: the list spans years.
      return { ...ownershipDay(row.filedAsOfDate), color: colors.textDim };
    case "value":
      return { text: formatMoneyCompact(row.tableValueTotal), color: colors.text };
    case "rows":
      return { text: row.tableEntryTotal == null ? MISSING_VALUE : String(row.tableEntryTotal), color: colors.textDim };
    case "valueChange":
      return {
        text: formatPercentMaybe(row.valueChangePercent),
        color: row.valueChangePercent == null ? colors.textDim : priceColor(row.valueChangePercent),
      };
    case "form":
      return {
        ...ownershipCell(amendmentLabel(row) ?? row.submissionType),
        color: amendmentKind(row) === "unknown" ? colors.warning : colors.textDim,
      };
  }
}

function actionColor(action: FundHoldingRow["action"]): string {
  switch (action) {
    case "new":
    case "add":
      return colors.marketUp;
    case "trim":
    case "exit":
      return colors.marketDown;
    case "held":
    case "unknown":
      return colors.textDim;
  }
}
