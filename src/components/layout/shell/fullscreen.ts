import { isPaneInLayout } from "../../../layout/pane-manager";
import { cloneLayout, type LayoutConfig } from "../../../types/config";

export function resolvePaneFocusSourceLayout(
  layout: LayoutConfig,
  paneId: string | null,
): LayoutConfig | null {
  if (!paneId || !isPaneInLayout(layout, paneId)) return null;
  return cloneLayout(layout);
}

/**
 * The layout fullscreen draws: its snapshot's arrangement, taken when the pane
 * went fullscreen, with each pane as the live layout has it now. A pane changed
 * in place while it fills the screen (`SEAS ^HSI` moved to ^GSPC, its
 * lookback set) shows the change: its title, ticker, params and settings are
 * the live ones. A pane the live layout no longer holds keeps its snapshot.
 */
export function withLivePanes(snapshot: LayoutConfig, live: LayoutConfig): LayoutConfig {
  const current = new Map(live.instances.map((instance) => [instance.instanceId, instance]));
  let changed = false;
  const instances = snapshot.instances.map((instance) => {
    const next = current.get(instance.instanceId);
    if (!next || next === instance) return instance;
    changed = true;
    return next;
  });
  return changed ? { ...snapshot, instances } : snapshot;
}

/** Whether a pane keeps its layer, given the pane filling the screen (null when none does). */
export function keepsPaneLayer(
  paneId: string,
  fullscreenPaneId: string | null,
  busyPaneIds: ReadonlySet<string> | undefined,
): boolean {
  return fullscreenPaneId === null || paneId === fullscreenPaneId || !!busyPaneIds?.has(paneId);
}
