import type { DesktopPaneShotRenderedRow } from "./desktop-pane-shot-state";

/** A column as the table's own node names it (`metadata.columns`), read loosely: it crosses the page boundary. */
interface RenderedTableColumn {
  id?: unknown;
  label?: unknown;
  mayBeBlank?: unknown;
}

/**
 * The semantic node a drawn table publishes its columns and rows under: the one its root names
 * (`data-gloom-ui-node`, DataTableProps.semanticNodeId), or none when that node is not in the tree, so its own headers name its columns.
 */
export function semanticTableFor<T extends { id?: unknown }>(
  nodeId: string | null,
  tableIndex: number,
  semanticTables: readonly T[],
): T | null {
  if (nodeId) return semanticTables.find((node) => node.id === nodeId) || null;
  return semanticTables[tableIndex] || null;
}

/**
 * The rows one table draws, as a capture reads them: each visible row's cells with their column, text,
 * exact value, and whether the cell may be blank with nothing missing.
 */
export function readRenderedTableRows(
  table: Element,
  tableIndex: number,
  semanticColumns: readonly RenderedTableColumn[],
  isVisible: (element: Element) => boolean,
): { rows: DesktopPaneShotRenderedRow[]; clipped: boolean } {
  const normalize = (value: unknown) => String(value || "").replace(/\s+/g, " ").trim();
  const textOf = (element: Element) => normalize((element as HTMLElement).innerText);
  const headers = Array.from(table.querySelectorAll('[data-gloom-role="data-table-header-cell"]')).map(textOf);
  const rows: DesktopPaneShotRenderedRow[] = [];
  let clipped = false;
  const rowElements = Array.from(table.querySelectorAll(
    '[data-gloom-role="data-table-row"], [data-gloom-role="data-table-section-header"]',
  )).filter(isVisible);
  rowElements.forEach((row, rowIndex) => {
    const cellElements = Array.from(row.querySelectorAll('[data-gloom-role="data-table-cell"]'));
    const values = cellElements.length > 0 ? cellElements : [row];
    const rowKey = row.getAttribute("data-gloom-row-key");
    const cells = values.map((cell, cellIndex) => {
      const semanticColumn = semanticColumns[cellIndex] || {};
      const drawn = textOf(cell);
      // A cell whose drawn text leans on the pane around it says what a report reads instead (DataTableCell.reportText).
      const reported = cell.getAttribute("data-gloom-cell-report-text");
      const text = reported != null ? normalize(reported) : drawn;
      if (
        /…|\.\.\./.test(drawn)
        || [cell, ...Array.from(cell.querySelectorAll("*"))].some((node) => isVisible(node) && node.scrollWidth > node.clientWidth + 1)
      ) {
        clipped = true;
      }
      const rawDate = cell.getAttribute("data-gloom-cell-date");
      const instant = cell.getAttribute("data-gloom-cell-instant");
      const exact = Number(cell.getAttribute("data-gloom-cell-value") || "NaN");
      return {
        ...(typeof semanticColumn.id === "string" ? { columnId: semanticColumn.id } : {}),
        ...(semanticColumn.mayBeBlank === true || cell.getAttribute("data-gloom-cell-may-be-blank") === "true"
          ? { mayBeBlank: true as const }
          : {}),
        // A header padded to center it over its column (FA's periods) is read as its words.
        columnLabel: typeof semanticColumn.label === "string"
          ? normalize(semanticColumn.label)
          : headers[cellIndex] || (values.length === 1 ? "Row" : String(cellIndex + 1)),
        text,
        ...(rawDate ? { rawDate } : {}),
        ...(instant ? { instant } : {}),
        ...(Number.isFinite(exact) ? { value: exact } : {}),
      };
    });
    // A column the table left out as drawn-blank, whose cells still say what a report reads (FDA's Drug under the
    // drug its search names), goes back at the drawn index it would take.
    let leftOut: Array<{ at?: unknown; columnId?: unknown; columnLabel?: unknown; text?: unknown }> = [];
    try { leftOut = JSON.parse(row.getAttribute("data-gloom-row-report-cells") || "[]"); } catch { /* Intentional ignore: an unreadable attribute adds no cell. */ }
    let inserted = 0;
    for (const extra of Array.isArray(leftOut) ? leftOut : []) {
      const text = normalize(extra && extra.text);
      if (!text || typeof extra.at !== "number") continue;
      cells.splice(Math.min(cells.length, extra.at + inserted), 0, {
        ...(typeof extra.columnId === "string" ? { columnId: extra.columnId } : {}),
        columnLabel: typeof extra.columnLabel === "string" ? extra.columnLabel : String(extra.at + 1),
        text,
      });
      inserted += 1;
    }
    const kept = cells.filter((cell) => cell.text.length > 0);
    if (kept.length === 0) return;
    rows.push({
      tableIndex,
      rowIndex,
      ...(rowKey ? { key: rowKey } : {}),
      ...(row.getAttribute("data-gloom-role") === "data-table-section-header" ? { section: true } : {}),
      selected: row.getAttribute("data-selected") === "true",
      cells: kept,
    });
  });
  return { rows, clipped };
}
