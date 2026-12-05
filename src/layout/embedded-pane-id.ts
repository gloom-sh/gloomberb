import { removePaneInstances, type AppConfig, type LayoutConfig } from "../types/config";

/**
 * A pane drawn inside another (a chart in an Ask Gloom answer) is in no
 * layout: its instance exists only for the pane that reads it
 * (`state/app/embedded-pane-store.ts`). Its id says so, and no config that is
 * saved or handed to the app holds one.
 */

/** How an embedded pane's instance id starts. */
export const EMBEDDED_PANE_ID_PREFIX = "embed:";

function isEmbeddedPaneId(instanceId: string): boolean {
  return instanceId.startsWith(EMBEDDED_PANE_ID_PREFIX);
}

function withoutEmbeddedInstances(layout: LayoutConfig): LayoutConfig {
  const embedded = layout.instances.filter((instance) => isEmbeddedPaneId(instance.instanceId));
  return embedded.length > 0 ? removePaneInstances(layout, embedded.map((instance) => instance.instanceId)) : layout;
}

function withoutEmbeddedState<T>(paneState: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!paneState || !Object.keys(paneState).some(isEmbeddedPaneId)) return paneState;
  return Object.fromEntries(Object.entries(paneState).filter(([paneId]) => !isEmbeddedPaneId(paneId)));
}

/** The config without any embedded pane, in the layout on screen and in every saved one; the same object when it holds none. */
export function withoutEmbeddedPanes(config: AppConfig): AppConfig {
  const layout = withoutEmbeddedInstances(config.layout);
  let changed = layout !== config.layout;
  const layouts = config.layouts.map((saved) => {
    const savedLayout = withoutEmbeddedInstances(saved.layout);
    const paneState = withoutEmbeddedState(saved.paneState);
    if (savedLayout === saved.layout && paneState === saved.paneState) return saved;
    changed = true;
    return { ...saved, layout: savedLayout, ...(paneState ? { paneState } : {}) };
  });
  return changed ? { ...config, layout, layouts } : config;
}
