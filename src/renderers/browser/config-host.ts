import {
  setConfigStoreHost,
  type ConfigStoreHost,
} from "../../data/config/store";
import {
  normalizeConfigForSave,
  normalizeLoadedConfig,
} from "../../data/config/store/normalize";
import { createDefaultConfig, type AppConfig } from "../../types/config";
import { withResearchWorkspace, type WorkspaceScreen as BrowserScreen } from "../../layout/research-workspace";
export type { WorkspaceScreen as BrowserScreen } from "../../layout/research-workspace";
import { researchEntryFromSearch } from "../../app/runtime/research-entry";
import { resetBrowserResources } from "./resource-db";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "../../data/json-storage";
import { stopBootFrameRecorders } from "../dom/boot-frame";
import { logFailure } from "../../utils/log-failure";

export const BROWSER_DATA_DIR = "browser://local";

function browserReady(config: AppConfig): AppConfig {
  return { ...config, onboardingComplete: true, onboardingProgress: undefined };
}

function createBrowserDefaultConfig(dataDir: string, search = "", screen?: BrowserScreen): AppConfig {
  const config = createDefaultConfig(dataDir);
  const entry = researchEntryFromSearch(search) ?? { symbol: "NVDA", tab: "overview" };
  return browserReady(withResearchWorkspace(config, screen, entry));
}

/** `screen` is read when the starter workspace is made (a first visit, or a reset), so it fits the window then. */
export function createBrowserConfigStore(storage: StorageLike, search = "", screen?: () => BrowserScreen): ConfigStoreHost {
  const data = new SafeJsonStorage<unknown>(storage, BROWSER_STORAGE_KEYS.config, null);
  return {
    async getDataDir() { return BROWSER_DATA_DIR; },
    async loadConfig(dataDir) {
      const saved = data.get();
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
        return createBrowserDefaultConfig(dataDir, search, screen?.());
      }
      return browserReady(normalizeLoadedConfig(saved as Record<string, unknown>, dataDir).config);
    },
    async saveConfig(config, options) {
      const next = normalizeConfigForSave(browserReady({ ...config, dataDir: BROWSER_DATA_DIR }));
      if (options?.replaceWorkspace) {
        try { storage.removeItem(BROWSER_STORAGE_KEYS.bootFrame); } catch (error) {
          logFailure("web-config", "Could not remove saved boot frame on workspace replacement")(error);
        }
        data.setStrict(next);
      } else {
        data.set(next);
      }
    },
    async initDataDir(dataDir) {
      const config = createBrowserDefaultConfig(dataDir, search, screen?.());
      data.set(config);
      return config;
    },
    async resetAllData(dataDir) {
      // Before the keys go, or the frame saved as the page closes would bring the old layout back.
      stopBootFrameRecorders();
      await resetBrowserResources().catch(logFailure("web-config", "Could not remove cached resources on reset"));
      for (const key of Object.values(BROWSER_STORAGE_KEYS)) {
        try { storage.removeItem(key); } catch (error) { logFailure("web-config", "Could not remove saved browser data on reset")(error); }
      }
      data.set(createBrowserDefaultConfig(dataDir, search, screen?.()));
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
export function hasSavedBrowserConfig(storage: StorageLike = localStorage): boolean {
  try {
    return storage.getItem(BROWSER_STORAGE_KEYS.config) !== null;
  } catch {
    // Intentional ignore: storage the page cannot read holds no config to open, so the starter workspace opens.
    return false;
  }
}

/** `screen` gives the window in cells, as the renderer reports it to the dock and Tidy. */
export function installBrowserConfigStore(screen: () => BrowserScreen, storage: StorageLike = localStorage): void {
  setConfigStoreHost(createBrowserConfigStore(storage, typeof location !== "undefined" ? location.search : "", screen));
}
