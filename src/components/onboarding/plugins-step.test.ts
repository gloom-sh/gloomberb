import { describe, expect, test } from "bun:test";
import type { LoadedExternalPlugin } from "../../plugins/loader";
import type { MarketplaceHost, PluginManager, PluginPin } from "../../plugins/marketplace/store";
import { WEB_BUNDLED_PLUGIN_PACKAGES } from "../../plugins/web-bundled";
import {
  defaultSelectedOnboardingPlugins,
  hasInstallableOnboardingPlugins,
  installOnboardingPlugins,
  ONBOARDING_RECOMMENDED_PLUGINS,
  toggleOnboardingPlugin,
} from "./plugins-step";

function createFakeLoadedPlugin(id: string, name: string, directory: string, needsRestart = false): LoadedExternalPlugin {
  return {
    directory,
    path: `/tmp/${directory}`,
    needsRestart,
    plugin: { id, name, version: "1.0.0", register() {} },
  };
}

function createFakeHost(installedIds: string[] = []) {
  const notifications: Array<{ body: string; type: "info" | "success" | "error" }> = [];
  const activated: string[] = [];
  const host: MarketplaceHost = {
    listInstalled: () => installedIds.map((id) => ({
      id,
      name: id,
      version: "1.0.0",
      toggleable: true,
      enabled: true,
      source: "external",
    })),
    setPluginEnabled() {},
    setPluginsEnabled() {},
    async activate(entry) {
      activated.push(entry.plugin.id);
    },
    async deactivate() {},
    contributions: () => ({ panes: [], templates: [], commands: [], capabilities: 0, broker: false }),
    notify(notification) {
      notifications.push(notification);
    },
  };
  return { host, notifications, activated };
}

describe("onboarding recommended plugins", () => {
  test("every onboarding recommended pack is carried in the web build", () => {
    const webBundled = new Set<string>(WEB_BUNDLED_PLUGIN_PACKAGES);
    for (const plugin of ONBOARDING_RECOMMENDED_PLUGINS) {
      expect(webBundled.has(plugin.directory)).toBe(true);
    }
  });

  test("preselects all uninstalled plugins by default and skips the step when none remain or installs are unavailable", () => {
    const empty = new Set<string>();
    expect(defaultSelectedOnboardingPlugins(empty)).toEqual(ONBOARDING_RECOMMENDED_PLUGINS.map((p) => p.id));
    expect(hasInstallableOnboardingPlugins(empty, true)).toBe(true);
    expect(hasInstallableOnboardingPlugins(empty, false)).toBe(false);

    const partial = new Set(["world-map", "polls"]);
    const remaining = defaultSelectedOnboardingPlugins(partial);
    expect(remaining).not.toContain("world-map");
    expect(remaining).not.toContain("polls");
    expect(remaining.length).toBe(ONBOARDING_RECOMMENDED_PLUGINS.length - 2);
    expect(hasInstallableOnboardingPlugins(partial, true)).toBe(true);

    const allInstalled = new Set(ONBOARDING_RECOMMENDED_PLUGINS.map((p) => p.id));
    expect(defaultSelectedOnboardingPlugins(allInstalled)).toEqual([]);
    expect(hasInstallableOnboardingPlugins(allInstalled, true)).toBe(false);
  });

  test("toggles uninstalled plugins in catalog order while ignoring installed or unknown ids", () => {
    const installed = new Set(["world-map"]);
    const initial = defaultSelectedOnboardingPlugins(installed);
    const unchecked = toggleOnboardingPlugin(initial, "bio", installed);
    expect(unchecked).not.toContain("bio");
    expect(toggleOnboardingPlugin(unchecked, "bio", installed)).toEqual(initial);
    expect(toggleOnboardingPlugin(initial, "world-map", installed)).toEqual(initial);
    expect(toggleOnboardingPlugin(initial, "unknown-plugin", installed)).toEqual(initial);
  });

  test("requests reviewed installs by repository and activates them in order", async () => {
    const { host, notifications, activated } = createFakeHost(["polls"]);
    const installCalls: Array<{ repo: string; pin?: PluginPin; reviewed?: boolean }> = [];
    const manager: PluginManager = {
      async install(repo, pin, options) {
        installCalls.push({ repo, pin, reviewed: options?.reviewed });
        const directory = repo.split("/")[1]!;
        return { ok: true, directory };
      },
      async update() { return { ok: true, directory: "" }; },
      async remove() { return { ok: true, directory: "" }; },
      async load(directory) {
        const spec = ONBOARDING_RECOMMENDED_PLUGINS.find((p) => p.directory === directory)!;
        return createFakeLoadedPlugin(spec.id, spec.name, directory);
      },
    };

    const summary = await installOnboardingPlugins(["world-map", "bio", "polls"], {
      manager,
      host,
    });

    expect(installCalls).toEqual([
      { repo: "gloom-sh/gloom-map", pin: undefined, reviewed: true },
      { repo: "gloom-sh/gloom-bio", pin: undefined, reviewed: true },
    ]);
    expect(activated).toEqual(["world-map", "bio"]);
    expect(summary).toEqual({ installed: ["World Map", "Bio & FDA"], failed: [], restart: false });
    expect(notifications).toEqual([
      { type: "info", body: "Installing 2 plugins in the background..." },
      { type: "success", body: "Installed 2 plugins." },
    ]);
  });

  test("reports partial failures cleanly without aborting remaining plugins", async () => {
    const { host, notifications } = createFakeHost();
    const failedIds: string[] = [];
    const manager: PluginManager = {
      async install(repo) {
        if (repo.endsWith("gloom-bio")) return { ok: false, error: "No reviewed commit available" };
        return { ok: true, directory: repo.split("/")[1]! };
      },
      async update() { return { ok: true, directory: "" }; },
      async remove() { return { ok: true, directory: "" }; },
      async load(directory) {
        const spec = ONBOARDING_RECOMMENDED_PLUGINS.find((p) => p.directory === directory)!;
        return createFakeLoadedPlugin(spec.id, spec.name, directory);
      },
    };

    const summary = await installOnboardingPlugins(["world-map", "bio", "power"], {
      manager,
      host,
      recordInstallFailures(ids) { failedIds.push(...ids); },
    });

    expect(failedIds).toEqual(["bio"]);
    expect(summary).toEqual({ installed: ["World Map", "Power & Grid"], failed: ["Bio & FDA"], restart: false });
    expect(notifications.at(-1)).toEqual({
      type: "error",
      body: "Installed 2 plugins; 1 failed (Bio & FDA). Install anytime from Plugins.",
    });
  });

  test("one timeout defers the rest for restore and releases their install locks", async () => {
    const { host } = createFakeHost();
    const attempts: string[] = [];
    const retry: string[] = [];
    const manager: PluginManager = {
      async install(repo) {
        attempts.push(repo);
        return { ok: false, error: "timeout", timedOut: true };
      },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { throw new Error("Unexpected load"); },
    };
    const result = await installOnboardingPlugins(["world-map", "bio", "polls"], {
      manager, host, recordInstallFailures(ids) { retry.push(...ids); },
    });
    expect(attempts).toEqual(["gloom-sh/gloom-map"]);
    expect(retry).toEqual(["world-map", "bio", "polls"]);
    expect(result.failed).toEqual(["World Map", "Bio & FDA", "Polls"]);
    await installOnboardingPlugins(["polls"], { host, manager });
    expect(attempts.at(-1)).toBe("gloom-sh/gloom-polls");
  });

  test("surfaces restart guidance when an installed plugin requires restart", async () => {
    const { host, notifications } = createFakeHost();
    const manager: PluginManager = {
      async install(repo) {
        return { ok: true, directory: repo.split("/")[1]! };
      },
      async update() { return { ok: true, directory: "" }; },
      async remove() { return { ok: true, directory: "" }; },
      async load(directory) {
        return createFakeLoadedPlugin("world-map", "World Map", directory, true);
      },
    };

    const summary = await installOnboardingPlugins(["world-map"], {
      manager,
      host,
    });

    expect(summary).toEqual({ installed: ["World Map"], failed: [], restart: true });
    expect(notifications.at(-1)).toEqual({
      type: "info",
      body: "Installed World Map. Restart to finish.",
    });
  });
});
