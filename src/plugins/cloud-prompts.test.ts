import { GLOOM_CLOUD_PLUGIN_ID } from "../api-client/cloud-switch";
import { describe, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import {
  cloudSiteModeUrl,
  isCloudHnMode,
  isCloudPromptsActive,
  isOnboardingUpgradeEnabled,
  loadCloudSiteMode,
  registerCloudPrompts,
  setCloudHnMode,
} from "./cloud-prompts";
import { setSharedRegistryForTests } from "./registry/shared";
import type { PluginRegistry } from "./registry";
import { openCloudUpgradeUrl, ProWall, refreshCloudChatSession, registerCloudPromptUi, SignInWall, type CloudPromptUiProvider } from "./cloud-ui";
import { runCloudUpgrade } from "./builtin/cloud/cloud-upgrade";
import { registerBuiltinCloudPromptUi } from "./builtin/cloud/prompt-ui";
import { getCurrentPluginTarget, setCurrentPluginTarget } from "./current-target";
import { PluginRenderProvider } from "./runtime";
import { AuthDialogHost } from "../account/auth-dialog";
import { apiClient, setCloudApiFetchTransport } from "../api-client";
import { ANONYMOUS_ID_STORAGE_KEY, initializeDesktopResearchActivity } from "../api-client/research-activity";
import { createOpenTuiTestHarness } from "../renderers/opentui/test-utils";
import { PaneInViewProvider } from "../state/app/activity";
import { verifiedUser } from "../test-support/cloud-api";
import { createTestPluginRuntime } from "../test-support/plugin-runtime";
import { allowTelemetryInTests } from "../test-support/telemetry-guard";
import type { RendererHost } from "../ui";

describe("cloud-prompts injection boundary", () => {
  test("disabling or disposing Gloom Cloud turns off all prompts and onboarding upgrades", () => {
    const dispose = registerCloudPrompts();
    expect(isCloudPromptsActive()).toBe(true);
    expect(isOnboardingUpgradeEnabled()).toBe(true);

    // Turning off gloomberb-cloud in disabledPlugins immediately suppresses prompts.
    expect(isCloudPromptsActive([GLOOM_CLOUD_PLUGIN_ID])).toBe(false);
    expect(isOnboardingUpgradeEnabled([GLOOM_CLOUD_PLUGIN_ID])).toBe(false);

    // Disposing the plugin removes injected prompts even with an empty disabled list.
    dispose();
    expect(isCloudPromptsActive()).toBe(false);
    expect(isOnboardingUpgradeEnabled()).toBe(false);

    // Re-registering restores them cleanly.
    const disposeAgain = registerCloudPrompts();
    expect(isCloudPromptsActive()).toBe(true);
    disposeAgain();
  });

  test("HN mode suppresses onboarding upgrade pitch without disabling Cloud plugin", () => {
    const dispose = registerCloudPrompts();
    expect(isCloudHnMode()).toBe(false);
    expect(isOnboardingUpgradeEnabled()).toBe(true);

    setCloudHnMode(true);
    expect(isCloudHnMode()).toBe(true);
    expect(isCloudPromptsActive()).toBe(true);
    expect(isOnboardingUpgradeEnabled()).toBe(false);

    dispose();
  });

  test("cloudSiteModeUrl uses the same-origin /api proxy on the web build and api.gloom.sh by default", () => {
    expect(cloudSiteModeUrl({ bundled: "https://term.gloom.sh", pageOrigin: "https://term.gloom.sh" })).toBe(
      "https://term.gloom.sh/api/bound/site-mode",
    );
    expect(cloudSiteModeUrl({ bundled: "", envUrl: undefined, pageOrigin: undefined })).toBe(
      "https://api.gloom.sh/site-mode",
    );
    expect(cloudSiteModeUrl({ bundled: "", envUrl: "https://staging.gloom.sh/", pageOrigin: undefined })).toBe(
      "https://staging.gloom.sh/site-mode",
    );
    expect(cloudSiteModeUrl({ bundled: "https://staging.gloom.sh", pageOrigin: "https://term.gloom.sh" })).toBe(
      "https://staging.gloom.sh/site-mode",
    );
  });

  test("loadCloudSiteMode enables HN mode when API reports hn: true and fails open on errors", async () => {
    const requestedUrls: string[] = [];
    const enabled = await loadCloudSiteMode(async (url) => {
      requestedUrls.push(url);
      return Response.json({ hn: true });
    });
    expect(requestedUrls).toEqual([cloudSiteModeUrl()]);
    expect(enabled).toBe(true);
    expect(isCloudHnMode()).toBe(true);
    expect(isOnboardingUpgradeEnabled()).toBe(false);
  });

  test("ignores partial or unbound shared registries without throwing", () => {
    setSharedRegistryForTests({} as unknown as PluginRegistry);
    expect(isCloudPromptsActive()).toBe(true);

    setSharedRegistryForTests({
      getConfig() {
        throw new Error("getConfig is not bound");
      },
    } as unknown as PluginRegistry);
    expect(isCloudPromptsActive()).toBe(true);
    expect(isCloudPromptsActive([GLOOM_CLOUD_PLUGIN_ID])).toBe(false);

    setSharedRegistryForTests(null);
  });

  test("registerCloudPromptUi injects upgrade and chat actions and cleans them up on dispose", () => {
    const opened: Array<[string, string]> = [];
    let refreshed = 0;
    expect(openCloudUpgradeUrl("header")).toBe(false);
    refreshCloudChatSession();
    expect(refreshed).toBe(0);

    const disposePrompts = registerCloudPrompts();
    const provider: CloudPromptUiProvider = {
      SignInWall: () => null,
      ProWall: () => null,
      InlineAuthActions: () => null,
      runUpgrade: async () => {},
      registerOpener: () => () => {},
      openUpgradeUrl: (placement, plan) => { opened.push([placement, plan]); return true; },
      openBillingPortal: async () => {},
      openPlan: () => {},
      refreshChatSession: () => { refreshed += 1; },
    };
    const disposeUi = registerCloudPromptUi(provider);
    expect(openCloudUpgradeUrl("header", "plus")).toBe(true);
    expect(opened).toEqual([["header", "plus"]]);
    refreshCloudChatSession();
    expect(refreshed).toBe(1);

    // Disposing removes the injected provider immediately.
    disposeUi();
    expect(openCloudUpgradeUrl("header")).toBe(false);
    refreshCloudChatSession();
    expect(refreshed).toBe(1);
    disposePrompts();
  });

  test("runCloudUpgrade falls back directly to the Cloud plan page when checkout creation fails", async () => {
    const requestedPaths: string[] = [];
    const openedUrls: string[] = [];
    const disposePrompts = registerCloudPrompts();
    apiClient.setSessionToken("upgrade-fallback-session");
    apiClient.restoreCachedUser({ ...verifiedUser, plan: "free" });
    setCloudApiFetchTransport(async (url) => {
      requestedPaths.push(new URL(url).pathname);
      return Response.json({ message: "Service unavailable" }, { status: 503 });
    });

    try {
      await runCloudUpgrade({
        rendererHost: {
          openExternal: async (url: string) => {
            openedUrls.push(url);
            return true;
          },
        } as unknown as RendererHost,
        dialog: null,
        getViewport: () => ({ width: 120, height: 40 }),
        placement: "header",
        plan: "plus",
        continueUpgrade: async () => {},
      }, { recordIntent: false });
    } finally {
      disposePrompts();
      setCloudApiFetchTransport(null);
      apiClient.dispose();
      apiClient.setSessionToken(null);
      apiClient.restoreCachedUser(null);
    }

    expect(requestedPaths).toEqual(["/stripe/checkout"]);
    expect(openedUrls).toEqual(["https://gloom.sh/cloud?upgrade=plus"]);
  });
});

describe("Cloud wall research activity", () => {
  allowTelemetryInTests();
  const tui = createOpenTuiTestHarness();

  test("the sign-up wall button opens the account dialog when telemetry cannot mint IDs", async () => {
    const previousTarget = getCurrentPluginTarget();
    const originalRandomUUID = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
    const seedVisitor = (id: string | null) => initializeDesktopResearchActivity({
      getItem: (key) => key === ANONYMOUS_ID_STORAGE_KEY ? id : null,
      setItem: () => {},
    });
    setCurrentPluginTarget("web");
    seedVisitor("ad7f3b4e-3201-44eb-84e8-6a987bf9ab91");
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(null);
    const activity = spyOn(apiClient, "recordResearchActivity").mockResolvedValue(undefined);
    const disposePrompts = registerCloudPrompts();
    const disposeUi = registerBuiltinCloudPromptUi();
    try {
      const { root } = await tui.createRoot();
      await act(async () => {
        root.render(createElement(PluginRenderProvider, {
          pluginId: GLOOM_CLOUD_PLUGIN_ID,
          runtime: createTestPluginRuntime(),
          children: createElement(PaneInViewProvider, { value: true },
            createElement(SignInWall, { placement: "sign-up-test", action: "open research" }),
            createElement(AuthDialogHost),
          ),
        }));
      });
      expect(activity.mock.calls.map(([payload]) => payload.event)).toContain("wall_viewed");

      Object.defineProperty(crypto, "randomUUID", {
        configurable: true, value: () => { throw new Error("UUID unavailable"); },
      });
      await tui.clickFrameText("Sign up free");
      await tui.waitForFrameToContain("Create Account");
    } finally {
      if (originalRandomUUID) Object.defineProperty(crypto, "randomUUID", originalRandomUUID);
      else Reflect.deleteProperty(crypto, "randomUUID");
      await tui.destroy();
      disposeUi();
      disposePrompts();
      activity.mockRestore();
      user.mockRestore();
      seedVisitor(null);
      setCurrentPluginTarget(previousTarget);
    }
  });

  test("visible sign-in and Pro walls count one view each per placement, even after remounting", async () => {
    const previousTarget = getCurrentPluginTarget();
    setCurrentPluginTarget("tui");
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue({ ...verifiedUser, id: "wall-view-test" });
    const activity = spyOn(apiClient, "recordResearchActivity").mockResolvedValue(undefined);
    const disposePrompts = registerCloudPrompts();
    const disposeUi = registerBuiltinCloudPromptUi();
    try {
      const { root } = await tui.createRoot();
      const runtime = createTestPluginRuntime();
      const renderWalls = (visible: boolean) => act(async () => {
        root.render(createElement(PluginRenderProvider, { pluginId: GLOOM_CLOUD_PLUGIN_ID, runtime, children:
          createElement(PaneInViewProvider, { value: visible },
            createElement(SignInWall, { placement: "sign-in-test", action: "open research" }),
            createElement(ProWall, { placement: "pro-test", title: "Pro research", message: "Upgrade to open research", width: 80, height: 24 }),
          ),
        }));
      });
      const views = () => activity.mock.calls.flatMap(([payload]) => payload.event === "wall_viewed" ? [[payload.surface, payload.placement]] : []);
      await renderWalls(false);
      expect(views()).toEqual([]);
      await renderWalls(true);
      const expected = [["tui", "sign-in-test"], ["tui", "pro-test"]];
      expect(views()).toEqual(expected);

      await act(async () => { root.render(null); });
      await renderWalls(true);
      expect(views()).toEqual(expected);
    } finally {
      await tui.destroy();
      disposeUi();
      disposePrompts();
      activity.mockRestore();
      user.mockRestore();
      setCurrentPluginTarget(previousTarget);
    }
  });
});
