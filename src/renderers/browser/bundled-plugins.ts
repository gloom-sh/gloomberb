import { createElement } from "react";
import { PaneStatusBody } from "../../components/ui/status";
import type { StorageLike } from "../../data/json-storage";
import { skipDuplicatePluginIds } from "../../plugins/duplicates";
import { installPluginHostModules } from "../../plugins/host-modules";
import type { LoadedExternalPlugin } from "../../plugins/loader";
import { pluginFromModule } from "../../plugins/plugin-export";
import type { WebBundledPluginDescriptor } from "../../plugins/web-bundled";
import type { GloomPlugin, PaneDef } from "../../types/plugin";
import { reportCrash } from "../../telemetry/crash-reports";
import { describeBrowserClient, type PageUse, whenPageInUse } from "../../telemetry/crash-reports-dom";
import { debugLog } from "../../utils/debug-log";
import { errorMessage } from "../../utils/errors";
import { restartBrowserForPluginRecovery } from "./deeplink-bridge";

const log = debugLog.createLogger("web-plugins");

/** Loads the plugins compiled into this build (`scripts/web-plugins.ts`). */
declare const __GLOOM_WEB_PLUGINS__: readonly WebBundledPluginDescriptor[] | undefined;

function bundledDescriptors(): readonly WebBundledPluginDescriptor[] {
  // Injected at build time, so it is absent in a test run or any other build.
  return typeof __GLOOM_WEB_PLUGINS__ === "undefined" ? [] : __GLOOM_WEB_PLUGINS__;
}

/** What each browser says when the module file itself could not be fetched, as opposed to a module that loaded and threw. */
const MODULE_FETCH_FAILURE = /dynamically imported module|importing a module script failed/i;
const RETRY_DELAY_MS = 1_000;
const RELOAD_GRACE_MS = 500;
const RELOAD_KEY = "gloomberb.web.bundled-plugins-reloaded";

type ModuleImporter = (url: string) => Promise<unknown>;

interface PluginAttempt {
  descriptor: WebBundledPluginDescriptor;
  retryKey?: string;
}

const importModule: ModuleImporter = (url) => import(/* @vite-ignore */ url);

interface ReloadHost {
  readonly storage: StorageLike;
  reload(): void;
}

const browserReload: ReloadHost = {
  get storage() { return window.sessionStorage; },
  reload: restartBrowserForPluginRecovery,
};

function requestModuleFetchReload(failed: boolean, host: ReloadHost): boolean {
  try {
    const storage = host.storage;
    if (!failed) {
      storage.removeItem(RELOAD_KEY);
      return false;
    }
    if (storage.getItem(RELOAD_KEY) !== null) return false;
    storage.setItem(RELOAD_KEY, "1");
    host.reload();
    return true;
  } catch {
    return false;
  }
}

async function importWithRetry(attempt: PluginAttempt, load: ModuleImporter, delayMs: number): Promise<unknown> {
  const { url } = attempt.descriptor;
  try {
    return await load(url);
  } catch (error) {
    const message = errorMessage(error);
    if (!MODULE_FETCH_FAILURE.test(message)) throw error;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    attempt.retryKey = `r${Date.now().toString(36)}`;
    return load(`${url}${url.includes("?") ? "&" : "?"}retry=${attempt.retryKey}`);
  }
}

function failedPlugin(descriptor: WebBundledPluginDescriptor): GloomPlugin {
  const { id, name, version } = descriptor;
  const panes = descriptor.panes.map((paneId): PaneDef => ({
    id: paneId,
    name: descriptor.panes.length === 1 ? name : paneId.replaceAll("-", " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase()),
    defaultPosition: "right",
    component: () => createElement(PaneStatusBody, {
      error: "Reload the page to try again.",
      errorTitle: "Plugin could not load.",
      retry: { label: "Reload page", onRetry: () => window.location.reload() },
    }),
  }));
  return {
    id, name, version, panes,
    paneTemplates: panes.map((pane) => ({
      id: `${id}-${pane.id}-unavailable`, paneId: pane.id, label: pane.name,
      description: "Plugin could not load.", keywords: [name],
    })),
  };
}

export async function loadWebBundledPlugins(
  descriptors: readonly WebBundledPluginDescriptor[] = bundledDescriptors(),
  { load = importModule, retryDelayMs = RETRY_DELAY_MS, reloadHost = browserReload, pageInUse = whenPageInUse }: {
    load?: ModuleImporter;
    retryDelayMs?: number;
    reloadHost?: ReloadHost;
    /** Calls back once someone uses the page; failed downloads are reported only then. */
    pageInUse?: (onUse: (use: PageUse) => void) => void;
  } = {},
): Promise<LoadedExternalPlugin[]> {
  if (descriptors.length === 0) return [];

  const hostReady = installPluginHostModules();
  const attempts = descriptors.map((descriptor): PluginAttempt => ({ descriptor }));
  const results = await Promise.allSettled(attempts.map(async (attempt) => {
    await hostReady;
    const plugin = pluginFromModule(await importWithRetry(attempt, load, retryDelayMs));
    if (!plugin) throw new Error("Bundle did not export a valid GloomPlugin.");
    return plugin;
  }));

  const fetchFailed = results.some((result) => result.status === "rejected" && MODULE_FETCH_FAILURE.test(errorMessage(result.reason)));
  if (requestModuleFetchReload(fetchFailed, reloadHost)) {
    await new Promise((resolve) => setTimeout(resolve, RELOAD_GRACE_MS));
  }

  // A failed download is reported once someone uses the page. A crawler that
  // renders a link and closes it seconds later never does, whatever its user
  // agent says; a person who clicks, types or stays is reported.
  const heldUntilUse: ((use: PageUse) => void)[] = [];
  const entries = skipDuplicatePluginIds(results.map((result, index) => {
    const { descriptor, retryKey } = attempts[index]!;
    if (result.status === "fulfilled") {
      log.info(`Loaded bundled plugin: ${result.value.id} v${result.value.version ?? "0.0.0"}`);
      return { plugin: result.value, path: descriptor.url };
    }
    const error = errorMessage(result.reason);
    log.error(`Loading ${descriptor.id} failed: ${error}`);
    const { browser, os, automation } = describeBrowserClient();
    const downloadFailed = !!retryKey && MODULE_FETCH_FAILURE.test(error);
    if (automation === "not-detected" || !downloadFailed) {
      const hash = descriptor.url.match(/-([a-f0-9]{16})\.js(?:\?|$)/)?.[1];
      const detail = [
        ...(hash ? [`bundle ${hash}`] : []),
        ...(retryKey ? [`retry=${retryKey}`] : []),
        `browser=${browser}`, `os=${os}`, `automation=${automation}`,
      ].join("; ");
      const context = { kind: "plugin", plugin: descriptor.id } as const;
      if (downloadFailed) heldUntilUse.push((use) => reportCrash(result.reason, { ...context, detail: `${detail}; use=${use}` }));
      else reportCrash(result.reason, { ...context, detail });
    }
    return { plugin: failedPlugin(descriptor), path: descriptor.url, error };
  }));
  if (heldUntilUse.length > 0) {
    pageInUse((use) => {
      for (const report of heldUntilUse) report(use);
    });
  }
  return entries;
}
