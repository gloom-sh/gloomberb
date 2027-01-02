import {
  setConfigStoreHost,
  type ConfigStoreHost,
} from "../../data/config/store";
import {
  createNewProfileConfig,
  normalizeConfigForSave,
  normalizeLoadedConfig,
} from "../../data/config/store/normalize";
import { parseSharedConfig, SharedConfigChanges, type SharedConfigChange } from "../../data/config/store/shared-changes";
import { diffSharedConfig } from "../../data/config/store/shared-layout";
import { sameProfileJson, type ProfileJson } from "../../data/profile-merge";
import type { AppConfig } from "../../types/config";
import { withResearchWorkspace, type WorkspaceScreen as BrowserScreen } from "../../layout/research-workspace";
export type { WorkspaceScreen as BrowserScreen } from "../../layout/research-workspace";
import { markStarter, starterFingerprint } from "../../layout/starter-layout";
import { isLayoutConfig } from "../../data/config/layout";
import { researchEntryFromSearch } from "../../app/runtime/research-entry";
import { resetBrowserResources } from "./resource-db";
import { BROWSER_SAVED_DATA_KEY, BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { TabStorage, tabStorage } from "./tab-storage";
import { stopBootFrameRecorders } from "../dom/boot-frame";
import { isRecord } from "../../utils/guards";
import { logFailure } from "../../utils/log-failure";

export const BROWSER_DATA_DIR = "browser://local";
const HIDDEN_TAB_WAIT_MS = 1_000;

function browserReady(config: AppConfig): AppConfig {
  return { ...config, onboardingComplete: true, onboardingProgress: undefined };
}

function createBrowserDefaultConfig(dataDir: string, search = "", screen?: BrowserScreen): AppConfig {
  const config = createNewProfileConfig(dataDir);
  const entry = researchEntryFromSearch(search) ?? { symbol: "NVDA", tab: "overview" };
  const starter = withResearchWorkspace(config, screen, entry);
  // Two first visits may have different screen widths as well as tickers.
  starter.layouts = starter.layouts.map(tab => tab.layout.starterFingerprint ? tab : { ...tab, layout: markStarter(tab.layout) });
  return browserReady(starter);
}

/** `screen` is read when the starter workspace is made (a first visit, or a reset), so it fits the window then. */
export function createBrowserConfigStore(browserStorage: StorageLike, search = "", screen?: () => BrowserScreen): ConfigStoreHost {
  const storage = browserStorage instanceof TabStorage ? browserStorage : new TabStorage(browserStorage);
  // The config is one blob that every open tab holds a copy of and saves.
  const shared = new SharedConfigChanges({ ownView: true, keepEdited: true });
  /**
   * The config as this tab last loaded or saved it, with the other tabs' changes since: what a save is compared
   * with to find what this tab changed. The saved blob differs from it by how other tabs looked at it last.
   */
  let mine = "";
  shared.listeners.add((change) => {
    const held = parseSharedConfig(mine);
    if (held !== undefined) mine = JSON.stringify(change.apply(held));
  });

  const read = (): string | null => {
    try {
      return storage.getItem(BROWSER_STORAGE_KEYS.config);
    } catch {
      // Intentional ignore: storage the page cannot read holds no config; the tab keeps its own copy in memory.
      return null;
    }
  };
  const write = (contents: string) => {
    storage.setItem(BROWSER_STORAGE_KEYS.config, contents, mine || undefined);
    shared.known = mine = contents;
  };
  /** Finds what another tab saved. */
  const check = (): string | null => {
    const saved = read();
    if (saved !== null && shared.known === null) {
      // Two first visits, each on a starter workspace made for its own link and window: this tab keeps its own.
      const starter = parseSharedConfig(mine);
      const first = parseSharedConfig(saved);
      if (isRecord(starter) && isRecord(first) && Array.isArray(starter.layouts) && Array.isArray(first.layouts)) {
        // Ignore only differences between factory tabs. The first save
        // can already contain user additions or a whole cloud workspace.
        const defaults = first.layouts.filter(tab => isRecord(tab) && !tab.id && tab.nameIsDefault
          && isLayoutConfig(tab.layout) && tab.layout.starterFingerprint === starterFingerprint(tab.layout));
        const layouts = starter.layouts.map(tab =>
          defaults.find(other => isRecord(other) && isRecord(tab) && other.name === tab.name) ?? tab);
        if (isRecord(layouts[0])) shared.known = JSON.stringify({ ...starter, layouts, layout: layouts[0].layout });
      }
    }
    shared.note(saved);
    return saved;
  };
  /** Writes only what this tab changed over what is saved. A tab alone writes its copy as it is. */
  const save = (config: AppConfig) => {
    const contents = JSON.stringify(config);
    const held = shared.held(config);
    const saved = check();
    if (saved === null || (saved === mine && held === shared.count)) {
      if (saved !== contents) write(contents);
      return;
    }
    const next = shared.fold(JSON.parse(contents) as ProfileJson, held);
    const before = parseSharedConfig(mine);
    const stored = parseSharedConfig(saved);
    if (before === undefined || stored === undefined) {
      write(JSON.stringify(next));
      return;
    }
    const merged = diffSharedConfig(before, next).apply(stored, { conflicts: "take" });
    if (merged !== stored) write(JSON.stringify(merged));
    // Back to one copy, unless another tab's view of it is the one saved.
    mine = sameProfileJson(merged, next) ? shared.known! : JSON.stringify(next);
  };

  return {
    async getDataDir() { return BROWSER_DATA_DIR; },
    async loadConfig(dataDir) {
      const contents = read();
      const saved = contents === null ? undefined : parseSharedConfig(contents);
      const loadable = !!saved && typeof saved === "object" && !Array.isArray(saved);
      const config = loadable
        ? browserReady(normalizeLoadedConfig(saved, dataDir).config)
        : createBrowserDefaultConfig(dataDir, search, screen?.());
      shared.known = loadable ? contents : null;
      mine = contents !== null && loadable ? contents : JSON.stringify(normalizeConfigForSave(config));
      return shared.mark(config);
    },
    isWorkspaceCurrent: config => !storage.leaveIfReplaced() && !shared.isReplaced(config),
    turnToReplaceWorkspace() {
      if (storage.isInMemory) {
        // Another account starts from what is saved, which may be its own.
        storage.leave();
        return Promise.resolve();
      }
      // Every open tab hears of a sign-in or a log-out: the one in view replaces the workspace, and the rest reload.
      return globalThis.document?.hidden ? new Promise<void>((resolve) => { setTimeout(resolve, HIDDEN_TAB_WAIT_MS); }) : undefined;
    },
    workspaceReplaced(config) { shared.markReplacement(config); },
    keepWorkspaceInMemory() { return storage.keepInMemory(); },
    async saveConfig(config, options) {
      const next = normalizeConfigForSave(browserReady({ ...config, dataDir: BROWSER_DATA_DIR }));
      if (options?.replaceWorkspace) {
        const contents = JSON.stringify(next);
        // All but the boot frame, which shows the workspace before, is this browser's, whoever is signed in.
        const kept = [BROWSER_STORAGE_KEYS.session, BROWSER_STORAGE_KEYS.resources].map((key) => [key, storage.getItem(key)] as const);
        const tickers = storage.getItem(BROWSER_STORAGE_KEYS.tickers);
        storage.replace({
          [BROWSER_STORAGE_KEYS.config]: contents,
          ...(tickers !== null && { [BROWSER_STORAGE_KEYS.tickers]: tickers }),
        }, { keepsPluginState: true });
        shared.replace(mine = contents);
        for (const [key, text] of kept) {
          try { if (text !== null) storage.setItem(key, text); } catch (error) { logFailure("web-config", "Could not keep saved browser data")(error); }
        }
        return;
      }
      // A save asked for before the workspace was replaced, or made from what the app showed then.
      if (shared.isReplaced(next)) {
        if (options?.requirePersistence) throw new Error("The workspace was replaced.");
        logFailure("web-config", "Did not save a config of the workspace that was replaced")(null);
        return;
      }
      try {
        // In memory-only mode this is the account's working copy. Cloud sync
        // needs to publish it even though it cannot outlive this page.
        save(next);
      } catch (error) {
        if (options?.requirePersistence) throw error;
        logFailure("web-config", "Could not save the workspace")(error);
      }
    },
    async initDataDir(dataDir) {
      const config = createBrowserDefaultConfig(dataDir, search, screen?.());
      try { write(JSON.stringify(config)); } catch (error) {
        logFailure("web-config", "Could not save the starter workspace")(error);
      }
      return shared.mark(config);
    },
    async resetAllData(dataDir) {
      // Before the keys go, or the frame saved as the page closes would bring the old layout back.
      stopBootFrameRecorders();
      await resetBrowserResources().catch(logFailure("web-config", "Could not remove cached resources on reset"));
      // These are drawn or fetched again: in a full storage they make room for the starter workspace.
      for (const key of [BROWSER_STORAGE_KEYS.bootFrame, BROWSER_STORAGE_KEYS.session, BROWSER_STORAGE_KEYS.resources]) {
        try { storage.removeItem(key); } catch (error) { logFailure("web-config", "Could not remove saved browser data on reset")(error); }
      }
      try {
        storage.replace({ [BROWSER_STORAGE_KEYS.config]: JSON.stringify(createBrowserDefaultConfig(dataDir, search, screen?.())) });
      } catch (error) {
        // The page makes it as it loads.
        logFailure("web-config", "Could not save the starter workspace on reset")(error);
      }
      storage.leave();
    },
    watchExternalChanges(_dataDir, listener) {
      const report = (change: SharedConfigChange) => listener({ apply: (config) => shared.foldConfig(config, change) });
      // What another tab saved before the app listened.
      check();
      if (shared.last) report(shared.last);
      shared.listeners.add(report);
      const stop = storage.onChange(BROWSER_STORAGE_KEYS.config, () => { check(); });
      return () => {
        stop();
        shared.listeners.delete(report);
      };
    },
    async exportConfig() {
      throw new Error("Config file export is unavailable in the browser.");
    },
    async importConfig() {
      throw new Error("Config file import is unavailable in the browser.");
    },
  };
}

/** False on a first visit, which opens the starter workspace rather than a saved one. */
export function hasSavedBrowserConfig(storage: StorageLike = tabStorage()): boolean {
  try {
    return storage.getItem(BROWSER_STORAGE_KEYS.config) !== null;
  } catch {
    // Intentional ignore: storage the page cannot read holds no config to open, so the starter workspace opens.
    return false;
  }
}

/** True when this browser already holds saved workspace, ticker, sync or session state. */
export function hasSavedBrowserWorkspaceState(storage: StorageLike = tabStorage()): boolean {
  try {
    if ([
      BROWSER_STORAGE_KEYS.config,
      BROWSER_STORAGE_KEYS.tickers,
      BROWSER_STORAGE_KEYS.pluginState,
      BROWSER_STORAGE_KEYS.session,
      BROWSER_STORAGE_KEYS.resources,
    ].some((key) => storage.getItem(key) !== null)) return true;
  } catch {
    // Intentional ignore: storage the page cannot read holds no saved workspace state.
  }
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(BROWSER_SAVED_DATA_KEY) !== null;
  } catch {
    // Intentional ignore: storage the page cannot read holds no saved generation marker.
    return false;
  }
}

/** `screen` gives the window in cells, as the renderer reports it to the dock and Tidy. */
export function installBrowserConfigStore(screen: () => BrowserScreen, storage: StorageLike = tabStorage()): void {
  setConfigStoreHost(createBrowserConfigStore(storage, typeof location !== "undefined" ? location.search : "", screen));
}
