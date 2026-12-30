import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { getLanguage, setLanguage } from "../../i18n";
import { installFromMarketplace, manualInstallRunning } from "../../plugins/marketplace/activation";
import { RpcTimeoutError } from "../../utils/rpc-timeout-error";
import { saveOnboardingConfig } from "./wizard-model";
import { displaySeedNotice, withPluginSeedRecord } from "../../app/runtime/plugin-seed";
import { initDataDir, loadConfig } from "../../data/config/store/node";
import { classifyExtractedPlugins, EXTRACTED_PLUGINS, officialPluginsCheck, pluginSeedNotice, seedExtractedPlugins } from "../../plugins/extracted-plugins";
import type { LoadedExternalPlugin } from "../../plugins/loader";
import type { MarketplaceHost, PluginManager, PluginPin } from "../../plugins/marketplace/store";
import { INSTALL_TIMED_OUT } from "../../plugins/running-installs";
import { withOnboardingPluginChoices, withPluginInstallState } from "../../plugins/seed-progress";
import { WEB_BUNDLED_PLUGIN_PACKAGES } from "../../plugins/web-bundled";
import { saveConfigImmediately, scheduleConfigSave } from "../../state/config-save-scheduler";
import { flushPendingPersistence } from "../../state/persist-scheduler";
import { createDefaultConfig } from "../../types/config";
import { deferredPluginNotice } from "./display";
import { queueOnboardingSave } from "./use-onboarding-progress";
import {
  defaultSelectedOnboardingPlugins,
  getInstalledOnboardingPluginIds,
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
  let dataDir: string | undefined;
  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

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
    expect(summary).toEqual({ installed: ["World Map", "Bio & FDA"], failed: [], deferred: [], restart: false });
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
      async record(id, state) { if (state === "failed") failedIds.push(id); },
    });

    expect(failedIds).toEqual(["bio"]);
    expect(summary).toEqual({ installed: ["World Map", "Power & Grid"], failed: ["Bio & FDA"], deferred: [], restart: false });
    expect(notifications.at(-1)).toEqual({
      type: "error",
      body: "Installed 2 plugins; 1 failed (Bio & FDA). Install anytime from Plugins.",
    });
  });

  test("persists the filtered queue before Git, then settles each checkout before the next attempt", async () => {
    const { host, notifications } = createFakeHost(["power"]);
    const root = await mkdtemp(join(tmpdir(), "gloom-onboarding-"));
    dataDir = root;
    let config = await initDataDir(root);
    config.seededPlugins?.push("absorbed:old");
    scheduleConfigSave(config);
    const pending = (current = config) => classifyExtractedPlugins(current, root).pending.map(({ id }) => id).sort();
    const saved = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const manager: PluginManager = {
      async install(repo) {
        attempts.push(repo);
        if (repo.endsWith("gloom-map")) return { ok: true, directory: "gloom-map" };
        stalled.resolve();
        await release.promise;
        return { ok: false, error: "timeout", timedOut: true };
      },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { return createFakeLoadedPlugin("world-map", "World Map", "gloom-map"); },
    };
    const locked = () => getInstalledOnboardingPluginIds({ allPlugins: new Map() }, host);
    const batch = installOnboardingPlugins(["world-map", "bio", "bio", "power", "unknown", "gov", "polls"], {
      manager, host,
      async prepare(ids) {
        config = withPluginInstallState(config, ids, "pending");
        await saved.promise;
        await saveConfigImmediately(config);
      },
      async record(id, state) {
        config = withPluginInstallState(config, [id], state);
        await saveConfigImmediately(config);
      },
    });
    await Promise.resolve();
    expect(attempts).toEqual([]);
    expect(locked()).toEqual(new Set(["power", "world-map", "bio", "gov", "polls"]));
    expect(pending()).toEqual(["bio", "gov", "polls", "world-map"]);
    saved.resolve();
    await stalled.promise;
    // Quitting now leaves exactly these choices for the next launch, even
    // if the user has already removed the first successful install.
    await flushPendingPersistence();
    const interrupted = await loadConfig(root);
    expect(pending(interrupted)).toEqual(["bio", "gov", "polls"]);
    expect(interrupted.pluginSeedFailure).toBeUndefined();
    config = { ...config, onboardingComplete: true, recentTickers: ["AAPL"] };
    release.resolve();
    expect(await batch).toEqual({
      installed: ["World Map"], failed: ["Bio & FDA"], deferred: ["Government Awards & Congress", "Polls"], restart: false,
    });
    expect(attempts).toEqual(["gloom-sh/gloom-map", "gloom-sh/gloom-bio"]);
    config = await loadConfig(root);
    expect(pending()).toEqual(["bio", "gov", "polls"]);
    expect(config.pluginSeedFailure?.plugins).toEqual(["bio"]);
    expect(officialPluginsCheck(config, { gitMissing: () => false, pluginsDir: root })?.detail)
      .toContain("could not install Bio & FDA. Deferred: Polls and Government Awards & Congress.");
    expect(config.seededPlugins).toContain("absorbed:old");
    expect(config.onboardingComplete).toBe(true);
    expect(config.recentTickers).toEqual(["AAPL"]);
    expect(notifications.at(-1)?.body).toContain("1 failed (Bio & FDA)");
    expect(notifications.at(-1)?.body).toContain("Deferred until next launch: Government Awards & Congress, Polls.");
    expect(locked()).toEqual(new Set(["power"]));
  });

  test("a checkout racing the final setup save keeps completion, unrelated failures and settings", async () => {
    const queue = { current: Promise.resolve() };
    const finishing = Promise.withResolvers<void>();
    let config = withPluginInstallState({
      ...createDefaultConfig(":memory:"),
      seededPlugins: EXTRACTED_PLUGINS.map(({ id }) => id).filter((id) => id !== "tv"),
      pluginSeedFailure: { plugins: ["tv"], gitMissing: false },
    }, ["bio", "polls"], "pending");
    const finish = queueOnboardingSave(queue, async () => {
      await finishing.promise;
      config = { ...config, onboardingComplete: true, recentTickers: ["AAPL"] };
    });
    const installed = queueOnboardingSave(queue, async () => {
      config = withPluginInstallState(config, ["bio"], "installed");
    });
    await Promise.resolve();
    expect(config.seededPlugins).not.toContain("bio");
    finishing.resolve();
    await Promise.all([finish, installed]);
    expect(config.onboardingComplete).toBe(true);
    expect(config.recentTickers).toEqual(["AAPL"]);
    expect(config.pluginSeedFailure?.plugins).toEqual(["tv"]);
    expect(config.seededPlugins).toContain("bio");
    expect(config.seededPlugins).not.toContain("polls");
  });

  test("a late restore leaves new choices pending and a manual retry settled", async () => {
    const all = EXTRACTED_PLUGINS.map(({ id }) => id);
    const config = { ...createDefaultConfig(":memory:"), seededPlugins: all.filter((id) => id !== "bio" && id !== "gov") };
    const attempts: string[] = [];
    const deferred: string[] = [];
    const result = await seedExtractedPlugins(config, async (repo) => {
      attempts.push(repo);
      throw Object.assign(new Error("timeout"), { code: INSTALL_TIMED_OUT });
    }, ":memory:", (id, _installed, skipped) => { if (skipped) deferred.push(id); });
    expect(deferred).toEqual(["gov"]);
    expect(attempts).toEqual(["gloom-sh/gloom-bio"]);
    expect(result.failed).toEqual(["bio"]);
    const chosen = withPluginInstallState(config, ["polls"], "pending");
    const retried = withPluginInstallState(chosen, ["bio"], "installed");
    const merged = withPluginSeedRecord(retried, {
      seededPlugins: result.seeded, pluginSeedFailure: { plugins: result.failed, gitMissing: false },
    }, [
      { id: "bio", name: "Bio & FDA", state: "failed" },
      { id: "gov", name: "Government Awards & Congress", state: "deferred" },
    ]) ?? retried;
    expect(merged.pluginSeedFailure).toBeUndefined();
    expect(classifyExtractedPlugins(merged, ":memory:").pending.map(({ id }) => id)).toEqual(["polls", "gov"]);
    expect(deferredPluginNotice(["Polls"], "zh-CN")).toContain("下次启动时安装：Polls");
  });

  test("rerunning setup clears unticked failures and deferrals but leaves unoffered plugins alone", async () => {
    const { host } = createFakeHost(["power"]);
    let config = withPluginInstallState({
      ...createDefaultConfig(":memory:"),
      seededPlugins: EXTRACTED_PLUGINS.map(({ id }) => id),
    }, ["bio", "polls", "tv", "power", "gov"], "pending");
    config = withPluginInstallState(config, ["bio", "tv"], "failed");
    const manager: PluginManager = {
      async install() { throw new Error("Nothing selected"); },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { return null; },
    };
    await installOnboardingPlugins([], {
      host, manager, lockedIds: new Set(["gov"]),
      async prepare(ids, declined) {
        config = withOnboardingPluginChoices(config, ids, declined);
      },
    });
    expect(classifyExtractedPlugins(config, ":memory:").pending.map(({ id }) => id)).toEqual(["tv", "gov", "power"]);
    expect(config.pluginSeedFailure?.plugins).toEqual(["tv"]);
  });

  test("the queue leaves a manual install in progress to Plugins without reporting a failure", async () => {
    const { host, notifications } = createFakeHost();
    const manual = Promise.withResolvers<void>();
    const calls: string[] = [];
    const manager: PluginManager = {
      async install(repo, _pin, options) {
        calls.push(repo);
        if (options?.reviewed) return { ok: false, error: "Plugin already exists" };
        await manual.promise;
        return { ok: true, directory: "gloom-bio" };
      },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { return createFakeLoadedPlugin("bio", "Bio & FDA", "gloom-bio"); },
    };
    const installing = installFromMarketplace("gloom-sh/gloom-bio", undefined, host, manager);
    const summary = await installOnboardingPlugins(["bio"], { host, manager });
    manual.resolve();
    expect((await installing).ok).toBe(true);
    expect(manualInstallRunning("gloom-sh/gloom-bio")).toBe(false);
    expect(calls).toEqual(["gloom-sh/gloom-bio"]);
    expect(summary.failed).toEqual([]);
    expect(notifications.some((notice) => notice.type === "error")).toBe(false);
  });

  test("a second setup batch waits for the previous checkout to finish", async () => {
    const { host } = createFakeHost();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const manager: PluginManager = {
      async install(repo) {
        order.push(repo);
        started.resolve();
        await release.promise;
        return { ok: false, error: "offline" };
      },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { return null; },
    };
    const first = installOnboardingPlugins(["bio"], { host, manager });
    await started.promise;
    const second = installOnboardingPlugins(["polls"], { host, manager });
    await Bun.sleep(0);
    order.push("released");
    release.resolve();
    await first;
    await second;
    expect(order).toEqual(["gloom-sh/gloom-bio", "released", "gloom-sh/gloom-polls"]);
  });

  test("a missing RPC response defers the unresolved checkout and the rest of its batch", async () => {
    const { host } = createFakeHost();
    const calls: string[] = [];
    const manager: PluginManager = {
      async install(repo) {
        calls.push(repo);
        throw new RpcTimeoutError("Request timed out", { elapsedMs: 720_000, limitMs: 720_000, report: "plugins.install" });
      },
      async update() { throw new Error("Unexpected update"); },
      async remove() { throw new Error("Unexpected removal"); },
      async load() { return null; },
    };
    const summary = await installOnboardingPlugins(["bio", "polls"], { host, manager });
    expect(calls).toEqual(["gloom-sh/gloom-bio"]);
    expect(summary.failed).toEqual([]);
    expect(summary.deferred).toEqual(["Bio & FDA", "Polls"]);
  });

  test("an immediate plugin save keeps recent tickers from a superseded debounced write", async () => {
    const root = await mkdtemp(join(tmpdir(), "gloom-onboarding-"));
    dataDir = root;
    const config = await initDataDir(root);
    const state = { recentTickers: ["NVDA", "AAPL"] };
    scheduleConfigSave(() => ({ ...config, ...state }));
    await saveOnboardingConfig(withPluginInstallState(config, ["bio"], "pending"), state);
    await flushPendingPersistence();
    const saved = await loadConfig(root);
    expect(saved.recentTickers).toEqual(state.recentTickers);
    expect(saved.seededPlugins).not.toContain("bio");
  });

  test("the startup notice uses the view language for both failures and deferrals", () => {
    const previous = getLanguage();
    try {
      setLanguage("en");
      const notice = pluginSeedNotice({ plugins: ["bio"], gitMissing: false }, undefined)!;
      setLanguage("zh-CN");
      const shown = displaySeedNotice(notice, [
        { id: "bio", name: "Bio & FDA", state: "failed" },
        { id: "polls", name: "Polls", state: "deferred" },
      ]);
      expect(shown.body).toContain("无法安装 Bio & FDA");
      expect(shown.body).toContain("下次启动时安装：Polls");
      const missing = { plugins: ["bio"], gitMissing: true };
      const windows = pluginSeedNotice(missing, missing, "win32")!;
      expect(displaySeedNotice(windows, [{ id: "bio", name: "Bio & FDA", state: "failed" }]).body)
        .toContain("请先安装 Git for Windows");
      expect(pluginSeedNotice(missing, missing, "linux")).toBe("git");
      const same = { ...missing, gitMissing: false };
      expect(pluginSeedNotice(same, same)).toBeNull();
    } finally {
      setLanguage(previous);
    }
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

    expect(summary).toEqual({ installed: ["World Map"], failed: [], deferred: [], restart: true });
    expect(notifications.at(-1)).toEqual({
      type: "info",
      body: "Installed World Map. Restart to finish.",
    });
  });
});
