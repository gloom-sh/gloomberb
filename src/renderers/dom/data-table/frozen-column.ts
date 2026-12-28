import { useLayoutEffect, useRef, useState } from "react";

/**
 * Fit partially covered cells into their remaining area, retaining text ellipses. `reachPx` is how far a cell's box
 * runs on past its column, where it does.
 */
export function useFrozenColumnInsets(
  frozen: boolean,
  scrollLeft: number,
  viewportWidth: number,
  columns: unknown,
  gap: number,
  reachPx: (index: number) => number = noReach,
) {
  const ref = useRef<HTMLDivElement>(null);
  const [insets, setInsets] = useState<number[]>([]);
  // Unscrolled, no column is under the frozen one and every inset is 0: a resize measures nothing.
  const enabled = frozen && scrollLeft > 0;
  useLayoutEffect(() => {
    const cells = ref.current?.children;
    if (!enabled || !cells?.length) {
      // Most tables freeze nothing: leave their rows' state alone, since a
      // state update from a layout effect costs every render a second commit.
      if (insets.length) setInsets([]);
      return;
    }
    const frozenEnd = cells[0]!.getBoundingClientRect().right - reachPx(0) + gap;
    const next = Array.from(cells).map((cell, index) => {
      if (index === 0) return 0;
      const rect = cell.getBoundingClientRect();
      return Math.min(rect.width - reachPx(index), Math.max(0, frozenEnd - rect.left));
    });
    setInsets((current) => current.length === next.length && current.every((value, index) => value === next[index]) ? current : next);
  }, [columns, enabled, gap, scrollLeft, viewportWidth]);
  return { ref, insets };
}

function noReach(): number {
  return 0;
}
