import { useId, useRef } from "react";
import { t } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { useOptionalDialog } from "../../ui/dialog";
import { usePaneMenuItems } from "../layout/pane/footer";
import { choiceDialog } from "../ui/choice-dialog";
import type { DataTableColumn } from "../ui";
import type { ContextMenuItem } from "../../types/context-menu";
import { columnName } from "./column-menu";

const NO_ITEMS: readonly ContextMenuItem[] = [];

/** What a column is called in the sort picker; id-only spacer columns stay out. */
export function sortableColumnLabel(column: DataTableColumn): string {
  const visible = column.displayLabel?.trim() || column.label.trim() || column.title?.trim() || "";
  return visible ? columnName(column) : "";
}

/**
 * A sortable table's header clicks, for the keyboard: "Sort by…" in the pane
 * menu picks a column the way a header click does (the current column flips
 * direction), and "Reverse Sort" flips the current one.
 */
export function useDataTableSortMenu({
  enabled,
  columns,
  sortColumnId,
  sortDirection,
  onHeaderClick,
  onSortChange,
  onClearSort,
  columnItems = NO_ITEMS,
}: {
  enabled: boolean;
  columns: DataTableColumn[];
  sortColumnId: string | null;
  sortDirection: "asc" | "desc";
  onHeaderClick: (columnId: string) => void;
  /** Sets a direction outright, for a header click that cycles through "unsorted". */
  onSortChange?: (columnId: string, direction: "asc" | "desc") => void;
  /** Offers Clear Sort, for a table whose own order the reader made and goes back to. */
  onClearSort?: () => void;
  /** The table's column entries (Move Column…, Reset Columns), listed with its sort. */
  columnItems?: readonly ContextMenuItem[];
}) {
  const dialog = useOptionalDialog();
  const language = useAppLanguage();
  const registrationId = `data-table-sort:${useId()}`;
  const latest = useRef({ columns, sortColumnId, sortDirection, onHeaderClick, onSortChange });
  latest.current = { columns, sortColumnId, sortDirection, onHeaderClick, onSortChange };
  const reverse = () => {
    const current = latest.current;
    if (!current.sortColumnId) return;
    if (current.onSortChange) current.onSortChange(current.sortColumnId, current.sortDirection === "asc" ? "desc" : "asc");
    else current.onHeaderClick(current.sortColumnId);
  };
  const sortableColumns = columns.filter((column) => sortableColumnLabel(column).length > 0);

  usePaneMenuItems(registrationId, () => {
    if (!enabled || !dialog || sortableColumns.length === 0) return columnItems.length > 0 ? [...columnItems] : null;
    const chooseColumn = async () => {
      const current = latest.current;
      const arrow = current.sortDirection === "asc" ? "▲" : "▼";
      const columnId = await choiceDialog(dialog, {
        title: t("Sort by"),
        selectedChoiceId: current.sortColumnId ?? undefined,
        choices: current.columns
          .filter((column) => sortableColumnLabel(column).length > 0)
          .map((column) => {
            const displayLabel = column.displayLabel?.trim();
            const label = sortableColumnLabel(column);
            const rawLabel = column.label.trim();
            return {
              id: column.id,
              label,
              translate: !displayLabel,
              ...(displayLabel && rawLabel && rawLabel !== label ? { keywords: [rawLabel] } : {}),
              detail: column.id === current.sortColumnId ? arrow : undefined,
            };
          }),
        logSource: "data-table",
        logMessage: "Sort by failed",
      });
      if (!columnId) return;
      // The current column flips, as its header does; another one sorts the way its header click would.
      if (columnId === latest.current.sortColumnId) reverse();
      else latest.current.onHeaderClick(columnId);
    };
    return [
      { id: "sort-by", label: t("Sort by…"), onSelect: () => { void chooseColumn(); } },
      ...(sortColumnId
        ? [{ id: "sort-reverse", label: t("Reverse Sort"), onSelect: reverse }]
        : []),
      ...(sortColumnId && onClearSort
        ? [{ id: "sort-clear", label: t("Clear Sort"), onSelect: onClearSort }]
        : []),
      ...columnItems,
    ];
  }, [columnItems, dialog, enabled, language, onClearSort, sortColumnId, sortableColumns.length]);
}
