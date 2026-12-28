import { useMemo, useRef } from "react";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import type { ContextMenuItem } from "../../types/context-menu";
import { useOptionalDialog } from "../../ui/dialog";
import { logFailure } from "../../utils/log-failure";
import { useColumnDialog } from "./column-dialog";
import { columnMoveIndex } from "../ui/data-table/column-order";
import type { DataTableColumn } from "../ui";

const NO_ITEMS: readonly ContextMenuItem[] = [];

/**
 * The pane menu's column entries while the table is focused: "Move Column…" does a header drag from
 * the keyboard (a column, then the one it should follow), and "Reset Columns" puts the pane's own order back once the reader has changed it.
 */
export function useDataTableColumnMenuItems({
  enabled,
  columns,
  anchoredColumns,
  onColumnMove,
  customized,
  reset,
}: {
  enabled: boolean;
  columns: readonly DataTableColumn[];
  anchoredColumns: number;
  onColumnMove?: (columnId: string, toIndex: number) => void;
  customized: boolean;
  reset: () => void;
}): readonly ContextMenuItem[] {
  const dialog = useOptionalDialog();
  const choose = useColumnDialog(columns);
  const language = useAppLanguage();
  const latest = useRef({ columns, anchoredColumns, onColumnMove });
  latest.current = { columns, anchoredColumns, onColumnMove };
  const movable = !!onColumnMove && columns.length - anchoredColumns >= 2;

  return useMemo(() => {
    if (!enabled || !movable) return NO_ITEMS;
    const move = async () => {
      if (!dialog) return;
      const current = latest.current;
      const columnId = await choose(dialog, (name) => ({
        title: t("Move Column"),
        choices: current.columns.slice(current.anchoredColumns).filter((column) => !column.displayOnly).map((column) => ({
          id: column.id,
          label: name(column),
          translate: false,
          keywords: [column.label],
        })),
      }));
      const from = current.columns.findIndex((column) => column.id === columnId);
      if (!columnId || from < 0) return;
      // After the column it should follow: the one it follows now is chosen to begin with.
      const others = current.columns.filter((column) => column.id !== columnId);
      const start = Math.max(0, current.anchoredColumns - 1);
      const target = await choose(dialog, (name) => ({
        title: tf("Move {column}", { column: name(current.columns[from]!) }),
        selectedChoiceId: String(from),
        choices: [
          ...current.anchoredColumns === 0 ? [{ id: "0", label: t("First") }] : [],
          ...others.slice(start).flatMap((column, index) => column.displayOnly ? [] : [{
            id: String(start + index + 1),
            label: tf("After {column}", { column: name(column) }),
            translate: false,
            keywords: [column.label],
          }]),
        ],
      }));
      if (!target) return;
      // The numeric choice belongs to the original list. The table may now include an automatic Name column.
      const afterId = others[Number(target) - 1]?.id;
      const table = latest.current;
      const to = columnMoveIndex(table.columns, columnId, afterId, table.anchoredColumns);
      if (to !== null) table.onColumnMove?.(columnId, to);
    };
    return [
      ...dialog ? [{
        id: "move-column",
        label: t("Move Column…"),
        onSelect: () => move().catch(logFailure("data-table", "Move Column failed")),
      }] : [],
      ...customized ? [{ id: "reset-columns", label: t("Reset Columns"), onSelect: reset }] : [],
    ];
  }, [choose, customized, dialog, enabled, language, movable, reset]);
}
