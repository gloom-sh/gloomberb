import { useCallback, useRef } from "react";
import { useFocusOwningPane } from "../../../state/app/context";
import type { DataTableProps, DataTableVisibleRange } from "./types";
import { resolveDataTableVisibleRange, sameVisibleRange } from "./visible-range";

/** Focuses the pane that owns the table, as every click inside it does. */
export { useFocusOwningPane };

/** Reports the rows in view through `onVisibleRangeChange`, once per change of the range or of `visibleRangeKey`. */
export function useVisibleRangeEmitter({
  itemCount,
  visibleRangeKey,
  visibleRangeBuffer,
  onVisibleRangeChange,
}: Pick<DataTableProps<unknown>, "visibleRangeKey" | "visibleRangeBuffer" | "onVisibleRangeChange"> & {
  itemCount: number;
}) {
  const lastVisibleRangeRef = useRef<{
    key: string | number | undefined;
    range: DataTableVisibleRange;
  } | null>(null);
  return useCallback((measure: { rowSize: number; scrollOffset: number; viewportSize: number }) => {
    if (!onVisibleRangeChange) return;
    const range = resolveDataTableVisibleRange({ ...measure, itemCount, buffer: visibleRangeBuffer });
    const previous = lastVisibleRangeRef.current;
    if (
      previous !== null
      && previous.key === visibleRangeKey
      && sameVisibleRange(previous.range, range)
    ) return;
    lastVisibleRangeRef.current = { key: visibleRangeKey, range };
    onVisibleRangeChange(range);
  }, [itemCount, onVisibleRangeChange, visibleRangeBuffer, visibleRangeKey]);
}
