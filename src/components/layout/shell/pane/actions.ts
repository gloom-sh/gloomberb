import { useCallback, useState } from "react";
import type { DesktopWindowBridge } from "../../../../types/desktop-window";
import {
  applyDrop,
  floatPane,
  isPaneInLayout,
  removeFloatingPanes,
  removePane,
  tidyWindows,
  type ResolvedPane,
} from "../../../../layout/pane-manager";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { LayoutConfig } from "../../../../types/config";
import { isPaneLockedInLayout } from "../../../../pane-settings";
import type { RendererHost } from "../../../../ui";
import { capturePaneScreenshotPngBase64 } from "../../../../utils/dom-screenshot";
import { fireAndForget } from "../../../../utils/fire-and-forget";
import { createOneShots } from "../../../../utils/one-shot";
import { localizedUiError } from "../../../../utils/ui-error-text";
import {
  exportPaneTableCsv,
  hasPaneTableExporter,
} from "../../../../state/pane-table-export-registry";
import { getDesktopWindows } from "../../../../state/desktop-windows";
import { getTopFloatingPaneId } from "../../../../core/state/app/layout";
import { paneHoldsUnsentWork } from "../../../../state/pane-unsent-work";
import { adjacentStackTabId } from "../../pane/cycle-order";
import { closedPaneNotice } from "../../pane/closed-notice";
import { zhOnlyText } from "../../../../i18n/scoped-display";

/** Copies the pane's picture. A renderer with no image clipboard is refused in English; what shows it translates it. */
export async function copyPanePicture(rendererHost: Pick<RendererHost, "copyPngImage">, paneId: string): Promise<void> {
  if (!rendererHost.copyPngImage) throw new Error("Image clipboard is unavailable.");
  const screenshot = await capturePaneScreenshotPngBase64(paneId);
  await rendererHost.copyPngImage(screenshot.pngBase64);
}

function notifyPaneLocked(pluginRegistry: PluginRegistry): void {
  pluginRegistry.notify({ body: zhOnlyText("Pane is locked. Unlock it in pane settings."), type: "info" });
}

function removedFocusRestoreOptions(
  layout: LayoutConfig,
  currentFocusedPaneId: string | null,
  paneId: string | null,
): { focusedPaneId: string } | undefined {
  if (currentFocusedPaneId && isPaneInLayout(layout, currentFocusedPaneId)) return undefined;
  return paneId && isPaneInLayout(layout, paneId) ? { focusedPaneId: paneId } : undefined;
}

interface UseShellPaneActionsOptions {
  closePaneMenu: () => void;
  contentHeight: number;
  desktopWindowBridge?: DesktopWindowBridge;
  focusedPaneId: string | null;
  focusPane: (paneId: string) => void;
  getPaneTitle: (pane: ResolvedPane) => string;
  nativePaneChrome: boolean;
  paneMap: Map<string, ResolvedPane>;
  persistLayout: (nextLayout: LayoutConfig, options?: { pushHistory?: boolean; focusedPaneId?: string | null }) => void;
  previousFocusedPaneId: string | null;
  pluginRegistry: PluginRegistry;
  rendererHost: RendererHost;
  visibleLayout: LayoutConfig;
  width: number;
}

export function useShellPaneActions({
  closePaneMenu,
  contentHeight,
  desktopWindowBridge,
  focusedPaneId,
  focusPane,
  getPaneTitle,
  nativePaneChrome,
  paneMap,
  persistLayout,
  previousFocusedPaneId,
  pluginRegistry,
  rendererHost,
  visibleLayout,
  width,
}: UseShellPaneActionsOptions) {
  // Actions with a side effect outside the layout (the clipboard, a file, a new
  // window) refuse a second trigger while one runs and for a moment after, from
  // a held key, a native menu accelerator or a double press alike.
  const [shots] = useState(createOneShots);
  const openPaneSettings = useCallback((paneId: string) => {
    pluginRegistry.openPaneSettings(paneId);
    closePaneMenu();
  }, [closePaneMenu, pluginRegistry]);

  const copyPaneScreenshot = useCallback(async (paneId: string) => {
    closePaneMenu();
    const shot = shots.get("copy-screenshot");
    if (shot.refuses()) return;
    shot.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await copyPanePicture(rendererHost, paneId);
      pluginRegistry.notify({ body: zhOnlyText("Pane screenshot copied"), type: "success" });
    } catch (error) {
      const message = error instanceof Error ? localizedUiError(error.message) : zhOnlyText("Could not copy pane screenshot.");
      pluginRegistry.notify({ body: message, type: "error" });
    } finally {
      shot.end();
    }
  }, [closePaneMenu, pluginRegistry, rendererHost, shots]);

  const canExportPaneCsv = useCallback((paneId: string) => {
    const pane = paneMap.get(paneId);
    return pane?.def.tableExport === true && hasPaneTableExporter(paneId);
  }, [paneMap]);

  const exportPaneCsv = useCallback(async (paneId: string) => {
    closePaneMenu();
    const pane = paneMap.get(paneId);
    if (!pane) return;
    const shot = shots.get("export-csv");
    if (shot.refuses()) return;
    shot.start();
    try {
      await exportPaneTableCsv(
        paneId,
        pane.instance.title ?? pane.def.name,
        pluginRegistry.notify,
      );
    } finally {
      shot.end();
    }
  }, [closePaneMenu, paneMap, pluginRegistry, shots]);

  const exportFocusedPaneCsv = useCallback(() => {
    if (!focusedPaneId || !canExportPaneCsv(focusedPaneId)) return false;
    void exportPaneCsv(focusedPaneId);
    return true;
  }, [canExportPaneCsv, exportPaneCsv, focusedPaneId]);

  /** Closes a pane, leaving a short notice that puts it back where it was. */
  const closePane = useCallback((paneId: string, { focusNextFloating = false }: { focusNextFloating?: boolean } = {}) => {
    const pane = paneMap.get(paneId);
    const nextLayout = removePane(visibleLayout, paneId);
    const nextFloatingPaneId = focusNextFloating ? getTopFloatingPaneId(nextLayout) : null;
    persistLayout(nextLayout, nextFloatingPaneId
      ? { focusedPaneId: nextFloatingPaneId }
      : removedFocusRestoreOptions(nextLayout, focusedPaneId, previousFocusedPaneId));
    if (pane) pluginRegistry.notify(closedPaneNotice(getPaneTitle(pane), () => persistLayout(visibleLayout, { focusedPaneId: paneId })));
  }, [focusedPaneId, getPaneTitle, paneMap, persistLayout, pluginRegistry, previousFocusedPaneId, visibleLayout]);

  const closeFocusedPane = useCallback(({ focusNextFloating = false }: { focusNextFloating?: boolean } = {}) => {
    if (!focusedPaneId || !isPaneInLayout(visibleLayout, focusedPaneId)) return false;
    if (isPaneLockedInLayout(visibleLayout, focusedPaneId)) {
      notifyPaneLocked(pluginRegistry);
      // Handled, so the keypress never reaches the host's own close shortcut.
      return true;
    }
    closePane(focusedPaneId, { focusNextFloating });
    return true;
  }, [closePane, focusedPaneId, pluginRegistry, visibleLayout]);

  /**
   * Esc Esc closes the focused pane, as Ctrl+W does, except one holding work an Esc must not throw away
   * (a draft not sent, an answer coming in): then the Esc goes on to the pane.
   */
  const closeFocusedPaneOnEscape = useCallback(() => {
    if (paneHoldsUnsentWork(focusedPaneId)) return false;
    return closeFocusedPane({ focusNextFloating: true });
  }, [closeFocusedPane, focusedPaneId]);

  /**
   * One Esc closes the focused floating window, unless it is locked or holds unsent work (then the Esc
   * goes on, with no notice: a stray Esc is not a close request).
   */
  const closeFocusedFloatingPane = useCallback(() => {
    if (!focusedPaneId || !visibleLayout.floating.some((entry) => entry.instanceId === focusedPaneId)) return false;
    if (isPaneLockedInLayout(visibleLayout, focusedPaneId)) return false;
    return closeFocusedPaneOnEscape();
  }, [closeFocusedPaneOnEscape, focusedPaneId, visibleLayout]);

  /** Shows and focuses the next or previous tab of the focused pane's stack; false when it is in none. */
  const showAdjacentStackTab = useCallback((direction: 1 | -1) => {
    const next = adjacentStackTabId(visibleLayout, focusedPaneId, direction);
    if (!next) return false;
    focusPane(next);
    return true;
  }, [focusPane, focusedPaneId, visibleLayout]);

  const closeAllFloatingPanes = useCallback(() => {
    if (visibleLayout.floating.length === 0) return false;
    const lockedIds = new Set(visibleLayout.floating
      .map((entry) => entry.instanceId)
      .filter((instanceId) => isPaneLockedInLayout(visibleLayout, instanceId)));
    if (lockedIds.size === visibleLayout.floating.length) {
      notifyPaneLocked(pluginRegistry);
      return true;
    }
    const nextLayout = removeFloatingPanes(visibleLayout, { keepInstanceIds: lockedIds });
    persistLayout(nextLayout, removedFocusRestoreOptions(nextLayout, focusedPaneId, previousFocusedPaneId));
    pluginRegistry.notify(closedPaneNotice({ count: visibleLayout.floating.length - lockedIds.size },
      () => persistLayout(visibleLayout, { focusedPaneId })));
    return true;
  }, [focusedPaneId, persistLayout, pluginRegistry, previousFocusedPaneId, visibleLayout]);

  const copyFocusedPaneScreenshot = useCallback(() => {
    if (!focusedPaneId || !nativePaneChrome || !rendererHost.copyPngImage) return false;
    if (!paneMap.has(focusedPaneId)) return false;
    void copyPaneScreenshot(focusedPaneId);
    return true;
  }, [copyPaneScreenshot, focusedPaneId, nativePaneChrome, paneMap, rendererHost.copyPngImage]);

  const openFocusedPaneSettings = useCallback(() => {
    if (!focusedPaneId || !pluginRegistry.hasPaneSettings(focusedPaneId)) return false;
    openPaneSettings(focusedPaneId);
    return true;
  }, [focusedPaneId, openPaneSettings, pluginRegistry]);

  const toggleFocusedPaneFloating = useCallback(() => {
    if (!focusedPaneId) return false;
    const pane = paneMap.get(focusedPaneId);
    if (!pane) return false;
    const nextLayout = pane.floating
      ? applyDrop(visibleLayout, pane.instance.instanceId, { kind: "frame", edge: "right" })
      : floatPane(visibleLayout, pane.instance.instanceId, width, contentHeight, pane.def);
    persistLayout(nextLayout);
    focusPane(pane.instance.instanceId);
    return true;
  }, [contentHeight, focusPane, focusedPaneId, paneMap, persistLayout, visibleLayout, width]);

  const popOutFocusedPane = useCallback(() => {
    if (!focusedPaneId || desktopWindowBridge?.kind !== "main" || !desktopWindowBridge.popOutPane) return false;
    // Only the main window pops panes out.
    const windows = getDesktopWindows();
    if (windows && windows.windowId !== "main") return false;
    if (!isPaneInLayout(visibleLayout, focusedPaneId)) return false;
    const shot = shots.get("pop-out");
    if (shot.refuses()) return true;
    shot.start();
    const request = desktopWindowBridge.popOutPane(focusedPaneId);
    fireAndForget(request, "desktop.popOutPane");
    void Promise.resolve(request).then(() => undefined, () => {
      // Intentional ignore: fireAndForget above reports this request's failure; this only waits for it to settle.
      return undefined;
    }).finally(() => shot.end());
    return true;
  }, [desktopWindowBridge, focusedPaneId, shots, visibleLayout]);

  const gridlockVisiblePanes = useCallback(() => {
    tidyWindows({
      layout: visibleLayout,
      size: { width, height: contentHeight },
      paneTypes: pluginRegistry.panes,
      apply: persistLayout,
      notify: pluginRegistry.notify,
      // Back through the shell's save, which puts hidden panes back too.
      onRevert: () => persistLayout(visibleLayout),
    });
    return true;
  }, [contentHeight, persistLayout, pluginRegistry, visibleLayout, width]);

  return {
    canExportPaneCsv,
    closeAllFloatingPanes,
    closeFocusedFloatingPane,
    closeFocusedPane,
    closeFocusedPaneOnEscape,
    copyFocusedPaneScreenshot,
    copyPaneScreenshot,
    exportFocusedPaneCsv,
    exportPaneCsv,
    gridlockVisiblePanes,
    closePane,
    openFocusedPaneSettings,
    openPaneSettings,
    popOutFocusedPane,
    showAdjacentStackTab,
    toggleFocusedPaneFloating,
  };
}
