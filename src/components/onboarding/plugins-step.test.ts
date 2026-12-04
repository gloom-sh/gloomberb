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
  test("matches the web-bundled vertical plugin packs 1-to-1", () => {
    const onboardingDirs = ONBOARDING_RECOMMENDED_PLUGINS.map((plugin) => plugin.directory).sort();
    expect(onboardingDirs).toEqual([...WEB_BUNDLED_PLUGIN_PACKAGES].sort());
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

  test("installs selected plugins sequentially with registry pins, activates them, and notifies once on completion", async () => {
    const { host, notifications, activated } = createFakeHost(["polls"]);
    const installCalls: Array<{ repo: string; pin?: PluginPin }> = [];
    const manager: PluginManager = {
      async install(repo, pin) {
        installCalls.push({ repo, pin });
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
      loadPins: async () => new Map([["world-map", { ref: "v1.2.0", commit: "a".repeat(40) }]]),
    });

    expect(installCalls).toEqual([
      { repo: "gloom-sh/gloom-map", pin: { ref: "v1.2.0", commit: "a".repeat(40) } },
      { repo: "gloom-sh/gloom-bio", pin: undefined },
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
    const manager: PluginManager = {
      async install(repo) {
        if (repo.endsWith("gloom-bio")) return { ok: false, error: "git clone failed" };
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
      loadPins: async () => new Map(),
    });

    expect(summary).toEqual({ installed: ["World Map", "Power & Grid"], failed: ["Bio & FDA"], restart: false });
    expect(notifications.at(-1)).toEqual({
      type: "error",
      body: "Installed 2 plugins; 1 failed (Bio & FDA). Install anytime from Plugins.",
    });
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
      loadPins: async () => new Map(),
    });

    expect(summary).toEqual({ installed: ["World Map"], failed: [], restart: true });
    expect(notifications.at(-1)).toEqual({
      type: "info",
      body: "Installed World Map. Restart to finish.",
    });
  });
});
