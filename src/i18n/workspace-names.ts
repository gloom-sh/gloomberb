import { hasDefaultLayoutPanes, type AppConfig, type SavedLayout } from "../types/config";
import type { Portfolio, Watchlist } from "../types/ticker";
import { tc } from "./index";

/** Only the original id/name pair belongs to the app. Keep broker and team names literal. */
export function collectionDisplayName(collection: Portfolio | Watchlist): string {
  if (collection.teamId) return collection.name;
  if ("currency" in collection) {
    if (collection.id === "main" && collection.name === "Main Portfolio"
      && !collection.brokerId && !collection.brokerInstanceId && !collection.importedFrom) {
      return tc("workspace", collection.name);
    }
  } else if (collection.nameIsDefault !== false && collection.id === "watchlist" && collection.name === "Watchlist") {
    return tc("workspace", collection.name);
  }
  return collection.name;
}

export function collectionDisplayNameById(
  config: Pick<AppConfig, "portfolios" | "watchlists">,
  id: string | null | undefined,
): string | undefined {
  if (!id) return undefined;
  const collection = config.portfolios.find((item) => item.id === id) ?? config.watchlists.find((item) => item.id === id);
  return collection && collectionDisplayName(collection);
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

function isLegacyDefault(saved: SavedLayout): boolean {
  const setupName = saved.id && setupNames.get(saved.id);
  return setupName ? saved.name === setupName : hasDefaultLayoutPanes(saved);
}

export function layoutDisplayName(saved: SavedLayout): string {
  if (saved.origin || !(saved.nameIsDefault ?? isLegacyDefault(saved))) return saved.name;
  // Installing a second desk appends a number to its canonical name.
  const suffix = saved.name.match(/ \(\d+\)$/)?.[0] ?? "";
  return tc("workspace", saved.name.slice(0, saved.name.length - suffix.length)) + suffix;
}
