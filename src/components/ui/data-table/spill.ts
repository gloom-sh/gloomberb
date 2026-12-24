import { displayWidth } from "../../../utils/format";
import type { DataTableCell, DataTableColumn } from "./types";

/** A cell that draws its text and nothing else: no drawing, artwork, note, fill or press of its own. */
function drawsPlainText(cell: DataTableCell): boolean {
  return cell.content === undefined && !cell.note && cell.leading === undefined && cell.backgroundColor === undefined && !cell.onMouseDown;
}

/**
 * How many cells past its column a row's text reads on: into the blank before a figure, or into a column that has
 * nothing on the row (a headline beside no tickers).
 */
export function tableCellSpill(
  column: Pick<DataTableColumn, "width" | "align">,
  cell: DataTableCell,
  next: Pick<DataTableColumn, "width" | "align"> | undefined,
  nextCell: DataTableCell | undefined,
  columnGap: number,
): number {
  if (!next || !nextCell || (column.align ?? "left") !== "left") return 0;
  if (next.align !== "right" && nextCell.text.trim() !== "") return 0;
  if (!drawsPlainText(cell) || !drawsPlainText(nextCell)) return 0;
  const past = displayWidth(cell.text) - column.width;
  if (past <= 0) return 0;
  const blank = next.width - displayWidth(nextCell.text.trimStart()) + columnGap - 1;
  return Math.max(0, Math.min(past, blank));
}
