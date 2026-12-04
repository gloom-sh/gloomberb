import { isPaneInLayout } from "../../../layout/pane-manager";
import { cloneLayout, type LayoutConfig } from "../../../types/config";

export function resolvePaneFocusSourceLayout(
  layout: LayoutConfig,
  paneId: string | null,
): LayoutConfig | null {
  if (!paneId || !isPaneInLayout(layout, paneId)) return null;
  return cloneLayout(layout);
}

/** Whether a pane keeps its layer, given the pane filling the screen (null when none does). */
export function keepsPaneLayer(
  paneId: string,
  fullscreenPaneId: string | null,
  busyPaneIds: ReadonlySet<string> | undefined,
): boolean {
  return fullscreenPaneId === null || paneId === fullscreenPaneId || !!busyPaneIds?.has(paneId);
}
