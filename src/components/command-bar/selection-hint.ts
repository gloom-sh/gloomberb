import type { DialogKeyHint } from "../ui/frame";
import type { ResultItem } from "./list/model";

/** Enter changes the focused pane; Shift+Enter opens a new one. */
const ENTER_HERE_HINTS: DialogKeyHint[] = [
  { key: "Enter", label: "here" },
  { key: "Shift+Enter", label: "new pane" },
];

/** The keys the open prompt names for the selected row, or null where there is nothing to tell apart. */
export function resolveSelectionKeyHints(
  item: ResultItem | null | undefined,
  enterChangesFocusedPane: boolean,
): DialogKeyHint[] | null {
  if (!item || item.disabled || !item.secondaryAction || !enterChangesFocusedPane) return null;
  return ENTER_HERE_HINTS;
}
