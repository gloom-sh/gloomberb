import type { GloomPlugin } from "../../../types/plugin";
import { apiClient } from "../../../api-client";
import { ApiRequestError } from "../../../api-client/errors";
import { createGloomberbCloudCapabilities, createGloomberbCloudProvider } from "../../../sources/gloomberb-cloud";
import { accountManagementModule } from "./account-management";
import { chatModule } from "./chat";
import { chatController } from "./chat/controller";
import { composeBuiltinPlugin, type PluginModule } from "../plugin-module";
import { askgConversationListStore } from "./askg/conversation-store";
import { ASKG_PANE_ID, ASKGPane } from "./askg/pane";
import { askGloomQuestion, requestASKGPaneAttachment, requestASKGProfileEdit } from "./askg/pending-question";
import { openAskFullView, registerAskFullView } from "./askg/full-view";
import { registerAskGloomPaneHandler } from "../../../ask-gloom/pane-request";
import { registerCloudAuthCommands } from "./auth-commands";
import { registerMcpConnectCommand } from "./mcp-connect/command";
import { registerCloudUpgradeCommand } from "./upgrade-command";
import { CloudUpgradeStatusWidget } from "./upgrade-status-widget";
import { CloudVerificationStatusWidget } from "./verification-status-widget";
import { registerMcpConnectSection } from "./mcp-connect/sections";
import { teamModule } from "./team/module";
import { TerminalControlSection } from "./terminal-relay/connect-section";
import { terminalRelayGrants } from "./terminal-relay/grants";
import { clearRelayActivity, TerminalRelayStatusWidget } from "./terminal-relay/indicator";
import { thesisModule } from "./thesis/module";
import { askgLockNote } from "./askg/lock-note";
import { loadCloudSiteMode, registerCloudPrompts } from "../../cloud-prompts";
import { registerBuiltinCloudPromptUi } from "./prompt-ui";
import { fireAndForget } from "../../../utils/fire-and-forget";
import { logFailure } from "../../../utils/log-failure";

/**
 * Sync asks the server every few seconds, so it is often the first to hear that the session ended while the app is
 * open. The refusal alone settles nothing: it has the session itself asked about.
 */
async function checkingSession<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      chatController.refreshSession().catch(logFailure("cloud.sync", "Check the session after sync was refused failed"));
    }
    throw error;
  }
}

function createCloudDataModule(): PluginModule {
  return {
    capabilities: createGloomberbCloudCapabilities(createGloomberbCloudProvider()),
    setup(ctx) {
      ctx.registerSyncTransport({
        id: "gloomberb-cloud",
        isAvailable: () => apiClient.getVerifiedSessionIdentity() !== null,
        pullSnapshot: () => checkingSession(apiClient.getSyncSnapshot()),
        pushSnapshot: (snapshot, options) => checkingSession(apiClient.putSyncSnapshot(snapshot, options)),
      });
    },
    dispose() {
      apiClient.dispose();
    },
  };
}

let removeCloudPrompts: (() => void) | null = null;
let removeCloudPromptUi: (() => void) | null = null;

/** Sign-in, upgrade and MCP setup commands, and the email verification and upgrade prompts. */
const cloudAccountModule: PluginModule = {
  slots: {
    "status:widget": () => (
      <>
        <CloudVerificationStatusWidget />
        <CloudUpgradeStatusWidget />
      </>
    ),
  },
  setup: (ctx) => {
    removeCloudPrompts?.();
    removeCloudPrompts = registerCloudPrompts();
    removeCloudPromptUi?.();
    removeCloudPromptUi = registerBuiltinCloudPromptUi();
    fireAndForget(loadCloudSiteMode(), "cloud.site-mode");
    registerCloudAuthCommands(ctx);
    registerCloudUpgradeCommand(ctx);
    registerMcpConnectCommand(ctx);
  },
  dispose: () => {
    removeCloudPromptUi?.();
    removeCloudPromptUi = null;
    removeCloudPrompts?.();
    removeCloudPrompts = null;
  },
};

const ASKG_TEMPLATE_ID = "askg-pane";

/** While Ask Gloom is on, every pane offers to be asked about. */
let removeAskGloomPaneHandler: (() => void) | null = null;
/** Ask as a full view of the desktop app, where the profile turned its tab on. */
let removeAskFullView: (() => void) | null = null;

const askgModule: PluginModule = {
  setup(ctx) {
    // Only the dragged sidebar width is per device; the conversations
    // themselves belong to the account and are read from the cloud.
    askgConversationListStore.attach(ctx.persistence);
    removeAskGloomPaneHandler?.();
    removeAskGloomPaneHandler = registerAskGloomPaneHandler((attachment) => {
      // The pane takes it once it is open: a new conversation with the pane attached.
      requestASKGPaneAttachment(attachment);
      ctx.createPaneFromTemplate(ASKG_TEMPLATE_ID);
    });
    removeAskFullView?.();
    removeAskFullView = registerAskFullView(ctx, ASKG_PANE_ID);
    ctx.registerCommand({
      id: "askg-profile",
      label: "Tell Gloom About You",
      description: "The markets you follow, how you invest, your horizon: Ask Gloom reads it with every question",
      keywords: ["ask", "gloom", "about", "you", "profile", "personal", "markets", "style", "horizon", "assistant", "ai"],
      category: "config",
      execute: () => {
        // Ask Gloom asks once it is open: on its tab where that is on, else in its window.
        requestASKGProfileEdit();
        ctx.createPaneFromTemplate(ASKG_TEMPLATE_ID);
      },
    });
  },
  dispose() {
    removeAskGloomPaneHandler?.();
    removeAskGloomPaneHandler = null;
    removeAskFullView?.();
    removeAskFullView = null;
  },
  panes: [{
    id: ASKG_PANE_ID,
    reportFreshness: { status: "not-a-feed", basis: "generated answer", local: true },
    reportLockNote: askgLockNote,
    // Without a session the wall is all there is, so `fn ASKG` prints it at once, and the catalog says so.
    signInWall: true,
    reportRequirements: ["Free Gloom sign-in"],
    name: "Ask Gloom",
    personalData: "messages",
    icon: "K",
    component: ASKGPane,
    defaultPosition: "right",
    defaultMode: "floating",
    utilityWindow: true,
    defaultFloatingSize: { width: 96, height: 32 },
    portableShare: {
      // A conversation and the panes it read are personal to the account.
      private: { title: true, params: true, settings: true, state: true },
    },
  }],
  paneTemplates: [{
    id: ASKG_TEMPLATE_ID,
    paneId: ASKG_PANE_ID,
    label: "Ask Gloom",
    description: "Ask a question about your panes and watch the tools Gloom runs",
    keywords: ["ask", "gloom", "assistant", "ai", "question", "askg"],
    shortcut: { prefix: "ASKG", argPlaceholder: "question", argKind: "text" },
    // createInstance asks the open pane a question, so catalog discovery must not run it with a sample one.
    catalogSettings: {},
    createInstance: (context, options) => {
      // With the Ask tab on, a normal open goes there; Shift+Enter (`forceNewPane`)
      // still opens an independent floating Ask Gloom pane for concurrent questions.
      if (!options?.forceNewPane && openAskFullView()) {
        askGloomQuestion(options?.arg ?? "");
        return null;
      }
      const existingMain = context.layout.instances.some((entry) => entry.instanceId === "askg:main");
      const instanceId = options?.forceNewPane && existingMain
        ? `askg:${globalThis.crypto.randomUUID().slice(0, 8)}`
        : "askg:main";
      // The question is handed to the pane directly, so it is never persisted
      // with the layout and never replayed on the next launch.
      askGloomQuestion(options?.arg ?? "", options?.forceNewPane ? instanceId : undefined);
      // One assistant by default: a second question focuses the conversation already open
      // instead of stacking another pane unless a new pane was requested.
      return { placement: "floating", instanceId };
    },
  }],
};

/**
 * Remote control from the Gloom Cloud MCP: which assistants were approved live with the profile, and
 * the status chip shows one at work.
 */
let removeTerminalControlSection: (() => void) | null = null;
let unsubscribeRelayAccount: (() => void) | null = null;

function verifiedRelayAccountId(): string | null {
  return apiClient.isVerified() ? apiClient.getConfirmedDisplayUser()?.id ?? null : null;
}

const terminalRelayModule: PluginModule = {
  slots: {
    "status:widget": () => <TerminalRelayStatusWidget />,
  },
  setup(ctx) {
    let activeAccountId = verifiedRelayAccountId();
    terminalRelayGrants.attach(ctx.persistence, activeAccountId);
    unsubscribeRelayAccount?.();
    unsubscribeRelayAccount = apiClient.subscribeCurrentUser(() => {
      const nextAccountId = verifiedRelayAccountId();
      if (nextAccountId === activeAccountId) return;
      activeAccountId = nextAccountId;
      terminalRelayGrants.setAccount(nextAccountId);
      clearRelayActivity();
    });
    removeTerminalControlSection?.();
    removeTerminalControlSection = registerMcpConnectSection({
      id: "terminal-control",
      order: 10,
      Component: TerminalControlSection,
    });
  },
  dispose() {
    unsubscribeRelayAccount?.();
    unsubscribeRelayAccount = null;
    removeTerminalControlSection?.();
    removeTerminalControlSection = null;
    clearRelayActivity();
    terminalRelayGrants.detach();
  },
};

export function createGloomberbCloudPlugin(): GloomPlugin {
  return composeBuiltinPlugin({
    id: "gloomberb-cloud",
    name: "Gloom Cloud",
    version: "1.0.0",
    description: "Free market, macro, and chat services. Chat requires signup.",
    toggleable: true,
    order: 10,
    modules: [
      createCloudDataModule(),
      chatModule,
      teamModule,
      thesisModule,
      accountManagementModule,
      cloudAccountModule,
      askgModule,
      terminalRelayModule,
    ],
  });
}
