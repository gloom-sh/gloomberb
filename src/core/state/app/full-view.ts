import { findPaneInstance } from "../../../types/config";
import type { AppAction, AppState } from "./types";

/**
 * A full view (`AppState.activeFullViewId`) has the window until something
 * puts a layout back on it: a layout chosen, made or removed, or a pane of
 * the active layout opened or focused, which is how every command that shows
 * a pane ends. The layout is then on screen with that pane, rather than
 * changed where nobody sees it.
 */
export function reduceFullView(before: AppState, after: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "OPEN_FULL_VIEW":
      return after.activeFullViewId === action.id ? after : { ...after, activeFullViewId: action.id };
    case "CLOSE_FULL_VIEW":
      return after.activeFullViewId ? { ...after, activeFullViewId: null } : after;
    default:
      break;
  }
  if (!before.activeFullViewId) return after;
  switch (action.type) {
    case "SWITCH_LAYOUT":
    case "NEW_LAYOUT":
    case "INSTALL_LAYOUT_COPY":
    case "DUPLICATE_LAYOUT":
    case "DELETE_LAYOUT":
    case "MOVE_PANE_TO_NEW_LAYOUT":
    case "MOVE_PANE_BACK":
      return { ...after, activeFullViewId: null };
    case "FOCUS_PANE":
      // The full view's own pane is in no layout: focusing it changes nothing a layout keeps.
      return findPaneInstance(before.config.layout, action.paneId) ? { ...after, activeFullViewId: null } : before;
    case "UPDATE_LAYOUT":
      return action.focusedPaneId ? { ...after, activeFullViewId: null } : after;
    default:
      return after;
  }
}
