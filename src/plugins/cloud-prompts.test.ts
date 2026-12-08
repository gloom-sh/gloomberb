import { describe, expect, test } from "bun:test";
import {
  cloudSiteModeUrl,
  GLOOM_CLOUD_PLUGIN_ID,
  isCloudHnMode,
  isCloudPromptsActive,
  isOnboardingUpgradeEnabled,
  loadCloudSiteMode,
  registerCloudPrompts,
  setCloudHnMode,
} from "./cloud-prompts";
import { setSharedRegistryForTests } from "./registry/shared";
import type { PluginRegistry } from "./registry";
import { openCloudUpgradeUrl, refreshCloudChatSession, registerCloudPromptUi, type CloudPromptUiProvider } from "./cloud-ui";
import { runCloudUpgrade } from "./builtin/cloud/cloud-upgrade";
import { apiClient, setCloudApiFetchTransport } from "../api-client";
import { verifiedUser } from "../test-support/cloud-api";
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
      "https://term.gloom.sh/api/site-mode",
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
        getViewportWidth: () => 120,
        placement: "header",
        plan: "plus",
        continueUpgrade: () => {},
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
