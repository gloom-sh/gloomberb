import type { KeyEventLike } from "../../../../react/input";
import { matchesNavigationKey, type NavigationAction, type ResolvedKeybindings } from "../../../../app/keybindings";
import { isPlainKey } from "../../../../utils/keyboard";

export type ChartComposerShortcut =
  | "series"
  | "resolution"
  | "reload"
  | { type: "range"; index: number }
  | { type: "step-range" | "step-bars"; direction: -1 | 1 };

/**
 * The app's view keys step a chart: the view pair (`{` `}`) its bars finer or coarser, the
 * third-level pair (`(` `)`) its range shorter or longer, wherever the user has bound them.
 */
export const CHART_STEP_KEYS = {
  bars: ["prev-view", "next-view"],
  range: ["prev-subview", "next-subview"],
} as const satisfies Record<string, readonly [NavigationAction, NavigationAction]>;

export function resolveChartComposerShortcut(
  event: KeyEventLike,
  rangeCount: number,
  bindings: ResolvedKeybindings,
): ChartComposerShortcut | null {
  if (event.defaultPrevented || event.propagationStopped || event.targetEditable) return null;

  // `r` is the app-wide refresh key, so it reloads here too, and `t` is Trade
  // wherever a chart can trade: the resolution picker is [b]ars, the bar size.
  if (isPlainKey(event, "s")) return "series";
  if (isPlainKey(event, "r")) return "reload";
  if (isPlainKey(event, "b")) return "resolution";
  for (const [kind, [previous, next]] of [["step-bars", CHART_STEP_KEYS.bars], ["step-range", CHART_STEP_KEYS.range]] as const) {
    if (matchesNavigationKey(bindings, previous, event)) return { type: kind, direction: -1 };
    if (matchesNavigationKey(bindings, next, event)) return { type: kind, direction: 1 };
  }
  if (!isPlainKey(event, event.name ?? "")) return null;

  const rangeIndex = Number(event.name) - 1;
  return Number.isInteger(rangeIndex) && rangeIndex >= 0 && rangeIndex < rangeCount
    ? { type: "range", index: rangeIndex }
    : null;
}
