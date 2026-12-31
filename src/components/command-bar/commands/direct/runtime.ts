import type { SearchTarget } from "../../routes/ticker-search/target";
import { useCallback, useContext, type MutableRefObject } from "react";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { PinTickerOptions } from "../../../../types/plugin";
import type { HostPinTickerOptions } from "../../../../plugins/registry/host-actions";
import { AppContext, useAppGetState } from "../../../../state/app/context";
import { normalizeTickerInput } from "../../../../tickers/search";
import { useRendererHost } from "../../../../ui";
import type { Command } from "../registry";
import { SECURITY_DESCRIPTION_SEARCH, type CollectionCommandId } from "../../helpers";
import { runDirectCommandAction } from "./index";
import type { OpenInlineConfirm } from "../../routing/confirm";
import type { CommandBarEnvironment } from "../../surface/environment";
import { resolveTickerInput, type SharedWorkflowDeps } from "../../workflow/ops";
import type { CommandBarRoute } from "../../workflow/types";
import { logFailure } from "../../../../utils/log-failure";
import { tf } from "../../../../i18n";
import { useToastHost } from "../../../../ui/toast";

interface UseCommandBarDirectCommandRuntimeOptions {
  env: CommandBarEnvironment;
  buildSharedWorkflowDeps: () => SharedWorkflowDeps;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  executeCollectionCommand: (
    commandId: CollectionCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
  ) => Promise<void>;
  focusTicker: (symbol: string, options?: HostPinTickerOptions) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error" }) => void;
  onCheckForUpdates?: () => void | Promise<void>;
  /** Settings' Run Setup Again; absent where setup cannot run. */
  onRunSetupAgain?: () => Promise<void>;
  openBuiltInWorkflow: (actionId: string) => void;
  openInlineConfirm: OpenInlineConfirm;
  openModeRoute: (screen: "ticker-search" | "layout", initialQuery?: string, payload?: Record<string, unknown>) => void;
  openPaneSettings: (paneId: string | null) => void;
  pluginRegistry: PluginRegistry;
  pushRoute: (route: CommandBarRoute) => void;
  quitApp: () => void;
  rootThemeBaseIdRef: MutableRefObject<string | null>;
  setRootQuery: (query: string) => void;
}

/** DES with a ticker typed (`DES SOL-USD`), once Enter has run it. */
export async function openTypedDescription<T>(steps: {
  resolve: () => Promise<T | null>;
  close: () => void;
  progress: () => () => void;
  open: (ticker: T) => void;
  search: () => void;
}): Promise<void> {
  const done = steps.progress();
  steps.close();
  let resolved: T | null;
  try {
    resolved = await steps.resolve();
  } catch (error) {
    logFailure("command-bar.des", "Resolve a typed DES ticker failed")(error);
    resolved = null;
  } finally {
    done();
  }
  if (resolved) steps.open(resolved);
  else steps.search();
}

export function useCommandBarDirectCommandRuntime({
  env,
  buildSharedWorkflowDeps,
  closeAll,
  executeCollectionCommand,
  focusTicker,
  notify,
  onCheckForUpdates,
  onRunSetupAgain,
  openBuiltInWorkflow,
  openInlineConfirm,
  openModeRoute,
  openPaneSettings,
  pluginRegistry,
  pushRoute,
  quitApp,
  rootThemeBaseIdRef,
  setRootQuery,
}: UseCommandBarDirectCommandRuntimeOptions) {
  const { activeCollectionId, activeTickerSymbol, dispatch, persistConfig, themePickerRef } = env;
  // A confirm it opens (Reset All Data) runs after the bar closed.
  const getState = useAppGetState();
  const store = useContext(AppContext);
  const rendererHost = useRendererHost();
  const toast = useToastHost();
  const runSecurityDescriptionShortcut = useCallback(async (query?: string, options?: Pick<PinTickerOptions, "forceNewPane" | "tabId">, searchTarget?: SearchTarget) => {
    const trimmed = query?.trim() || "";
    if (!trimmed) {
      const inferred = normalizeTickerInput(activeTickerSymbol, query);
      if (inferred) {
        focusTicker(inferred, { ...options, savedRow: true });
        closeAll({ revertThemePreview: false });
        return;
      }
      openModeRoute("ticker-search", "", SECURITY_DESCRIPTION_SEARCH);
      return;
    }

    // DES closes while resolving. A later opening, even if dismissed again, owns the bar.
    let expired = false;
    let unsubscribe: (() => void) | undefined;
    await openTypedDescription({
      resolve: () => resolveTickerInput(
        trimmed,
        activeTickerSymbol,
        activeCollectionId,
        buildSharedWorkflowDeps(),
        { preserveListingKey: true, includeNameCollisionHint: true },
      ),
      close: () => {
        closeAll({ revertThemePreview: false });
        if (searchTarget && store && "subscribe" in store) {
          unsubscribe = store.subscribe(() => {
            if (getState().commandBarOpen || getState().config.language !== "zh-CN") expired = true;
          });
        }
      },
      progress: () => {
        const toastId = toast.info(tf("Resolving {ticker}…", { ticker: trimmed }), { duration: 0 });
        return () => { if (toastId != null) toast.dismiss(toastId); };
      },
      open: (resolvedTicker) => {
        if (expired) return;
        focusTicker(resolvedTicker.symbol, {
          ...options,
          savedRow: true,
          instrument: resolvedTicker.instrument,
          listing: resolvedTicker.listing,
        });
        if (resolvedTicker.nameCollisionHint) notify(resolvedTicker.nameCollisionHint, { type: "info" });
      },
      // The bar has gone, so its ticker search opens it again, unless it was opened since for something else.
      search: () => {
        if (expired || getState().commandBarOpen) return;
        const payload = searchTarget ? { ...SECURITY_DESCRIPTION_SEARCH, searchTarget } : SECURITY_DESCRIPTION_SEARCH;
        dispatch({ type: "SET_COMMAND_BAR", open: true, query: "", launch: { kind: "ticker-search", query: trimmed, payload } });
      },
    }).finally(() => unsubscribe?.());
  }, [
    store,
    activeCollectionId,
    activeTickerSymbol,
    buildSharedWorkflowDeps,
    closeAll,
    dispatch,
    focusTicker,
    getState,
    notify,
    openModeRoute,
    toast,
  ]);

  const runDirectCommand = useCallback((command: Command, arg: string) => {
    runDirectCommandAction({
      activeCollectionId,
      activeTickerSymbol,
      arg,
      cancelThemePreview: () => themePickerRef.current?.cancelPreview(),
      closeAll,
      command,
      controlWindow: (action) => {
        void rendererHost.controlWindow?.(action);
      },
      dispatch,
      executeCollectionCommand,
      getState,
      notify,
      onCheckForUpdates,
      onRunSetupAgain,
      openBuiltInWorkflow,
      openInDesktopApp: rendererHost.openInDesktopApp,
      openInlineConfirm,
      openModeRoute,
      openPaneSettings,
      persistConfig,
      pluginRegistry,
      pushRoute,
      quitApp,
      runSecurityDescriptionShortcut,
      setRootQuery,
      setRootThemeBaseId: (themeId) => {
        rootThemeBaseIdRef.current = themeId;
      },
    });
  }, [
    activeCollectionId,
    activeTickerSymbol,
    closeAll,
    dispatch,
    executeCollectionCommand,
    getState,
    notify,
    onCheckForUpdates,
    onRunSetupAgain,
    openBuiltInWorkflow,
    openInlineConfirm,
    openModeRoute,
    openPaneSettings,
    persistConfig,
    pluginRegistry,
    pushRoute,
    quitApp,
    rendererHost,
    rootThemeBaseIdRef,
    runSecurityDescriptionShortcut,
    setRootQuery,
    themePickerRef,
  ]);

  return {
    runDirectCommand,
    runSecurityDescriptionShortcut,
  };
}
