import { formatTickerListInput } from "./tickers/list";
import {
  cloneLayout,
  clonePaneSettings,
  findPaneInstance,
  type LayoutConfig,
  type PaneInstanceConfig,
} from "./types/config";

export function getPaneSettings(instance: PaneInstanceConfig | null | undefined): Record<string, unknown> {
  return clonePaneSettings(instance?.settings) ?? {};
}

export function updatePaneInstance(
  layout: LayoutConfig,
  paneId: string,
  updater: (instance: PaneInstanceConfig) => PaneInstanceConfig,
): LayoutConfig {
  const existing = findPaneInstance(layout, paneId);
  if (!existing) return layout;

  const nextLayout = cloneLayout(layout);
  const index = nextLayout.instances.findIndex((instance) => instance.instanceId === paneId);
  if (index < 0) return layout;

  nextLayout.instances[index] = updater(nextLayout.instances[index]!);
  return nextLayout;
}

export function updateTickerListPane(
  layout: LayoutConfig,
  targetId: string,
  options: {
    title?: string;
    symbols: readonly string[];
    primarySymbol?: string;
    settings?: Record<string, unknown>;
  },
): LayoutConfig {
  const symbols = [...options.symbols];
  return updatePaneInstance(layout, targetId, (instance) => ({
    ...instance,
    title: options.title ?? instance.title,
    ...(options.primarySymbol ? { binding: { kind: "fixed", symbol: options.primarySymbol } as const } : {}),
    settings: {
      ...(instance.settings ?? {}),
      symbols,
      symbolsText: formatTickerListInput(symbols),
      ...(options.settings ?? {}),
    },
  }));
}

export function setPaneSettings(
  layout: LayoutConfig,
  paneId: string,
  settings: Record<string, unknown> | undefined,
): LayoutConfig {
  return updatePaneInstance(layout, paneId, (instance) => ({
    ...instance,
    settings: clonePaneSettings(settings),
  }));
}

export function setPaneSetting(
  layout: LayoutConfig,
  paneId: string,
  key: string,
  value: unknown,
): LayoutConfig {
  const current = findPaneInstance(layout, paneId);
  if (!current || Object.is(current.settings?.[key], value)) return layout;
  return setPaneSettings(layout, paneId, {
    ...(current.settings ?? {}),
    [key]: value,
  });
}

export function deletePaneSetting(
  layout: LayoutConfig,
  paneId: string,
  key: string,
): LayoutConfig {
  const current = findPaneInstance(layout, paneId);
  if (!current?.settings || !(key in current.settings)) return layout;

  const nextSettings = { ...current.settings };
  delete nextSettings[key];
  return setPaneSettings(layout, paneId, Object.keys(nextSettings).length > 0 ? nextSettings : undefined);
}

/** Reserved settings key for the pane lock. */
export const PANE_LOCK_SETTING_KEY = "pane.locked";

export function isPaneLocked(instance: PaneInstanceConfig | null | undefined): boolean {
  return instance?.locked === true;
}

export function isPaneLockedInLayout(layout: LayoutConfig, paneId: string): boolean {
  return isPaneLocked(findPaneInstance(layout, paneId));
}

export function setPaneLocked(layout: LayoutConfig, paneId: string, locked: boolean): LayoutConfig {
  const current = findPaneInstance(layout, paneId);
  if (!current || isPaneLocked(current) === locked) return layout;
  return updatePaneInstance(layout, paneId, (instance) => ({
    ...instance,
    locked: locked ? true : undefined,
  }));
}
