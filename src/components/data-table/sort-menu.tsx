import { useId, useRef } from "react";
import { getLanguage, t } from "../../i18n";
import { useOptionalDialog } from "../../ui/dialog";
import { usePaneMenuItems } from "../layout/pane/footer";
import { choiceDialog } from "../ui/choice-dialog";
import type { DataTableColumn } from "../ui";
import type { ContextMenuItem } from "../../types/context-menu";

const NO_ITEMS: readonly ContextMenuItem[] = [];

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
  const registrationId = `data-table-sort:${useId()}`;
  const latest = useRef({ columns, sortColumnId, sortDirection, onHeaderClick, onSortChange });
  latest.current = { columns, sortColumnId, sortDirection, onHeaderClick, onSortChange };
  const reverse = () => {
    const current = latest.current;
    if (!current.sortColumnId) return;
    if (current.onSortChange) current.onSortChange(current.sortColumnId, current.sortDirection === "asc" ? "desc" : "asc");
    else current.onHeaderClick(current.sortColumnId);
  };
  const sortableColumns = columns.filter((column) => column.label.trim().length > 0);

  usePaneMenuItems(registrationId, () => {
    if (!enabled || !dialog || sortableColumns.length === 0) return columnItems.length > 0 ? [...columnItems] : null;
    const chooseColumn = async () => {
      const current = latest.current;
      const arrow = current.sortDirection === "asc" ? "▲" : "▼";
      const columnId = await choiceDialog(dialog, {
        title: t("Sort by"),
        selectedChoiceId: current.sortColumnId ?? undefined,
        choices: current.columns
          .filter((column) => column.label.trim().length > 0)
          .map((column) => {
            // A Chinese reader picks a column by the header it is drawn under, and still finds it by the English one.
            const header = getLanguage() === "zh-CN" ? column.displayLabel : undefined;
            return {
              id: column.id,
              label: header ?? column.label,
              ...(header ? { keywords: [column.label] } : {}),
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
      { id: "sort-by", label: "Sort by…", onSelect: () => { void chooseColumn(); } },
      ...(sortColumnId
        ? [{ id: "sort-reverse", label: "Reverse Sort", onSelect: reverse }]
        : []),
      ...(sortColumnId && onClearSort
        ? [{ id: "sort-clear", label: t("Clear Sort"), onSelect: onClearSort }]
        : []),
      ...columnItems,
    ];
  }, [columnItems, dialog, enabled, onClearSort, sortColumnId, sortableColumns.length]);
}
