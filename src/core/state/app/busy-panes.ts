import { detachPaneToFrame, floatAtRect, insertAtRootEdge, isPaneInLayout, removePane } from "../../../layout/pane-manager";
import { findPaneInstance, type LayoutConfig, type SavedLayout } from "../../../types/config";
import { withFocusedPane } from "./layout";
import type { AppAction, AppState } from "./types";

/**
 * A pane at work (`AppState.busyPaneIds`: an Ask Gloom answer still coming
 * in) is not left behind when another layout takes the screen. Left behind,
 * it would unmount, and its session (`usePaneSession`) would be released with
 * the work in it: the answer stopped, its pending tool calls with it. So it
 * goes along, the way a window follows the person holding it: from the layout
 * it was in to the one on screen now, keeping its conversation, draft and
 * selection, and stays there once the work is done. It moves rather than
 * being copied, so an idle window never piles up in every layout it passed.
 *
 * Only a change that puts another layout on screen takes it along (a switch,
 * a new, deleted, copied or pulled layout, undo and redo, a whole config
 * replaced, another of a desktop window's tabs shown from another window). An
 * edit of the layout on screen (`UPDATE_LAYOUT`) does not: that is how a pane
 * is closed, and closing it still ends its work. A pane popped out into a
 * desktop window of its own goes along popped out in that window's copy, and
 * the desktop app keeps the window (`keepBusyPopOuts` in
 * `renderers/desktop/window-layouts.ts`).
 */

/**
 * Where `action` leaves the layout that was on screen when it puts another
 * one there: its index in the new `layouts`, or null when it is gone or is
 * still the one on screen with other content (undo, redo, a pulled revision).
 * Undefined for an action that never puts another layout on screen.
 */
function outgoingLayoutIndex(before: AppState, action: AppAction, after: AppState): number | null | undefined {
  const active = before.config.activeLayoutIndex;
  switch (action.type) {
    case "SWITCH_LAYOUT":
    case "NEW_LAYOUT":
    case "INSTALL_LAYOUT_COPY":
    case "DUPLICATE_LAYOUT":
    case "MOVE_PANE_TO_NEW_LAYOUT":
      return active;
    case "MOVE_PANE_BACK":
      // Removed only when the pane that left emptied it, and then nothing else was in it.
      return after.config.layouts.length === before.config.layouts.length ? active : null;
    case "UNDO_LAYOUT":
    case "REDO_LAYOUT":
    case "REPLACE_LAYOUT_CONTENT":
    case "DELETE_LAYOUT":
      return null;
    case "SET_CONFIG": {
      const id = before.config.layouts[active]?.id;
      const index = id ? after.config.layouts.findIndex((entry) => entry.id === id) : -1;
      return index >= 0 ? index : null;
    }
    case "HYDRATE_DESKTOP_SNAPSHOT": {
      // The desktop app showed another of this window's tabs: a pane on it was
      // focused from another window. A tab no longer among this window's went
      // to another window with its panes, and a pane is never in two windows.
      const id = before.config.layouts[active]?.id;
      if (!id || after.config.layouts[after.config.activeLayoutIndex]?.id === id) return undefined;
      const index = after.config.layouts.findIndex((entry) => entry.id === id);
      return index >= 0 ? index : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * `into` with the pane of `from` added in front: a floating window at the
 * rect it has, a docked pane where it last floated, or along the right edge
 * if it never floated. A pane popped out into a desktop window of its own
 * stays popped out: only that window runs it, and this is its copy.
 */
function carryPane(from: LayoutConfig, into: LayoutConfig, paneId: string): LayoutConfig | null {
  const instance = findPaneInstance(from, paneId);
  if (!instance) return null;
  // The instance that was on screen wins over one of the same id the layout keeps unplaced.
  const withInstance: LayoutConfig = {
    ...into,
    instances: [...into.instances.filter((entry) => entry.instanceId !== paneId), instance],
  };
  const popOut = from.detached.find((entry) => entry.instanceId === paneId);
  if (popOut) return detachPaneToFrame(withInstance, paneId, popOut);
  const rect = from.floating.find((entry) => entry.instanceId === paneId) ?? instance.placementMemory?.floating;
  return rect
    ? floatAtRect(withInstance, paneId, { x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    : insertAtRootEdge(withInstance, paneId, "right");
}

/** The saved layout without the panes that went along, so they are in one layout only. */
function withoutPanes(saved: SavedLayout, paneIds: readonly string[]): SavedLayout {
  const present = paneIds.filter((paneId) => !!findPaneInstance(saved.layout, paneId));
  if (present.length === 0) return saved;
  const layout = present.reduce((current, paneId) => removePane(current, paneId), saved.layout);
  const paneState = saved.paneState
    ? Object.fromEntries(Object.entries(saved.paneState).filter(([paneId]) => !present.includes(paneId)))
    : undefined;
  return {
    ...saved,
    layout,
    ...(paneState ? { paneState } : {}),
    ...(saved.focusedPaneId && present.includes(saved.focusedPaneId) ? { focusedPaneId: null } : {}),
  };
}

/**
 * `after`, the state `action` made from `before`, with every pane at work
 * that was on screen before and is not now taken along to the layout on
 * screen. Its pane state goes with it, and the keyboard stays on it if it had
 * it.
 */
export function keepBusyPanes(before: AppState, after: AppState, action: AppAction): AppState {
  const busy = before.busyPaneIds;
  if (!busy || busy.size === 0 || after.config.layout === before.config.layout) return after;
  const outgoing = outgoingLayoutIndex(before, action, after);
  if (outgoing === undefined) return after;

  const from = before.config.layout;
  let layout = after.config.layout;
  const carried: string[] = [];
  for (const paneId of busy) {
    if (!isPaneInLayout(from, paneId) || isPaneInLayout(layout, paneId)) continue;
    const next = carryPane(from, layout, paneId);
    if (!next) continue;
    layout = next;
    carried.push(paneId);
  }
  if (carried.length === 0) return after;

  const layouts = outgoing === null || outgoing === after.config.activeLayoutIndex
    ? after.config.layouts
    : after.config.layouts.map((saved, index) => (index === outgoing ? withoutPanes(saved, carried) : saved));
  const paneState = { ...after.paneState };
  for (const paneId of carried) {
    const live = before.paneState[paneId];
    if (live) paneState[paneId] = live;
  }
  const focusedPaneId = before.focusedPaneId && carried.includes(before.focusedPaneId)
    ? before.focusedPaneId
    : after.focusedPaneId;
  return withFocusedPane(after, { ...after.config, layout, layouts }, { paneState, focusedPaneId });
}
