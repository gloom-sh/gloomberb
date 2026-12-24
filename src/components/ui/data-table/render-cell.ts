import { isoFromDayText } from "../../../utils/day-format";
import { displayWidth, inFigureColumn } from "../../../utils/format";
import { hasClockText, isEpochMilliseconds, isUnzonedDateText, isZonedIsoDateTime } from "../../../utils/utc-time";
import type { DataTableCell, DataTableColumn, DataTableProps } from "./types";

type RenderCell<T, C extends DataTableColumn> = DataTableProps<T, C>["renderCell"];

/** A table's cells as it draws, reports and exports them. */
export function figureColumnCells<T, C extends DataTableColumn>(renderCell: RenderCell<T, C>): RenderCell<T, C> {
  return (item, column, index, rowState) => {
    if (column.align !== "right") {
      const cell = renderCell(item, column, index, rowState);
      // A 17-cell clock column fits the numeric date and time even when 年月日 would clip the minutes.
      if (column.clockLabel && cell.text.includes("年") && displayWidth(cell.text) > column.width) {
        const compact = isoFromDayText(cell.text);
        if (compact) return { ...cell, text: compact };
      }
      return cell;
    }
    const cell = inFigureColumn(() => renderCell(item, column, index, rowState));
    return displayWidth(cell.text) > column.width ? renderCell(item, column, index, rowState) : cell;
  };
}

/** A calendar day or unzoned stamp must survive a report without becoming an instant on the reader's clock. */
export function reportCellTime({ value, text }: DataTableCell): { instant?: string; rawDate?: string } | undefined {
  if (typeof value === "string") {
    if (isUnzonedDateText(value)) return { rawDate: value };
    // Daily bars can carry a zoned source stamp while the pane names only the session day.
    if (isZonedIsoDateTime(value)) {
      const instant = Date.parse(value);
      if (Number.isFinite(instant)) return hasClockText(text) ? { instant: new Date(instant).toISOString() } : { rawDate: value };
    }
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return { instant: value.toISOString() };
  // A large number alone can be a market cap, not an epoch.
  if (typeof value === "number" && isEpochMilliseconds(value) && hasClockText(text)) return { instant: new Date(value).toISOString() };
}
