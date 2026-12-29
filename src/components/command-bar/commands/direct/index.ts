import { collectionDisplayName } from "../../../../i18n/workspace-names";
import type { Dispatch } from "react";
import {
  applyLanguagePreference,
  LANGUAGE_DISPLAY_NAMES,
  resolveLanguageCommandPreference,
  t,
  tf,
} from "../../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../../i18n/scoped-display";
import { exportConfig, importConfig, resetAllData } from "../../../../data/config/store";
import type { PluginRegistry } from "../../../../plugins/registry";
import {
  clearTransientThemePreview,
} from "../../../../theme/colors";
import { clampFontSize, MIN_FONT_SIZE_PX } from "../../../../theme/font-scale";
import { withMarketDirectionColors } from "../../../../theme/market-direction-colors";
import { themeKeysDirection } from "../../../../theme/themes";
import { getChosenThemeId, getEffectiveThemeId, type AppAction, type AppState } from "../../../../state/app/context";
import { openBrokerAddFlow } from "../../../../plugins/builtin/broker/broker-manager/add-request";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import { CHART_RENDERER_PREFERENCES } from "../../../chart/core/types";
import type { Command } from "../registry";
import type { AppConfig, BrokerInstanceConfig } from "../../../../types/config";
import { requestFeedbackDialog } from "../../../feedback-dialog";
import type { OpenInlineConfirm } from "../../routing/confirm";
import { HEADER_MARKET_SEARCH } from "../../../../core/state/app/command-bar-launch";
import { applyBaseCurrency, buildBaseCurrencyPickerRoute } from "../../routes/base-currency";
import {
  isRouteCommandId,
  routeCommandIdToScreen,
  type CollectionCommandId,
} from "../../helpers";
import { parseWindowModeCommandArg } from "../../layout-items";
import type { CommandBarRoute } from "../../workflow/types";
import { recordFunctionOpen } from "../../../../telemetry/usage-counts";
import { reportTelemetryConfig } from "../../../../telemetry/live-config";
import { NIGHTLY_CHANNEL_SUMMARY, withUpdateChannel } from "../../../../updater/channel";
import { isPrereleaseVersion } from "../../../../utils/semver";
import { VERSION } from "../../../../version";
import { getDesktopWindows } from "../../../../state/desktop-windows";
import { fireAndForget } from "../../../../utils/fire-and-forget";
import { DESKTOP_APP_DOWNLOAD_URL, desktopHandoff } from "../../../../app/desktop-handoff";
import { openUrl } from "../../../ui/external-link";
import { errorMessage } from "../../../../utils/errors";

type NotifyFn = (body: string, options?: { type?: "info" | "success" | "error" }) => void;

/** Long enough to answer the browser's own "Open Gloom?" question and see that nothing opened. */
const DESKTOP_HANDOFF_NOTICE_MS = 12_000;

function getDefaultConfigBackupPath(): string {
  const home = typeof process !== "undefined" ? process.env.HOME : undefined;
  return `${home || "~"}/gloomberb-config-backup.json`;
}

export function runDirectCommandAction(options: {
  command: Command;
  arg: string;
  activeCollectionId: string | null;
  activeTickerSymbol: string | null;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  /** The window's own minimize and maximize, as its title bar buttons run them. */
  controlWindow: (action: "minimize" | "toggle-maximize") => void;
  dispatch: Dispatch<AppAction>;
  executeCollectionCommand: (commandId: CollectionCommandId, rawInput?: string) => void;
  getState: () => AppState;
  notify: NotifyFn;
  onCheckForUpdates?: () => void | Promise<void>;
  /** Settings' Run Setup Again; absent where setup cannot run. */
  onRunSetupAgain?: () => Promise<void>;
  openBuiltInWorkflow: (actionId: string) => void;
  /** The web app's hand-off of a `gloomberb://` link to the system; absent everywhere else. */
  openInDesktopApp?: (link: string) => void;
  openInlineConfirm: OpenInlineConfirm;
  openModeRoute: (screen: "ticker-search" | "layout", initialQuery?: string, payload?: Record<string, unknown>) => void;
  openPaneSettings: (paneId: string | null) => void;
  pluginRegistry: PluginRegistry;
  persistConfig: (nextConfig: AppState["config"]) => void;
  pushRoute: (route: CommandBarRoute) => void;
  quitApp: () => void;
  runSecurityDescriptionShortcut: (query?: string) => void;
  setRootQuery: (query: string) => void;
  setRootThemeBaseId: (themeId: string | null) => void;
  cancelThemePreview: () => void;
}): void {
  const {
    activeCollectionId,
    activeTickerSymbol,
    arg,
    closeAll,
    command,
    controlWindow,
    dispatch,
    executeCollectionCommand,
    getState,
    notify,
    onCheckForUpdates,
    onRunSetupAgain,
    openBuiltInWorkflow,
    openInDesktopApp,
    openInlineConfirm,
    openModeRoute,
    openPaneSettings,
    persistConfig,
    pluginRegistry,
    pushRoute,
    quitApp,
    runSecurityDescriptionShortcut,
    setRootQuery,
    setRootThemeBaseId,
    cancelThemePreview,
  } = options;
  const state = getState();
  // DES is counted where the research pane opens (pinTicker, focusTicker).
  if (command.id !== "security-description") {
    recordFunctionOpen({ shortcut: command.prefix, externalPluginId: null });
  }

  switch (command.id) {
    case "help":
      closeAll({ revertThemePreview: false });
      pluginRegistry.showPane("help");
      return;
    case "send-feedback":
      closeAll({ revertThemePreview: false });
      requestFeedbackDialog();
      return;
    case "open-in-desktop-app": {
      closeAll({ revertThemePreview: false });
      const handoff = desktopHandoff(state);
      if (!handoff || !openInDesktopApp) return;
      openInDesktopApp(handoff.link);
      // A page cannot tell whether an app answered the link, so the way to the app is always beside it.
      pluginRegistry.notify({
        body: tf("Opening {symbol} in the desktop app. Not installed yet?", { symbol: handoff.ticker }),
        type: "info",
        duration: DESKTOP_HANDOFF_NOTICE_MS,
        action: { label: t("Download"), onClick: () => openUrl(DESKTOP_APP_DOWNLOAD_URL) },
      });
      return;
    }
    case "layout-marketplace":
      closeAll({ revertThemePreview: false });
      pluginRegistry.showPane("layout-marketplace");
      return;
    case "share-pane":
      closeAll({ revertThemePreview: false });
      pluginRegistry.sharePane(state.focusedPaneId ?? undefined);
      return;
    case "pane-settings":
      openPaneSettings(state.focusedPaneId);
      return;
    case "window-mode":
      closeAll({ revertThemePreview: false });
      pluginRegistry.openWindowMode(state.focusedPaneId ?? undefined, parseWindowModeCommandArg(arg) ?? "move");
      return;
    case "new-window":
      closeAll({ revertThemePreview: false });
      fireAndForget(getDesktopWindows()?.openWindow(), "desktop.openWindow");
      return;
    case "minimize-window":
    case "maximize-window":
      closeAll({ revertThemePreview: false });
      controlWindow(command.id === "minimize-window" ? "minimize" : "toggle-maximize");
      return;
    case "add-broker-account":
      // Profiles are added in the Brokers pane.
      closeAll({ revertThemePreview: false });
      openBrokerAddFlow(pluginRegistry);
      return;
    case "new-portfolio":
    case "new-watchlist":
    case "set-portfolio-position":
    case "disconnect-broker-account":
    case "delete-watchlist":
    case "delete-portfolio":
    case "reset-all-data":
      if (
        command.id === "new-portfolio"
        || command.id === "new-watchlist"
        || command.id === "set-portfolio-position"
      ) {
        openBuiltInWorkflow(command.id);
        return;
      }
      if (command.id === "disconnect-broker-account") {
        // "Interactive Brokers · Sign in" when the broker describes its profiles, else type and mode.
        const describeBrokerProfile = (registry: PluginRegistry, instance: BrokerInstanceConfig) => {
          const described = registry.getBrokerAdapter(instance.brokerType)?.describeInstance?.(instance);
          return described
            ? `${described.brokerName} · ${described.method}`
            : `${instance.brokerType.toUpperCase()} · ${instance.connectionMode || String(instance.config.connectionMode || "configured")}`;
        };
        const instances = state.config.brokerInstances.map((instance) => ({
          id: instance.id,
          label: instance.label,
          description: describeBrokerProfile(pluginRegistry, instance),
        }));
        if (instances.length === 0) return;
        pushRoute({
          kind: "picker",
          pickerId: "disconnect-broker",
          title: "Disconnect Broker Account",
          query: "",
          selectedIdx: 0,
          hoveredIdx: null,
          options: instances.map((instance) => ({
            id: instance.id,
            label: instance.label,
            detail: instance.description,
            description: instance.description,
          })),
        });
        return;
      }
      if (command.id === "delete-watchlist") {
        const pickerOptions = state.config.watchlists.map((watchlist) => {
          const label = collectionDisplayName(watchlist, state.config);
          const detail = `Delete watchlist "${label}"`;
          return { id: watchlist.id, label, detail, description: detail };
        });
        if (pickerOptions.length === 0) return;
        pushRoute({
          kind: "picker",
          pickerId: "delete-watchlist",
          title: "Delete Watchlist",
          query: "",
          selectedIdx: 0,
          hoveredIdx: null,
          options: pickerOptions,
        });
        return;
      }
      if (command.id === "delete-portfolio") {
        const deletable = state.config.portfolios.filter(isManualPortfolio);
        const pickerOptions = deletable.map((portfolio) => {
          const label = collectionDisplayName(portfolio, state.config);
          const detail = `Delete portfolio "${label}"`;
          return { id: portfolio.id, label, detail, description: detail };
        });
        if (pickerOptions.length === 0) return;
        pushRoute({
          kind: "picker",
          pickerId: "delete-portfolio",
          title: "Delete Portfolio",
          query: "",
          selectedIdx: 0,
          hoveredIdx: null,
          options: pickerOptions,
        });
        return;
      }
      openInlineConfirm({
        confirmId: "reset-all-data",
        title: "Reset All Data",
        body: [
          "This will permanently delete all portfolios, tickers, notes, broker credentials, and settings.",
          "Gloom will quit and show the setup wizard on next launch.",
        ],
        confirmLabel: "Reset Everything",
        cancelLabel: "Back",
        tone: "danger",
        onConfirm: async () => {
          await resetAllData(getState().config.dataDir);
          quitApp();
        },
      });
      return;
    case "export-config": {
      const exportPath = getDefaultConfigBackupPath();
      // A file written to the home folder, over any copy there, says where before it is written: `config` and Enter
      // once wrote it without a word.
      openInlineConfirm({
        confirmId: "export-config",
        title: "Export Config",
        body: [
          zhOnlyTemplate("This saves your layouts, portfolios, watchlists, settings and recent commands to {path}, replacing any copy there.", { path: exportPath }),
        ],
        confirmLabel: "Export",
        cancelLabel: "Back",
        onConfirm: async () => {
          try {
            await exportConfig(getState().config, exportPath);
            notify(zhOnlyTemplate("Config exported to {path}", { path: exportPath }), { type: "success" });
            closeAll({ revertThemePreview: false });
          } catch (error) {
            notify(error instanceof Error ? error.message : zhOnlyText("Export failed."), { type: "error" });
          }
        },
      });
      return;
    }
    case "import-config": {
      const importPath = getDefaultConfigBackupPath();
      // An import replaces every layout, portfolio and setting at once, so it
      // is never one keystroke away.
      openInlineConfirm({
        confirmId: "import-config",
        title: "Import Config",
        body: [
          zhOnlyTemplate("This replaces your layouts, portfolios, watchlists and settings with the ones saved in {path}.", { path: importPath }),
          "What you have now is not kept unless you export it first.",
        ],
        confirmLabel: "Import",
        cancelLabel: "Back",
        tone: "danger",
        // A stray Enter keeps what is there.
        defaultAction: "cancel",
        onConfirm: async () => {
          try {
            const imported = await importConfig(getState().config.dataDir, importPath);
            cancelThemePreview();
            clearTransientThemePreview();
            dispatch({ type: "PREVIEW_THEME", theme: null });
            dispatch({ type: "SET_CONFIG", config: imported });
            notify(zhOnlyTemplate("Imported config from {path}.", { path: importPath }), { type: "success" });
          } catch (error) {
            notify(error instanceof Error ? error.message : zhOnlyText("Import failed."), { type: "error" });
          }
        },
      });
      return;
    }
    case "cycle-chart-renderer": {
      const current = state.config.chartPreferences.renderer;
      const index = CHART_RENDERER_PREFERENCES.indexOf(current);
      const next = CHART_RENDERER_PREFERENCES[(index + 1) % CHART_RENDERER_PREFERENCES.length] ?? "auto";
      const nextConfig = {
        ...state.config,
        chartPreferences: {
          ...state.config.chartPreferences,
          renderer: next,
        },
      };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      closeAll({ revertThemePreview: false });
      return;
    }
    case "language": {
      const current = state.config.language ?? "auto";
      const next = resolveLanguageCommandPreference(current, arg);
      if (!next) {
        notify(
          `${t("Unsupported language")}: ${arg.trim()}. LANG auto | en | es | zh-CN | zh-TW | ja | ko`,
          { type: "error" },
        );
        return;
      }
      const nextConfig = { ...state.config, language: next };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      applyLanguagePreference(next);
      const languageLabel = next === "auto" ? t(LANGUAGE_DISPLAY_NAMES.auto) : LANGUAGE_DISPLAY_NAMES[next];
      notify(`${t("Language")}: ${languageLabel}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-presentation-mode": {
      const { presentationMode, ...rest } = state.config;
      const nextConfig: AppConfig = presentationMode ? rest : { ...rest, presentationMode: true };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      closeAll({ revertThemePreview: false });
      return;
    }
    case "header-market":
      openModeRoute("ticker-search", arg, HEADER_MARKET_SEARCH);
      return;
    case "base-currency":
      // `Base Currency EUR` sets it at once; a name or a typo is refused with the code it may mean, the bar left open.
      if (arg.trim()) {
        if (applyBaseCurrency({ dispatch, getState, notify, persistConfig, typed: arg })) closeAll({ revertThemePreview: false });
        return;
      }
      pushRoute(buildBaseCurrencyPickerRoute(state.config.baseCurrency));
      return;
    case "toggle-value-flashing": {
      const enabled = !state.config.valueFlashingEnabled;
      const nextConfig = {
        ...state.config,
        valueFlashingEnabled: enabled,
      };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      // Nothing on screen changes until a quote ticks, so the new state is said.
      notify(`${t("Value Flashing")}: ${t(enabled ? "on" : "off")}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-market-colors": {
      const redUp = state.config.marketDirectionColors !== "red-up-green-down";
      const nextConfig = withMarketDirectionColors(state.config, redUp ? "red-up-green-down" : "theme");
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(t(!redUp ? "Market Colors: the theme's own"
        : themeKeysDirection(getEffectiveThemeId(state)) ? "Market Colors: red up, green down in other themes. This one keeps its own."
          : "Market Colors: red up, green down"), { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-since-last-visit": {
      // Only off is saved; on is the default.
      const { sinceLastVisit, ...rest } = state.config;
      const enabled = sinceLastVisit === false;
      const nextConfig: AppConfig = enabled ? rest : { ...rest, sinceLastVisit: false };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(`${t(command.label)}: ${t(enabled ? "on" : "off")}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-newest-period": {
      // Only the right is saved; the left is the default.
      const { newestPeriod, ...rest } = state.config;
      const right = newestPeriod !== "right";
      const nextConfig: AppConfig = right ? { ...rest, newestPeriod: "right" } : rest;
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(`${t(command.label)}: ${t(right ? "newest on the right" : "newest on the left")}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-row-height": {
      const { rowHeight, ...rest } = state.config;
      const roomy = rowHeight !== "roomy";
      const nextConfig: AppConfig = roomy ? { ...rest, rowHeight: "roomy" } : rest;
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(`${t(command.label)}: ${t(roomy ? "Roomy" : "Compact")}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "toggle-crash-reports":
    case "toggle-usage-counts": {
      const key = command.id === "toggle-crash-reports" ? "crashReports" : "usage";
      // Both are on by default: only an explicit false is off.
      const enabled = state.config.telemetry?.[key] === false;
      const nextConfig = { ...state.config, telemetry: { ...state.config.telemetry, [key]: enabled } };
      reportTelemetryConfig(nextConfig.telemetry);
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(`${t(command.label)}: ${t(enabled ? "on" : "off")}`, { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "font-size-increase":
    case "font-size-decrease": {
      const delta = command.id === "font-size-increase" ? 1 : -1;
      const current = clampFontSize(state.config.fontSize);
      const next = clampFontSize(current + delta);
      if (next === current) {
        notify(zhOnlyTemplate(next === MIN_FONT_SIZE_PX ? "Font size already at minimum ({px}px)" : "Font size already at maximum ({px}px)", { px: next }), { type: "info" });
        closeAll({ revertThemePreview: false });
        return;
      }
      const nextConfig = { ...state.config, fontSize: next };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      persistConfig(nextConfig);
      notify(zhOnlyTemplate("Font size: {px}px", { px: next }), { type: "success" });
      closeAll({ revertThemePreview: false });
      return;
    }
    case "quit":
      closeAll({ revertThemePreview: false });
      quitApp();
      return;
    case "check-for-updates":
      void onCheckForUpdates?.();
      closeAll({ revertThemePreview: false });
      return;
    case "run-setup-again":
      closeAll({ revertThemePreview: false });
      void onRunSetupAgain?.().catch((error: unknown) => {
        notify(errorMessage(error), { type: "error" });
      });
      return;
    case "release-channel": {
      // The runtime checks again as soon as the channel changes.
      const setChannel = (channel: "stable" | "nightly") => {
        const nextConfig = withUpdateChannel(getState().config, channel);
        dispatch({ type: "SET_CONFIG", config: nextConfig });
        persistConfig(nextConfig);
        notify(`${t(command.label)}: ${zhOnlyText(channel)}`, { type: "success" });
      };
      // The saved setting flips; GLOOMBERB_UPDATE_CHANNEL still wins for the run it is set on.
      // Back to stable asks too, to say a nightly build already running stays.
      if (state.config.updates?.channel === "nightly") {
        openInlineConfirm({
          confirmId: "switch-to-stable",
          title: "Switch to Stable?",
          body: [
            isPrereleaseVersion(VERSION)
              ? "Updates come from stable releases only. This nightly build stays until a newer stable release is out."
              : "Updates come from stable releases only.",
          ],
          confirmLabel: "Switch to Stable",
          cancelLabel: "Stay on Nightly",
          tone: "default",
          onConfirm: async () => { setChannel("stable"); },
        });
        return;
      }
      openInlineConfirm({
        confirmId: "switch-to-nightly",
        title: "Switch to Nightly?",
        body: [
          zhOnlyTemplate("Nightly is {summary}. Stable releases still reach you when they are newer.", { summary: zhOnlyText(NIGHTLY_CHANNEL_SUMMARY) }),
          isPrereleaseVersion(VERSION)
            ? "Switch back to Stable at any time."
            : "Switch back to Stable at any time: the nightly build stays until a newer stable release is out.",
        ],
        confirmLabel: "Switch to Nightly",
        cancelLabel: "Stay on Stable",
        tone: "default",
        // An opt-in to builds that can break: a stray Enter stays on stable.
        defaultAction: "cancel",
        onConfirm: async () => { setChannel("nightly"); },
      });
      return;
    }
    case "theme":
      setRootThemeBaseId(getChosenThemeId(getState()));
      setRootQuery(arg ? `TH ${arg}` : "TH ");
      return;
    case "security-description":
      runSecurityDescriptionShortcut(arg);
      return;
    case "remove-watchlist":
    case "remove-portfolio":
    case "add-watchlist":
    case "add-portfolio":
      executeCollectionCommand(command.id, arg);
      return;
    default:
      if (isRouteCommandId(command.id)) {
        const screen = routeCommandIdToScreen(command.id);
        if (screen) openModeRoute(screen, arg);
        return;
      }
      command.execute?.(dispatch, { activeTicker: activeTickerSymbol, activeCollectionId });
      closeAll({ revertThemePreview: false });
  }
}
