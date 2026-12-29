import type { PluginStateSetEntry, PluginStateStore } from "../data/plugin-state-store";
import type { ResourceStore } from "../data/resource-store";
import type { SessionStore } from "../data/session-store";
import type { TickerRepository } from "../data/ticker-repository";
import type { StoredTickerKeys } from "../data/ticker-writes";
import type { MarketDataCoordinator } from "../market-data/coordinator";
import type { LoadedExternalPlugin } from "../plugins/loader";
import type { PluginRegistry } from "../plugins/registry";
import type { AppConfig } from "../types/config";
import type { DataProvider } from "../types/data-provider";
import type { GloomPlugin } from "../types/plugin";
import type { TickerRecord } from "../types/ticker";

export type AppPluginStateStorePort = Pick<
  PluginStateStore,
  "get" | "set" | "delete" | "keys" | "clear"
> & Partial<Pick<PluginStateStore, "getStrict">> & {
  readonly shared?: boolean;
  /** Every entry in one write, or none. */
  setMany?(entries: PluginStateSetEntry[]): void;
  setManyStrict?(entries: PluginStateSetEntry[]): void | Promise<void>;
};

export type AppResourceStorePort = Pick<ResourceStore, "get" | "list" | "set" | "delete" | "setProResourceAccess">;
export type AppSessionStorePort = Pick<SessionStore, "get" | "set" | "delete">;

export interface AppPersistencePort {
  pluginState: AppPluginStateStorePort;
  resources: AppResourceStorePort;
  sessions: AppSessionStorePort;
  close(): void;
}

export type AppTickerRepositoryPort = Pick<
  TickerRepository,
  "loadAllTickers" | "loadTicker" | "saveTicker" | "createTicker" | "deleteTicker"
> & {
  /** The rows saved under any of these keys, in one read: a desktop window asks its backend once. */
  loadTickers?(symbols: readonly string[]): Promise<TickerRecord[]>;
  /** The keys of every stored row, one the app does not hold or could not read included; rejects when they cannot be read. */
  storedTickers?(): Promise<StoredTickerKeys>;
  /** Some rows are in memory alone. */
  hasUnsavedRows?(): boolean;
  /** Every row at once, saved together with the config `saveConfig` writes. */
  replaceAll?(tickers: readonly TickerRecord[], saveConfig?: () => Promise<void>): void | Promise<void>;
  /** Every saved row, with the edits in `held`, the app's own, that are not saved. */
  loadAllWithEdits?(held: Iterable<TickerRecord>): Promise<TickerRecord[]>;
};

export interface AppRuntimeServices {
  persistence: AppPersistencePort;
  tickerRepository: AppTickerRepositoryPort;
  dataProvider: DataProvider;
  marketData: MarketDataCoordinator;
  pluginRegistry: PluginRegistry;
  ready: Promise<void>;
  destroy(): void;
}

export interface AppServicesFactoryOptions {
  config: AppConfig;
  plugins: readonly GloomPlugin[];
  /** The entries behind the external plugins in `plugins`. */
  externalPlugins?: readonly LoadedExternalPlugin[];
}

export type AppServicesFactory = (options: AppServicesFactoryOptions) => AppRuntimeServices;
