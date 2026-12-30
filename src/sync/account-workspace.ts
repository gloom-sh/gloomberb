import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { materializeDetachedLayouts } from "../core/state/app/layout";
import { workspaceHost } from "../data/config/store";
import { settleTickerWrites } from "../data/ticker-writes";
import { saveConfigImmediately } from "../state/config-save-scheduler";
import { createDefaultConfig, type AppConfig } from "../types/config";
import type { TickerRecord } from "../types/ticker";

const workspaceFields = [
  "layout", "layouts", "activeLayoutIndex", "portfolios", "watchlists", "brokerInstances", "pluginConfig",
  "baseCurrency", "recentTickers", "recentCommands", "portfolioCurrenciesAdopted", "chartPreferences",
  "theme", "disabledPlugins", "disabledSources", "valueFlashingEnabled", "refreshIntervalMinutes",
] as const satisfies readonly (keyof AppConfig)[];

export interface WorkspaceHistory {
  baseline: Record<string, unknown>;
  memos: Record<string, unknown>;
  /** Acknowledged ticker writes belonging to the pending collections memo, if any. */
  adoptionProgress?: { batch: string; count: number };
}

export interface AccountWorkspace extends WorkspaceHistory {
  config: Pick<AppConfig, (typeof workspaceFields)[number]>;
  tickers: TickerRecord[];
}

export interface AccountWorkspaceStore {
  createdAccount(): string | null;
  clearCreation(): Promise<void>;
  owner(): string | null | undefined;
  pending(): { accountId: string | null } | null;
  archive(accountId: string): AccountWorkspace | null;
  begin(to: string | null, outgoing?: { accountId: string; workspace: AccountWorkspace }): Promise<void>;
  finish(accountId: string | null, history: WorkspaceHistory): Promise<void>;
  /** Keeps what is stored for listings that cannot be read, beside the workspaces, as those are replaced. */
  setAside(listings: Record<string, string>): Promise<void>;
}

export function isAccountWorkspaceBlocked(store: AccountWorkspaceStore, accountId: string | null): boolean {
  const owner = store.owner();
  return store.pending() !== null || (owner !== undefined && owner !== accountId);
}

export function workspaceConfig(config: AppConfig): AccountWorkspace["config"] {
  return Object.fromEntries(workspaceFields.map((key) => [key, config[key]])) as AccountWorkspace["config"];
}

export async function installAccountWorkspace(
  config: AppConfig,
  workspace: AccountWorkspace | null,
  repository: AppTickerRepositoryPort,
  setAside: AccountWorkspaceStore["setAside"],
): Promise<{ config: AppConfig; tickers: Map<string, TickerRecord> }> {
  const defaults = createDefaultConfig(config.dataDir);
  const next = materializeDetachedLayouts({
    ...config,
    ...workspaceConfig({ ...defaults, portfolios: [], watchlists: [] }),
    ...workspace?.config,
  });
  const tickers = new Map((workspace?.tickers ?? []).map((ticker) => [ticker.metadata.ticker, ticker]));
  await settleTickerWrites(repository);
  const saveConfig = () => saveConfigImmediately(next, { replaceWorkspace: true });
  // One nobody can read would keep this account's own from being saved. The other's comes back from its cloud copy.
  const unread = (await repository.storedTickers?.())?.unread ?? {};
  if (Object.keys(unread).length > 0) await setAside(unread);
  if (repository.replaceAll) {
    await repository.replaceAll([...tickers.values()], saveConfig);
  } else {
    for (const ticker of await repository.loadAllTickers()) {
      if (!tickers.has(ticker.metadata.ticker)) await repository.deleteTicker(ticker.metadata.ticker);
    }
    for (const symbol of Object.keys(unread)) await repository.deleteTicker(symbol);
    for (const ticker of tickers.values()) await repository.saveTicker(ticker);
    await saveConfig();
  }
  // What was saved may be a copy of it.
  workspaceHost().workspaceReplaced?.(next);
  return { config: next, tickers };
}
