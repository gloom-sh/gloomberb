import { useId, useRef } from "react";
import { t } from "../../i18n";
import { useOptionalDialog } from "../../ui/dialog";
import { usePaneMenuItems } from "../layout/pane/footer";
import { useColumnDialog } from "./column-dialog";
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
  const choose = useColumnDialog(columns);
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
      // An automatic column can appear or disappear. Keep a filter typed under the opening headers useful.
      const labels = new Map(current.columns.map((column) => [column.id, column.label]));
      const columnId = await choose(dialog, (name, headers) => ({
        title: t("Sort by"),
        selectedChoiceId: current.sortColumnId ?? undefined,
        choices: headers
          .filter((column) => column.label.trim().length > 0)
          .map((column) => ({
            id: column.id,
            label: name(column),
            translate: false,
            keywords: [labels.get(column.id) ?? column.label, column.label],
            detail: column.id === current.sortColumnId ? arrow : undefined,
          })),
      }));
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
  }, [choose, columnItems, dialog, enabled, onClearSort, sortColumnId, sortableColumns.length]);
}
