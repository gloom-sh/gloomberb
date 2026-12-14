import { apiClient } from "../../../../api-client";
import { resolvePlanAccess } from "../../../../api-client/plan-access";
import { openFullView, registerFullView } from "../../../../full-views/registry";
import type { AppConfig } from "../../../../types/config";
import type { GloomPluginContext } from "../../../../types/plugin";
import { createListenerSet } from "../../../../utils/listeners";
import { logFailure } from "../../../../utils/log-failure";
import { getCurrentPluginTarget } from "../../../current-target";
import { requestASKGDataExplained } from "./pending-question";
import { ASK_SIGNAL_FEED_SETTING, askSignalFeedOn } from "../../shared/signals/signal-feed";

/**
 * Ask as a full view of the desktop app: a tab before the layouts' that gives
 * Ask Gloom the whole window, with the conversations down its left side.
 * It is the Ask Gloom pane under another instance id, drawn for the room it
 * has (`ASKGPane`), so a conversation is the same one in both.
 *
 * It is there unless the profile hides it (the Ask Tab commands, the tab's
 * own menu), in the desktop app, for a signed-in account. It is not where
 * the app opens: a full view has the window at launch only when it had it as
 * the app closed (the session's `activeFullViewId`). While it is on, a
 * question typed at the command bar and a pane asked about open it, in place
 * of the floating window.
 */
export const ASK_FULL_VIEW_ID = "ask";
/** The pane instance the full view is; in no layout. */
export const ASKG_FULL_VIEW_PANE_ID = "askg:full-view";
/** The Gloom Cloud plugin's setting that hides the tab. */
const ASK_FULL_VIEW_SETTING = "askFullView";
const CLOUD_PLUGIN_ID = "gloomberb-cloud";

/** On unless the person hid it. */
function turnedOn(config: AppConfig): boolean {
  return config.pluginConfig?.[CLOUD_PLUGIN_ID]?.[ASK_FULL_VIEW_SETTING] !== false;
}

/** Signed in with a verified address, or still finding out at launch, when the tab would otherwise come and go. */
function accountReady(): boolean {
  const user = apiClient.getCurrentUser();
  return user ? resolvePlanAccess(user).emailVerified : apiClient.isDisplayScopePending();
}

function offered(config: AppConfig): boolean {
  return getCurrentPluginTarget() === "desktop" && turnedOn(config) && accountReady();
}

/** An answer came in while a layout was on screen. */
let attention = false;
const attentionListeners = createListenerSet();

export function setAskFullViewAttention(next: boolean): void {
  if (attention === next) return;
  attention = next;
  attentionListeners.notify();
}

/** Whether Ask has the window to itself here, so the pane in a layout leaves questions to it. */
export function askFullViewOffered(config: AppConfig): boolean {
  return offered(config);
}

/** Puts Ask on the window. False where it is not on offer. */
export function openAskFullView(): boolean {
  return openFullView(ASK_FULL_VIEW_ID);
}

/**
 * Offers the full view, the commands that turn its tab on and off, the ones
 * that turn the data signals of its first look off and on again
 * (signal-feed.ts) and the one that shows what Ask sends
 * (data-explained.tsx), until the returned function is called.
 */
export function registerAskFullView(ctx: GloomPluginContext, paneType: string): () => void {
  const setOn = (on: boolean) => {
    ctx.configState.set(ASK_FULL_VIEW_SETTING, on).then(() => {
      if (on) openAskFullView();
    }).catch(logFailure("cloud.askg.full-view", "Turn the Ask tab on or off failed"));
  };
  ctx.registerCommand({
    id: "askg-full-view-on",
    label: "Show Ask Tab",
    description: "Give Ask Gloom the whole window, on a tab before your layouts",
    keywords: ["ask", "gloom", "tab", "full", "window", "assistant", "ai", "show"],
    category: "config",
    // Ask needs an account, so the tab is not offered before there is one.
    hidden: () => getCurrentPluginTarget() !== "desktop" || turnedOn(ctx.getConfig()) || !accountReady(),
    execute: () => setOn(true),
  });
  ctx.registerCommand({
    id: "askg-full-view-off",
    label: "Hide Ask Tab",
    description: "Ask Gloom opens in its window again",
    keywords: ["ask", "gloom", "tab", "full", "window", "assistant", "ai", "hide"],
    category: "config",
    hidden: () => !offered(ctx.getConfig()),
    execute: () => setOn(false),
  });
  const setSignals = (on: boolean) => {
    ctx.configState.set(ASK_SIGNAL_FEED_SETTING, on).catch(logFailure("cloud.askg.signal-feed", "Turn the data signals on or off failed"));
  };
  const signalKeywords = ["ask", "gloom", "signals", "data", "feed", "privacy", "tickers"];
  ctx.registerCommand({
    id: "askg-signal-feed-off",
    label: "Turn Off Data Signals",
    description: "First look stops sending tickers for prices and data signals. Signals from cached prices stay",
    keywords: [...signalKeywords, "off", "hide"],
    category: "config",
    hidden: () => !offered(ctx.getConfig()) || !askSignalFeedOn(ctx.getConfig()),
    execute: () => setSignals(false),
  });
  ctx.registerCommand({
    id: "askg-signal-feed-on",
    label: "Turn On Data Signals",
    description: "Look up prices and data signals for the names you hold, watch, opened or asked about. No position sizes are sent",
    keywords: [...signalKeywords, "on", "show"],
    category: "config",
    hidden: () => !offered(ctx.getConfig()) || askSignalFeedOn(ctx.getConfig()),
    execute: () => setSignals(true),
  });
  ctx.registerCommand({
    id: "askg-data-explained",
    label: "What Ask Sends",
    description: "What leaves this device for signals and for a question, what does not, and what is never kept",
    keywords: ["ask", "gloom", "privacy", "data", "sent", "signals", "tickers", "positions", "information"],
    category: "config",
    hidden: () => !offered(ctx.getConfig()),
    execute: () => {
      // The tab shows it, once it is open.
      requestASKGDataExplained();
      openAskFullView();
    },
  });
  return registerFullView({
    id: ASK_FULL_VIEW_ID,
    label: "Ask",
    pluginId: CLOUD_PLUGIN_ID,
    paneType,
    paneId: ASKG_FULL_VIEW_PANE_ID,
    isAvailable: offered,
    needsAttention: () => attention,
    hide: () => setOn(false),
    subscribe: (listener) => {
      const stopAccount = apiClient.subscribeCurrentUser(listener);
      const stopAttention = attentionListeners.subscribe(listener);
      return () => {
        stopAccount();
        stopAttention();
      };
    },
  });
}
