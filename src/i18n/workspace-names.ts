import { normalizePaneId, type AppConfig, type SavedLayout } from "../types/config";
import type { Portfolio, Watchlist } from "../types/ticker";
import { tc } from "./index";

type Collections = Pick<AppConfig, "portfolios" | "watchlists"> & Partial<Pick<AppConfig, "layouts">>;

/**
 * The list a first run makes beside the user's own "Watchlist" (first-run-workspace.ts). A list the user named
 * "Starters" is stored the same way; only the first run's is the one its Home was built around.
 */
function isFirstRunStarters(list: Watchlist, layouts: AppConfig["layouts"] = []): boolean {
  return list.name === "Starters" && list.nameIsDefault !== false && layouts.some((tab) => tab.layout.instances.some((pane) =>
    pane.instanceId === "portfolio-list:home-watchlist" && pane.params?.collectionId === list.id));
}

/** A stored name always wins, including in pickers that only show a subset of the collections. */
export function collectionDisplayName(collection: Portfolio | Watchlist, config: Collections): string {
  if (collection.teamId) return collection.name;
  const starter = "currency" in collection
    ? collection.id === "main" && collection.name === "Main Portfolio"
      && !collection.brokerId && !collection.brokerInstanceId && !collection.importedFrom
    : (collection.nameIsDefault !== false && collection.id === "watchlist" && collection.name === "Watchlist")
      || isFirstRunStarters(collection, config.layouts);
  if (!starter) return collection.name;

  const label = tc("workspace", collection.name);
  if (label === collection.name) return label;
  const matches = (entry: Portfolio | Watchlist) => entry.name.trim().toLowerCase() === label.toLowerCase();
  return config.portfolios.some(matches) || config.watchlists.some(matches) ? collection.name : label;
}

export function collectionDisplayNameById(
  config: Collections,
  id: string | null | undefined,
): string | undefined {
  if (!id) return undefined;
  const collection = config.portfolios.find((item) => item.id === id) ?? config.watchlists.find((item) => item.id === id);
  return collection && collectionDisplayName(collection, config);
}

// Older setups identify the tabs they own by id. The built-in layouts that
// predate those ids still carry the pane instances they were shipped with.
const setupNames = new Map([
  ["onboarding:home", "Home"],
  ["onboarding:desk:equities", "Equities"],
  ["onboarding:desk:options", "Options"],
  ["onboarding:desk:futures", "Futures"],
  ["onboarding:desk:rates", "Rates"],
  ["onboarding:desk:fx", "FX & Macro"],
  ["onboarding:desk:active", "Trading"],
]);

// Keep the pre-marker signatures fixed even when new installations ship different panes.
const stockPanes = new Map([
  ["Home", ["portfolio-list:main", "ticker-detail:main", "chat:main", "attention-trending:home"]],
  ["Research", ["world-indices:main", "sectors:main", "ticker-detail:main", "ticker-news:research", "chart-composer:research", "econ-calendar:main"]],
  ["Monitor", ["news-top:main", "market-movers:main", "world-indices:main", "econ-calendar:main"]],
  ["Macro", ["market-valuation:macro", "fear-greed:macro", "econ-statistics:macro", "volatility-term-structure:macro", "credit-conditions:macro"]],
]);

function isLegacyDefault(saved: SavedLayout): boolean {
  const setupName = saved.id && setupNames.get(saved.id);
  if (setupName) return saved.name === setupName;
  const panes = stockPanes.get(saved.name === "Default" ? "Home" : saved.name);
  const { instances } = saved.layout;
  return !!panes && panes.length === instances.length && panes.every((id) =>
    instances.some((pane) => pane.instanceId === id && pane.paneId === normalizePaneId(id.split(":")[0]!)));
}

/** Check all saved names before a gallery or tab group filters its visible layouts. */
export function layoutDisplayName(saved: SavedLayout, layouts: readonly SavedLayout[]): string {
  if (saved.origin || !(saved.nameIsDefault ?? isLegacyDefault(saved))) return saved.name;
  // Installing a second desk appends a number to its canonical name.
  const suffix = saved.name.match(/ \(\d+\)$/)?.[0] ?? "";
  const label = tc("workspace", saved.name.slice(0, saved.name.length - suffix.length)) + suffix;
  if (label === saved.name) return label;
  const normalized = label.toLowerCase();
  return layouts.some((entry) => entry.name.trim().toLowerCase() === normalized) ? saved.name : label;
}
