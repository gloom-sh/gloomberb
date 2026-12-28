import { contextMenuDivider, type ContextMenuItem } from "../types/context-menu";
import { tf } from "../i18n";
import { MISSING_VALUE, truncateToDisplayWidth } from "../utils/format";

const LABEL_CELLS = 28;

/** A table row as text a spreadsheet takes: its cells as drawn, one tab between them. */
export function tableRowText(cells: readonly string[]): string {
  return cells.map((cell) => cell.replace(/\s+/g, " ").trim()).join("\t").trim();
}

/**
 * Copy the cell under the pointer, or its whole row: the desktop's right-click menu offers both on every
 * table, whatever else the row's menu holds.
 */
export function tableCopyMenuItems(event: unknown, copyText: (text: string) => Promise<void>): ContextMenuItem[] {
  if (typeof document === "undefined") return [];
  const point = event as { pixelX?: number; pixelY?: number; clientX?: number; clientY?: number } | undefined;
  const x = point?.pixelX ?? point?.clientX;
  const y = point?.pixelY ?? point?.clientY;
  if (x === undefined || y === undefined) return [];
  const cell = document.elementFromPoint(x, y)?.closest("[data-gloom-role=data-table-cell]");
  const row = cell?.closest("[data-gloom-role=data-table-row]");
  if (!cell || !row) return [];
  const text = (cell.textContent ?? "").trim();
  const rowText = tableRowText(Array.from(row.querySelectorAll("[data-gloom-role=data-table-cell]"), (part) => part.textContent ?? ""));
  if (!rowText) return [];
  return [
    ...(text && text !== MISSING_VALUE ? [{
      id: "table:copy-cell",
      label: tf("Copy {text}", { text: truncateToDisplayWidth(text, LABEL_CELLS) }),
      onSelect: () => copyText(text),
    }] : []),
    { id: "table:copy-row", label: "Copy Row", accelerator: "CmdOrCtrl+C", onSelect: () => copyText(rowText) },
  ];
}

/** Beside the menu's own Copy, or as a group of its own at the end. */
export function withTableCopyItems(items: ContextMenuItem[], copy: ContextMenuItem[]): ContextMenuItem[] {
  if (copy.length === 0) return items;
  const at = items.findIndex((item) => "id" in item && item.id === "ticker:copy-symbol");
  return at >= 0
    ? [...items.slice(0, at + 1), ...copy, ...items.slice(at + 1)]
    : [...copy, contextMenuDivider("table:copy-divider"), ...items];
}
