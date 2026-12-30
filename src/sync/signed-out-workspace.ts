import { withResearchWorkspace, type WorkspaceScreen } from "../layout/research-workspace";
import { defaultWatchlistTickers } from "../tickers/starter-symbols";
import { createDefaultConfig, type AppConfig, type SavedLayout } from "../types/config";
import type { TickerRecord } from "../types/ticker";
import { stableStringify } from "../utils/hash";
import { workspaceConfig, type AccountWorkspace } from "./account-workspace";
import { untouchedStarter } from "./starter-layouts";

/**
 * What opens for someone signed out: the workspace a new visitor gets. It has no history, as no account takes it over.
 * `keepsUse` leaves what `current` gathered by being used, for a workspace nobody's own that only gets its panes filled.
 */
export function signedOutWorkspace(current: AppConfig, screen?: WorkspaceScreen, keepsUse = false): AccountWorkspace {
  const config = withResearchWorkspace(createDefaultConfig(current.dataDir), screen);
  const { recentTickers, recentCommands, pluginConfig } = current;
  return {
    config: { ...workspaceConfig(config), ...(keepsUse && { recentTickers, recentCommands, pluginConfig }) },
    tickers: defaultWatchlistTickers(config.watchlists[0]!.id).map((metadata) => ({ metadata })),
    baseline: {},
    memos: {},
  };
}

/** The settings of a workspace that count as the person's own; the rest it gathers by being looked at. */
function choices(config: AppConfig) {
  const {
    layout: _layout, layouts: _layouts, activeLayoutIndex: _active, recentTickers: _tickers, recentCommands: _commands,
    portfolioCurrenciesAdopted: _adopted, pluginConfig, ...settings
  } = workspaceConfig(config);
  const { "gloomberb-cloud": _lastChannel, ...plugins } = pluginConfig;
  return stableStringify(JSON.parse(JSON.stringify({ ...settings, plugins })));
}

/** A tab without what its chat wrote into it by being drawn: that it is on the channel it opens on. */
export function asOpened(tab: SavedLayout): SavedLayout {
  const instances = tab.layout.instances.map((pane) => {
    if (pane.paneId !== "chat" || pane.settings?.channelId !== "everyone") return pane;
    const { title: _title, settings: { channelId: _channelId, ...settings }, ...rest } = pane;
    return { ...rest, settings };
  });
  return { ...tab, layout: { ...tab.layout, instances } };
}

/** Whether this is the workspace of empty panes earlier releases opened for someone signed out, as they opened it. */
export function isUntouchedBlankWorkspace(config: AppConfig, tickers: ReadonlyMap<string, TickerRecord>): boolean {
  const blank = { ...createDefaultConfig(config.dataDir), portfolios: [], watchlists: [] };
  return tickers.size === 0
    && config.layouts.length === blank.layouts.length
    && config.layouts.every((tab) => untouchedStarter(asOpened(tab)))
    && choices(config) === choices(blank);
}
