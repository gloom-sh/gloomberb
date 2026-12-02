import type { DataProvider } from "../../types/data-provider";
import type { PluginRegistry } from "./index";

let sharedMarketData: DataProvider | undefined;
let sharedRegistry: PluginRegistry | undefined;

export function getSharedMarketData(): DataProvider | undefined { return sharedMarketData; }
export function getSharedRegistry(): PluginRegistry | undefined { return sharedRegistry; }

export function setSharedMarketDataForTests(provider: DataProvider | undefined): void {
  sharedMarketData = provider;
}

export function setSharedRegistryForTests(registry: PluginRegistry | undefined): void {
  sharedRegistry = registry;
}

export function bindSharedRegistry(registry: PluginRegistry, marketData: DataProvider): void {
  sharedMarketData = marketData;
  sharedRegistry = registry;
}

export function releaseSharedRegistry(registry: PluginRegistry, marketData: DataProvider): void {
  if (sharedRegistry === registry) {
    sharedRegistry = undefined;
    if (sharedMarketData === marketData) sharedMarketData = undefined;
  }
}

/** A research tab as a command knows it: what `--tab` may name. */
export interface KnownResearchTab {
  id: string;
  name: string;
  /** Its names for other kinds of instrument (`instrumentNames`), which `--tab` may name too. */
  otherNames?: readonly string[];
}

let discoveredResearchTabs: readonly KnownResearchTab[] = [];

/**
 * The research tabs a command's plugins registered as it read its catalog
 * (`createPaneCatalog`), where no registry runs. `fn DES --tab` is checked
 * against them before any pane opens.
 */
export function setDiscoveredResearchTabs(tabs: readonly KnownResearchTab[]): void {
  discoveredResearchTabs = tabs;
}

/** The research tabs the plugins registered: the app's registry's, else the ones a command's catalog found; empty when neither ran. */
export function knownResearchTabs(): readonly KnownResearchTab[] {
  return sharedRegistry ? [...sharedRegistry.tickerResearchTabs.values()].map((tab) => ({ id: tab.id, name: tab.name,
    otherNames: Object.values(tab.instrumentNames ?? {}) })) : discoveredResearchTabs;
}
