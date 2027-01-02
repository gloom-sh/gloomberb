import type { NewsCapability } from "../../capabilities";
import type { PreparedTickerList } from "../../components/command-bar/workflow/tickers";
import type { PaneRuntimeState } from "../../core/state/app/state";
import type { LayoutMarketplacePayload } from "../../shares/portable-layout";
import type { PaneImageCapture } from "../../shares/pane-image";
import type { DialogOptions, PromptContext } from "../../ui/dialog";
import type { AppConfig, BrokerInstanceConfig, LayoutConfig } from "../../types/config";
import type { TickerFinancials } from "../../types/financials";
import type { NewsQuery, NewsQueryState } from "../../types/news-source";
import type {
  AppNotificationDelivery,
  AppNotificationRequest,
  BrokerInstanceCreateOptions,
  BrokerInstanceUpdateOptions,
  PaneSettingField,
  NavigateTickerOptions,
  PaneTemplateCreateOptions,
  PinTickerOptions,
} from "../../types/plugin";
import type { TickerRecord } from "../../types/ticker";

export type WindowEditMode = "move" | "resize";

/** How the host's own UI pins a ticker. Not on the plugin API. */
export interface HostPinTickerOptions extends PinTickerOptions {
  /**
   * The symbol is the key of the saved row the user picked, which opens as it is. Read as typed text,
   * the key could name another listing (VOD on LSE is the US line) or save a new row (7203:TSE as 7203:JPX).
   */
  savedRow?: boolean;
  /**
   * With nothing saved under the symbol, the row saved for its listing under another spelling of the key opens
   * (`savedListingKey`: 688825:XSHG for 688825:SSE), as a restored pane reads it, and no second row is saved.
   */
  savedListing?: boolean;
}

/** How the command bar opens a pane template. Not on the plugin API. */
export interface HostPaneTemplateCreateOptions extends PaneTemplateCreateOptions {
  /** The ticker list the bar just read: it is not looked up again, and is saved once the pane is accepted. */
  tickerList?: PreparedTickerList;
}

/** What the app does on behalf of plugins and the host UI. */
export interface PluginHostActions {
  getTicker(symbol: string): TickerRecord | null;
  getData(symbol: string): TickerFinancials | null;
  getConfig(): AppConfig;
  createBrokerInstance(brokerType: string, label: string, values: Record<string, unknown>, options?: BrokerInstanceCreateOptions): Promise<BrokerInstanceConfig>;
  connectBrokerInstance(instanceId: string): Promise<void>;
  updateBrokerInstance(instanceId: string, values: Record<string, unknown>, options?: BrokerInstanceUpdateOptions): Promise<void>;
  syncBrokerInstance(instanceId: string): Promise<void>;
  removeBrokerInstance(instanceId: string): Promise<void>;

  selectTicker(symbol: string, paneId?: string): void;
  /** Focus the leftmost or rightmost docked pane. */
  switchPanel(panel: "left" | "right"): void;
  switchTab(tabId: string, paneId?: string): void;
  openCommandBar(query?: string): void;
  /** Submits `query` in the command bar as if typed and entered, as a key bound to it does. Not on the plugin API. */
  runCommandBarQuery(query: string): void;
  openPluginCommandWorkflow(commandId: string): void;
  /** Opens one of the app's own forms, such as `new-portfolio`, or Add Broker in the Brokers pane. Not on the plugin API. */
  openBuiltInWorkflow(actionId: string): void;
  /** `options.fieldKey` starts the cursor on that setting, as a setting picked in the command bar does. */
  openPaneSettings(paneId?: string, options?: { fieldKey?: string }): void;
  sharePane(paneId?: string): void;
  /** The shell's available export actions for the command bar. Not on the plugin API. */
  paneExportAction(paneId: string, action: "pane-export-csv" | "pane-screenshot"): {
    shortcut: string;
    run: () => Promise<void>;
  } | undefined;
  /** Report a Bug for a pane (the focused one when omitted): its picture and a line, posted to #bugs. Not on the plugin API. */
  reportPaneBug(paneId?: string): void;
  /**
   * A picture of a pane (the focused one when omitted) as it looks now, its
   * footer reading as a dated status line. Not on the plugin API.
   */
  capturePaneImage(paneId?: string): Promise<PaneImageCapture>;
  /** Opens a dialog from code outside a React tree, such as a command or a menu item. Not on the plugin API. */
  promptDialog<T>(options: DialogOptions<PromptContext<T>>): Promise<T | undefined>;
  openWindowMode(paneId?: string, mode?: WindowEditMode): void;
  /** The shell's fullscreen toggle for a pane; false when there is nothing to fill the window with. */
  togglePaneFullscreen(paneId: string): boolean;
  /** The shell's Move to New Layout for a pane; false when it did nothing. Not on the plugin API. */
  movePaneToNewLayout(paneId: string): boolean;
  /** Returns a pane Move to New Layout moved to where it came from; false when it did nothing. Not on the plugin API. */
  movePaneBack(paneId: string): boolean;
  showPane(paneId: string): void;
  createPaneFromTemplate(templateId: string, options?: PaneTemplateCreateOptions): void;
  createPaneFromTemplateAsync(templateId: string, options?: HostPaneTemplateCreateOptions): Promise<void>;
  /** `docked` puts the pane in the layout's grid; a share link's pane floats. */
  openPortablePaneShareAsync(layout: LayoutMarketplacePayload, options?: { placement?: "floating" | "docked" }): Promise<void>;
  hidePane(paneId: string): void;
  focusPane(paneId: string, layout?: LayoutConfig): void;
  pinTicker(symbol: string, options?: HostPinTickerOptions): void;
  navigateTicker(symbol: string, options?: NavigateTickerOptions): void;

  getLayout(): LayoutConfig;
  updateLayout(layout: LayoutConfig): void;
  getTermSize(): { width: number; height: number };

  registerNewsCapability(capability: NewsCapability): () => void;
  watchNewsQuery(query: NewsQuery, listener: (state: NewsQueryState) => void): () => void;

  notify(notification: AppNotificationRequest): AppNotificationDelivery | void;
  /** Switches a plugin on or off the way the Plugins pane does. Not on the plugin API. */
  setPluginEnabled(pluginId: string, enabled: boolean): void;
  /** Switches several plugins on or off as one change: one config write and one save. */
  setPluginsEnabled(changes: Readonly<Record<string, boolean>>): void;
  getPaneRuntimeState(paneId: string): PaneRuntimeState | null;
  updatePaneRuntimeState(paneId: string, patch: Partial<PaneRuntimeState>): void;
  applyPaneSettingValue(paneId: string, field: PaneSettingField, value: unknown): Promise<void>;
  getPluginConfigValue<T = unknown>(pluginId: string, key: string): T | null;
  setPluginConfigValue(pluginId: string, key: string, value: unknown): Promise<void>;
  setPluginConfigValues(pluginId: string, values: Record<string, unknown>): Promise<void>;
  deletePluginConfigValue(pluginId: string, key: string): Promise<void>;
}

/** Stand-ins for actions nothing has bound. */
export function createDefaultHostActions(current?: () => Pick<PluginHostActions, "getConfig">): PluginHostActions {
  const defaults: PluginHostActions = {
    getTicker: () => null,
    getData: () => null,
    getConfig: () => { throw new Error("getConfig is not bound"); },
    createBrokerInstance: async () => { throw new Error("createBrokerInstance is not bound"); },
    connectBrokerInstance: async () => {},
    updateBrokerInstance: async () => {},
    syncBrokerInstance: async () => {},
    removeBrokerInstance: async () => {},
    selectTicker: () => {},
    switchPanel: () => {},
    switchTab: () => {},
    openCommandBar: () => {},
    runCommandBarQuery: () => {},
    openPluginCommandWorkflow: () => {},
    openBuiltInWorkflow: () => {},
    openPaneSettings: () => {},
    sharePane: () => {},
    paneExportAction: () => undefined,
    reportPaneBug: () => {},
    capturePaneImage: async () => { throw new Error("Pictures of panes are not available here."); },
    promptDialog: async () => undefined,
    openWindowMode: () => {},
    togglePaneFullscreen: () => false,
    movePaneToNewLayout: () => false,
    movePaneBack: () => false,
    showPane: () => {},
    createPaneFromTemplate: () => {},
    createPaneFromTemplateAsync: async () => {},
    openPortablePaneShareAsync: async () => {},
    hidePane: () => {},
    focusPane: () => {},
    pinTicker: () => {},
    navigateTicker: () => {},
    getLayout: () => ({ dockRoot: null, instances: [], floating: [], detached: [] }),
    updateLayout: () => {},
    getTermSize: () => ({ width: 120, height: 40 }),
    registerNewsCapability: () => () => {},
    watchNewsQuery: () => () => {},
    notify: () => {},
    setPluginEnabled: () => {},
    setPluginsEnabled: () => {},
    getPaneRuntimeState: () => null,
    updatePaneRuntimeState: () => {},
    applyPaneSettingValue: async () => {},
    getPluginConfigValue: <T = unknown>(pluginId: string, key: string): T | null => (
      ((current?.() ?? defaults).getConfig().pluginConfig[pluginId]?.[key] as T | undefined) ?? null
    ),
    setPluginConfigValue: async () => {},
    setPluginConfigValues: async () => {},
    deletePluginConfigValue: async () => {},
  };
  return defaults;
}

export const HOST_ACTION_NAMES = Object.keys(createDefaultHostActions()) as ReadonlyArray<keyof PluginHostActions>;

/** The host actions a plugin's panes reach through their render context. */
const PLUGIN_RUNTIME_HOST_ACTIONS = [
  "createBrokerInstance",
  "connectBrokerInstance",
  "updateBrokerInstance",
  "syncBrokerInstance",
  "removeBrokerInstance",
  "pinTicker",
  "navigateTicker",
  "selectTicker",
  "switchTab",
  "switchPanel",
  "openCommandBar",
  "showPane",
  "createPaneFromTemplate",
  "hidePane",
  "focusPane",
  "openPaneSettings",
  "sharePane",
  "openPluginCommandWorkflow",
  "notify",
] as const satisfies ReadonlyArray<keyof PluginHostActions>;

export type PluginRuntimeHostActions = Pick<PluginHostActions, typeof PLUGIN_RUNTIME_HOST_ACTIONS[number]>;

export function pickPluginRuntimeHostActions(actions: PluginHostActions): PluginRuntimeHostActions {
  return Object.fromEntries(
    PLUGIN_RUNTIME_HOST_ACTIONS.map((name) => [name, actions[name]]),
  ) as unknown as PluginRuntimeHostActions;
}

type HostAction<K extends keyof PluginHostActions> = PluginHostActions[K];

/** The registry's old one-slot-per-action API. */
export interface DeprecatedHostActionSlots {
  /** @deprecated Call `getTicker`; bind it with `bindHost`. */
  getTickerFn: HostAction<"getTicker">;
  /** @deprecated Call `getData`; bind it with `bindHost`. */
  getDataFn: HostAction<"getData">;
  /** @deprecated Call `getConfig`; bind it with `bindHost`. */
  getConfigFn: HostAction<"getConfig">;
  /** @deprecated Call `createBrokerInstance`; bind it with `bindHost`. */
  createBrokerInstanceFn: HostAction<"createBrokerInstance">;
  /** @deprecated Call `connectBrokerInstance`; bind it with `bindHost`. */
  connectBrokerInstanceFn: HostAction<"connectBrokerInstance">;
  /** @deprecated Call `updateBrokerInstance`; bind it with `bindHost`. */
  updateBrokerInstanceFn: HostAction<"updateBrokerInstance">;
  /** @deprecated Call `syncBrokerInstance`; bind it with `bindHost`. */
  syncBrokerInstanceFn: HostAction<"syncBrokerInstance">;
  /** @deprecated Call `removeBrokerInstance`; bind it with `bindHost`. */
  removeBrokerInstanceFn: HostAction<"removeBrokerInstance">;
  /** @deprecated Call `selectTicker`; bind it with `bindHost`. */
  selectTickerFn: HostAction<"selectTicker">;
  /** @deprecated Call `switchPanel`; bind it with `bindHost`. */
  switchPanelFn: HostAction<"switchPanel">;
  /** @deprecated Call `switchTab`; bind it with `bindHost`. */
  switchTabFn: HostAction<"switchTab">;
  /** @deprecated Call `openCommandBar`; bind it with `bindHost`. */
  openCommandBarFn: HostAction<"openCommandBar">;
  /** @deprecated Call `openPluginCommandWorkflow`; bind it with `bindHost`. */
  openPluginCommandWorkflowFn: HostAction<"openPluginCommandWorkflow">;
  /** @deprecated Call `openPaneSettings`; bind it with `bindHost`. */
  openPaneSettingsFn: HostAction<"openPaneSettings">;
  /** @deprecated Call `sharePane`; bind it with `bindHost`. */
  sharePaneFn: HostAction<"sharePane">;
  /** @deprecated Call `openWindowMode`; bind it with `bindHost`. */
  openWindowModeFn: HostAction<"openWindowMode">;
  /** @deprecated Call `togglePaneFullscreen`; bind it with `bindHost`. */
  togglePaneFullscreenFn: HostAction<"togglePaneFullscreen">;
  /** @deprecated Call `showPane`; bind it with `bindHost`. */
  showPaneFn: HostAction<"showPane">;
  /** @deprecated Call `createPaneFromTemplate`; bind it with `bindHost`. */
  createPaneFromTemplateFn: HostAction<"createPaneFromTemplate">;
  /** @deprecated Call `createPaneFromTemplateAsync`; bind it with `bindHost`. */
  createPaneFromTemplateAsyncFn: HostAction<"createPaneFromTemplateAsync">;
  /** @deprecated Call `openPortablePaneShareAsync`; bind it with `bindHost`. */
  openPortablePaneShareAsyncFn: HostAction<"openPortablePaneShareAsync">;
  /** @deprecated Call `hidePane`; bind it with `bindHost`. */
  hidePaneFn: HostAction<"hidePane">;
  /** @deprecated Call `focusPane`; bind it with `bindHost`. */
  focusPaneFn: HostAction<"focusPane">;
  /** @deprecated Call `pinTicker`; bind it with `bindHost`. */
  pinTickerFn: HostAction<"pinTicker">;
  /** @deprecated Call `navigateTicker`; bind it with `bindHost`. */
  navigateTickerFn: HostAction<"navigateTicker">;
  /** @deprecated Call `getLayout`; bind it with `bindHost`. */
  getLayoutFn: HostAction<"getLayout">;
  /** @deprecated Call `updateLayout`; bind it with `bindHost`. */
  updateLayoutFn: HostAction<"updateLayout">;
  /** @deprecated Call `getTermSize`; bind it with `bindHost`. */
  getTermSizeFn: HostAction<"getTermSize">;
  /** @deprecated Call `registerNewsCapability`; bind it with `bindHost`. */
  registerNewsCapabilityFn: HostAction<"registerNewsCapability">;
  /** @deprecated Call `watchNewsQuery`; bind it with `bindHost`. */
  watchNewsQueryFn: HostAction<"watchNewsQuery">;
  /** @deprecated Call `notify`; bind it with `bindHost`. */
  notifyFn: HostAction<"notify">;
  /** @deprecated Call `getPaneRuntimeState`; bind it with `bindHost`. */
  getPaneRuntimeStateFn: HostAction<"getPaneRuntimeState">;
  /** @deprecated Call `updatePaneRuntimeState`; bind it with `bindHost`. */
  updatePaneRuntimeStateFn: HostAction<"updatePaneRuntimeState">;
  /** @deprecated Call `applyPaneSettingValue`; bind it with `bindHost`. */
  applyPaneSettingValueFn: HostAction<"applyPaneSettingValue">;
  /** @deprecated Call `getPluginConfigValue`; bind it with `bindHost`. */
  getPluginConfigValueFn: HostAction<"getPluginConfigValue">;
  /** @deprecated Call `setPluginConfigValue`; bind it with `bindHost`. */
  setPluginConfigValueFn: HostAction<"setPluginConfigValue">;
  /** @deprecated Call `setPluginConfigValues`; bind it with `bindHost`. */
  setPluginConfigValuesFn: HostAction<"setPluginConfigValues">;
  /** @deprecated Call `deletePluginConfigValue`; bind it with `bindHost`. */
  deletePluginConfigValueFn: HostAction<"deletePluginConfigValue">;
}
