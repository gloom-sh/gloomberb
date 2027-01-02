import { researchTabChoices } from "../../plugins/builtin/equities/ticker-detail/research-groups";
import { matchOptionChoice } from "../../utils/option-choice";
import { logFailure } from "../../utils/log-failure";
import { useEffect, useRef, type Dispatch } from "react";
import { apiClient } from "../../api-client";
import { getDockedPaneIds } from "../../layout/pane-manager";
import type { PluginRegistry } from "../../plugins/registry";
import type { AppAction, AppState } from "../../state/app/context";
import {
  findPaneInstance,
  resolveFollowBindingInstance,
  TICKER_RESEARCH_PANE_ID,
} from "../../types/config";
import type { DesktopDeepLinkBridge } from "../../types/desktop-deeplink";
import type { DesktopWindowBridge } from "../../types/desktop-window";
import { requestAccountManagementTab } from "../../plugins/builtin/cloud/account-management/navigation";
import { openTeamPane } from "../../team/pane-request";
import { hasOnlyDmUsernameArgs, parseDmUsernames } from "../../plugins/builtin/cloud/chat/channels";
import { chatController } from "../../plugins/builtin/cloud/chat/controller";
import { getShare, type ShareRecord } from "../../shares/api";
import type { PaneShareData } from "../../shares/payload";
import { openSharedPane, openShareLink, registerShareOpener } from "../../shares/open";
import { openPaneShare } from "../../shares/pane";
import { PluginOffError, notifyPluginOff } from "../../plugins/plugin-off";
import { materializeMarketplaceLayout } from "../../shares/portable-layout";
import { settleTypedListingKey } from "../../tickers/listing-venues";
import { isSharedExchangeCode, parsePublicTickerKey, typedExchangeCode } from "../../utils/exchanges";
import { functionLinkPlan, resolveDesktopDeepLinkAction, type DesktopDeepLinkAction } from "./deeplink-action";
import { createLandingViewKeeper, restoredListingPane, subscribeWorkspaceSwapped, type LandingViewKeeper } from "./landing-view";
import { cloudSyncController } from "../../sync/controller";
import { isDialogOpen } from "../../ui/dialog-stack";
import { useDialogState } from "../../ui/dialog";

interface DesktopDeepLinkHandlerOptions {
  dispatch: Dispatch<AppAction>;
  pluginRegistry: PluginRegistry;
  stateRef: { current: AppState };
}

function notifyError(pluginRegistry: PluginRegistry, body: string): void {
  pluginRegistry.notify({ body, type: "error" });
}

function notifySuccess(pluginRegistry: PluginRegistry, body: string): void {
  pluginRegistry.notify({ body, type: "success" });
}

/**
 * A link that changes something (creates an alert, adds a layout, starts a conversation, runs a
 * function on free text) waits for a click on a toast that says what it asks: any web page can open a gloomberb:// link, and a browser told to always allow them asks nothing more.
 */
function askBeforeRunning(pluginRegistry: PluginRegistry, body: string, label: string, run: () => void): void {
  pluginRegistry.notify({
    title: "Gloom link",
    body,
    type: "info",
    persistent: true,
    action: { label, onClick: run },
  });
}

function requirePane(pluginRegistry: PluginRegistry, paneId: string, unavailableMessage: string): boolean {
  if (pluginRegistry.panes.has(paneId)) return true;
  notifyError(pluginRegistry, unavailableMessage);
  return false;
}

function resolveCollectionRecord(
  state: AppState,
  action: Extract<DesktopDeepLinkAction, { type: "open-collection" }>,
): { name?: string } | null {
  const portfolio = state.config.portfolios.find((entry) => entry.id === action.collectionId);
  const watchlist = state.config.watchlists.find((entry) => entry.id === action.collectionId);
  if (action.kind === "portfolio") return portfolio ?? null;
  if (action.kind === "watchlist") return watchlist ?? null;
  return portfolio ?? watchlist ?? null;
}

function visiblePaneIds(state: AppState): Set<string> {
  return new Set([
    ...getDockedPaneIds(state.config.layout),
    ...state.config.layout.floating.map((entry) => entry.instanceId),
    ...state.config.layout.detached.map((entry) => entry.instanceId),
  ]);
}

function isVisiblePane(state: AppState, paneId: string | null | undefined): paneId is string {
  return !!paneId && visiblePaneIds(state).has(paneId);
}

function resolveVisibleCollectionPaneId(state: AppState): string | null {
  const followedPaneId = resolveFollowBindingInstance(
    state.config.layout,
    state.focusedPaneId,
    (instance) => instance.paneId === "portfolio-list",
  )?.instanceId;
  if (isVisiblePane(state, followedPaneId)) return followedPaneId;

  const focusedPane = state.focusedPaneId ? findPaneInstance(state.config.layout, state.focusedPaneId) : null;
  if (focusedPane?.paneId === "portfolio-list" && isVisiblePane(state, focusedPane.instanceId)) {
    return focusedPane.instanceId;
  }

  const visibleIds = visiblePaneIds(state);
  return state.config.layout.instances.find((instance) => (
    instance.paneId === "portfolio-list" && visibleIds.has(instance.instanceId)
  ))?.instanceId ?? null;
}

function applyCollectionSelection(
  collectionId: string,
  { dispatch, stateRef }: Pick<DesktopDeepLinkHandlerOptions, "dispatch" | "stateRef">,
): boolean {
  const targetPaneId = resolveVisibleCollectionPaneId(stateRef.current);
  if (!targetPaneId) return false;
  dispatch({ type: "UPDATE_PANE_STATE", paneId: targetPaneId, patch: { collectionId } });
  dispatch({ type: "FOCUS_PANE", paneId: targetPaneId });
  return true;
}

function retryCollectionSelection(
  collectionId: string,
  options: Pick<DesktopDeepLinkHandlerOptions, "dispatch" | "stateRef">,
): void {
  globalThis.setTimeout(() => {
    applyCollectionSelection(collectionId, options);
  }, 50);
}

function handleOpenTicker(
  action: Extract<DesktopDeepLinkAction, { type: "open-ticker" }>,
  pluginRegistry: PluginRegistry,
): void {
  if (!requirePane(pluginRegistry, TICKER_RESEARCH_PANE_ID, "Ticker research is unavailable.")) return;
  // A group (Business) or a former view name (Buzz) has no plugin owner.
  // Resolve the same choices as the research pane before falling back.
  const matched = action.tabId && !pluginRegistry.getTickerResearchTabPluginId(action.tabId)
    ? matchOptionChoice(researchTabChoices([...pluginRegistry.tickerResearchTabs.values()]), action.tabId)?.value
    : action.tabId;
  const unavailableTab = action.tabId && !matched;
  const tabId = unavailableTab ? "overview" : matched;

  pluginRegistry.pinTicker(action.symbol, {
    floating: true,
    paneType: TICKER_RESEARCH_PANE_ID,
    tabId: tabId ?? undefined,
    // The venue in a link's key finds the row saved for that listing under another key, instead of saving a second one.
    // A code several venues share (SAN:EURONEXT) names none of them: what the symbol trades on settles it.
    exchange: isSharedExchangeCode(typedExchangeCode(action.symbol)) ? undefined : parsePublicTickerKey(action.symbol).exchange,
  });
  if (unavailableTab) {
    pluginRegistry.notify({ body: `Ticker tab "${action.tabId}" is unavailable. Opening ${action.symbol} overview.`, type: "info" });
  } else {
    notifySuccess(pluginRegistry, action.message);
  }
}

/** A function link opens the pane its code names, as typing the code and its argument in the command bar would. */
function handleOpenFunction(
  action: Extract<DesktopDeepLinkAction, { type: "open-function" }>,
  pluginRegistry: PluginRegistry,
): void {
  const plan = functionLinkPlan(pluginRegistry.paneTemplates.values(), action);
  if (plan.kind === "unknown") {
    notifyError(pluginRegistry, `${action.code} is not a function this version of Gloom opens from a link.`);
    return;
  }
  const { query } = plan;
  if (plan.kind === "ask") {
    askBeforeRunning(pluginRegistry, `Run ${query}?`, "Run", () => pluginRegistry.runCommandBarQuery(query));
    return;
  }
  pluginRegistry.runCommandBarQuery(query);
}

function handleOpenCollection(
  action: Extract<DesktopDeepLinkAction, { type: "open-collection" }>,
  options: DesktopDeepLinkHandlerOptions,
): void {
  const collection = resolveCollectionRecord(options.stateRef.current, action);
  if (!collection) {
    notifyError(options.pluginRegistry, `Collection "${action.collectionId}" is unavailable.`);
    return;
  }
  if (!requirePane(options.pluginRegistry, "portfolio-list", "Collections are unavailable.")) return;

  options.pluginRegistry.showPane("portfolio-list");
  if (!applyCollectionSelection(action.collectionId, options)) {
    retryCollectionSelection(action.collectionId, options);
  }
  notifySuccess(options.pluginRegistry, collection.name ? `Opened ${collection.name}.` : action.message);
}

function handleCreateAlert(
  action: Extract<DesktopDeepLinkAction, { type: "create-alert" }>,
  pluginRegistry: PluginRegistry,
): void {
  const command = pluginRegistry.commands.get("set-alert");
  if (!command) {
    notifyError(pluginRegistry, "Alerts are unavailable.");
    return;
  }
  void Promise.resolve(command.execute(action.values)).catch((error) => {
    notifyError(pluginRegistry, error instanceof Error ? error.message : "Failed to create alert.");
  });
}

function handleOpenChatChannel(
  action: Extract<DesktopDeepLinkAction, { type: "open-chat-channel" }>,
  pluginRegistry: PluginRegistry,
): void {
  if (!pluginRegistry.paneTemplates.has("new-chat-pane")) {
    notifyError(pluginRegistry, "Chat is unavailable.");
    return;
  }
  const options = action.channelId
    ? {
        arg: action.channelId,
        ...(action.messageId ? { values: { messageId: action.messageId } } : {}),
      }
    : undefined;
  void pluginRegistry.createPaneFromTemplateAsync("new-chat-pane", options).then(() => {
    notifySuccess(pluginRegistry, action.message);
  }).catch((error) => {
    notifyError(pluginRegistry, error instanceof Error ? error.message : "Failed to open chat.");
  });
}

function handleOpenChatDm(
  action: Extract<DesktopDeepLinkAction, { type: "open-chat-dm" }>,
  pluginRegistry: PluginRegistry,
): void {
  const command = pluginRegistry.commands.get("direct-message");
  if (!command) {
    notifyError(pluginRegistry, "Direct messages are unavailable.");
    return;
  }
  void Promise.resolve(command.execute({ participants: action.participants })).then(() => {
    notifySuccess(pluginRegistry, action.message);
  }).catch((error) => {
    notifyError(pluginRegistry, error instanceof Error ? error.message : "Failed to open DM.");
  });
}

function handleOpenNews(
  action: Extract<DesktopDeepLinkAction, { type: "open-news" }>,
  pluginRegistry: PluginRegistry,
): void {
  if (action.kind === "ticker") {
    if (!action.symbol || !pluginRegistry.paneTemplates.has("ticker-news-pane")) {
      notifyError(pluginRegistry, "Ticker news is unavailable.");
      return;
    }
    // A link's 7203:TSE is the venue its symbol trades on; ticker and alert links settle it where they open.
    void settleTypedListingKey(action.symbol, { store: pluginRegistry.tickerRepository, dataProvider: pluginRegistry.marketData })
      .then((symbol) => pluginRegistry.createPaneFromTemplateAsync("ticker-news-pane", { symbol: symbol.toUpperCase() }))
      .then(() => {
        notifySuccess(pluginRegistry, action.message);
      })
      .catch((error) => {
        notifyError(pluginRegistry, error instanceof Error ? error.message : "Failed to open ticker news.");
      });
    return;
  }

  const paneId = action.kind === "breaking"
    ? "news-breaking"
    : action.kind === "feed"
      ? "news-feed"
      : "news-top";
  if (!requirePane(pluginRegistry, paneId, "News is unavailable.")) return;
  pluginRegistry.showPane(paneId);
  notifySuccess(pluginRegistry, action.message);
}

async function handleOpenLayout(
  action: Extract<DesktopDeepLinkAction, { type: "open-layout" }>,
  options: DesktopDeepLinkHandlerOptions,
): Promise<void> {
  const entry = await apiClient.getMarketplaceLayout(action.id);
  if (!entry) throw new Error("This shared layout is unavailable.");
  const installed = materializeMarketplaceLayout(entry);
  options.dispatch({
    type: "INSTALL_LAYOUT_COPY",
    name: entry.name,
    layout: installed.layout,
    paneState: installed.paneState,
  });
  notifySuccess(options.pluginRegistry, `Layout "${entry.name}" added.`);
}

/**
 * Opens a pane share in this app: the web app's `?share=` hand-off, a
 * gloomberb://share link and a share link in chat all come through here.
 * With `fallback`, a share this app cannot read or that holds a snapshot
 * goes there (its web page) instead of to an error.
 */
async function openShareInApp(
  id: string,
  pluginRegistry: PluginRegistry,
  options: { retry: () => void; fallback?: () => void },
): Promise<void> {
  let share: ShareRecord | null;
  try {
    share = await getShare(id, fetch, { trackView: false });
  } catch (error) {
    if (options.fallback) options.fallback();
    else notifyError(pluginRegistry, error instanceof Error ? error.message : "Could not open shared pane.");
    return;
  }
  if (!share) {
    notifyError(pluginRegistry, "This share is unavailable or has expired.");
    return;
  }
  if (share.kind !== "pane") {
    if (options.fallback) options.fallback();
    else notifyError(pluginRegistry, "This link contains a snapshot, not a live pane.");
    return;
  }
  await openSharedPaneInApp(share.data, pluginRegistry, { retry: options.retry, opened: "Opened shared pane." });
}

/**
 * Opens a pane share's pane: one read from a link, or one held here (an Ask
 * Gloom source). `opened` is the toast that says it opened, for a link the
 * person cannot see land; a pane opened from where they are needs none.
 */
async function openSharedPaneInApp(
  data: PaneShareData,
  pluginRegistry: PluginRegistry,
  options: { retry: () => void; opened?: string; placement?: "floating" | "docked" },
): Promise<void> {
  try {
    await openPaneShare(pluginRegistry, data, options.placement ? { placement: options.placement } : {});
    if (options.opened) notifySuccess(pluginRegistry, options.opened);
  } catch (error) {
    if (error instanceof PluginOffError) {
      notifyPluginOff(pluginRegistry, error, options.retry);
      return;
    }
    notifyError(pluginRegistry, error instanceof Error ? error.message : "Could not open shared pane.");
  }
}

/**
 * Whether a link only opens a view, at once and without adding a second one when asked again: a ticker on its
 * tab, or a function's pane. Such a view can be opened again after a sign-in swapped the workspace (landing-view.ts).
 */
function opensViewToKeep(rawUrl: string, pluginRegistry: PluginRegistry): boolean {
  const action = resolveDesktopDeepLinkAction(rawUrl);
  if (action.type === "open-ticker") return true;
  return action.type === "open-function" && functionLinkPlan(pluginRegistry.paneTemplates.values(), action).kind === "run";
}

export function handleDesktopDeepLink(rawUrl: string, options: DesktopDeepLinkHandlerOptions, restoring = false): void {
  const action = resolveDesktopDeepLinkAction(rawUrl);
  if (action.type === "unsupported") {
    notifyError(options.pluginRegistry, action.message);
    return;
  }

  switch (action.type) {
    case "open-account-management":
      if (!requirePane(options.pluginRegistry, "account-management", "Account management is unavailable.")) return;
      if (action.route.kind === "cloud-emails") requestAccountManagementTab("emails");
      if (action.route.kind === "cloud-teams") {
        // Teams have their own pane; the web hand-off lands there.
        openTeamPane((templateId, opts) => options.pluginRegistry.createPaneFromTemplate(templateId, opts), {});
        notifySuccess(options.pluginRegistry, action.message);
        return;
      }
      if (action.route.kind === "cloud-success") {
        requestAccountManagementTab("pro");
        // Checkout just completed: re-read the session so the new plan shows at once.
        void chatController.refreshSession().catch(logFailure("app.runtime.desktop-deeplink", "Checkout session refresh failed"));
      }
      options.pluginRegistry.showPane("account-management");
      notifySuccess(options.pluginRegistry, action.message);
      return;
    case "open-ticker": {
      // The listing is already on screen: opening it again would add a second pane, and a second saved row.
      const restored = restoring ? restoredListingPane(options.stateRef.current, action.symbol) : null;
      if (restored) {
        if (restored !== options.stateRef.current.focusedPaneId) options.pluginRegistry.focusPane(restored);
        return;
      }
      handleOpenTicker(action, options.pluginRegistry);
      return;
    }
    case "open-function":
      // Like a ticker link, it only opens a view, so it runs at once; one
      // whose argument is free text asks first (handleOpenFunction).
      handleOpenFunction(action, options.pluginRegistry);
      return;
    case "open-collection":
      handleOpenCollection(action, options);
      return;
    case "create-alert": {
      const { symbol, condition, price } = action.values;
      askBeforeRunning(options.pluginRegistry, `Create an alert for ${symbol} ${condition} ${price}?`, "Create alert", () => {
        handleCreateAlert(action, options.pluginRegistry);
      });
      return;
    }
    case "open-chat-channel":
      handleOpenChatChannel(action, options.pluginRegistry);
      return;
    case "open-chat-dm": {
      // The toast names only what reads as usernames, never the link's own words.
      const names = parseDmUsernames(action.participants);
      if (names.length === 0 || !hasOnlyDmUsernameArgs(action.participants)) {
        notifyError(options.pluginRegistry, "DM links need usernames.");
        return;
      }
      askBeforeRunning(options.pluginRegistry, `Open a conversation with ${names.map((name) => `@${name}`).join(", ")}?`, "Open", () => {
        handleOpenChatDm(action, options.pluginRegistry);
      });
      return;
    }
    case "open-news":
      handleOpenNews(action, options.pluginRegistry);
      return;
    case "open-share":
      // Opening a shared pane only adds a view of what the person just
      // clicked, so it runs at once.
      void openShareInApp(action.id, options.pluginRegistry, { retry: () => handleDesktopDeepLink(rawUrl, options) });
      return;
    case "open-layout":
      askBeforeRunning(options.pluginRegistry, "Add the shared layout this link points to?", "Add layout", () => {
        void handleOpenLayout(action, options).catch((error) => {
          notifyError(options.pluginRegistry, error instanceof Error ? error.message : "Could not open shared layout.");
        });
      });
      return;
  }
}

export function useDesktopDeepLinkRuntime({
  desktopDeepLinkBridge,
  desktopWindowKind,
  dispatch,
  initialized,
  pluginRegistry,
  stateRef,
}: {
  desktopDeepLinkBridge?: DesktopDeepLinkBridge;
  desktopWindowKind?: DesktopWindowBridge["kind"];
  dispatch: Dispatch<AppAction>;
  initialized: boolean;
  pluginRegistry: PluginRegistry;
  stateRef: { current: AppState };
}) {
  // Share links opened inside the app (chat's share chips) take the same path, in every
  // renderer, and so do the pane shares an Ask Gloom answer holds for its sources.
  useEffect(() => {
    if (!initialized) return;
    return registerShareOpener(
      (id, { fallback }) => openShareInApp(id, pluginRegistry, {
        fallback,
        retry: () => openShareLink(id, fallback),
      }),
      (share, options) => openSharedPaneInApp(share, pluginRegistry, {
        retry: () => openSharedPane(share, undefined, options),
        ...(options?.placement ? { placement: options.placement } : {}),
      }),
    );
  }, [initialized, pluginRegistry]);

  const landingView = useRef<LandingViewKeeper | null>(null);
  useEffect(() => {
    if (!initialized || desktopWindowKind === "detached" || !desktopDeepLinkBridge) return;
    const options = { dispatch, pluginRegistry, stateRef };
    const keeper = createLandingViewKeeper({
      now: Date.now,
      mergedPulls: () => cloudSyncController.getMergedPullCount(),
      syncIdle: () => cloudSyncController.whenIdle(),
      // A function's pane opens through the command bar, which stays shut under a dialog.
      blocked: isDialogOpen,
      open: (url) => handleDesktopDeepLink(url, options),
      links: desktopDeepLinkBridge.landingLinks,
    });
    landingView.current = keeper;
    const stopSwaps = subscribeWorkspaceSwapped(keeper.workspaceSwapped);
    const stopSync = cloudSyncController.subscribe(keeper.settle);
    const stopLinks = desktopDeepLinkBridge.subscribe((deeplink) => {
      handleDesktopDeepLink(deeplink.url, options, deeplink.restoring);
      if (deeplink.landing) keeper.landed(opensViewToKeep(deeplink.url, pluginRegistry) ? deeplink.url : null);
    });
    return () => {
      stopLinks();
      stopSwaps();
      stopSync();
      landingView.current = null;
    };
  }, [desktopDeepLinkBridge, desktopWindowKind, dispatch, initialized, pluginRegistry, stateRef]);

  // The sign-in dialog, or one that follows it, has closed: a view that waited behind it opens now.
  const dialogOpen = useDialogState((dialog) => dialog.isOpen);
  useEffect(() => {
    if (!dialogOpen) landingView.current?.settle();
  }, [dialogOpen]);
}
