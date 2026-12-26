import { getLanguage, t, tf } from "../../../i18n";
import { zhOnlyTemplate } from "../../../i18n/scoped-display";
import { collectionDisplayName } from "../../../i18n/workspace-names";
import { resolveFormulaAdd } from "../../../portfolio/formula-rows/add";
import { matchingFormulas, readFormula } from "../../../portfolio/formula-rows/spec";
import {
  addWatchlistFormulas,
  portfolioRefusal,
  removeWatchlistFormulas,
  teamListRefusal,
  watchlistFormulas,
  watchlistTakesFormulas,
} from "../../../portfolio/watchlist-formulas";
import { applyConfig } from "../../../state/app/apply-config";
import type { Watchlist } from "../../../types/ticker";
import { getCollectionCommandAction, getCollectionCommandKind, type CollectionCommandId } from "../helpers";
import { getCollectionTargetOptions, type SharedWorkflowDeps } from "../workflow/ops";
import type { CommandBarRoute } from "../workflow/types";

interface FormulaCommandOptions {
  commandId: CollectionCommandId;
  /** What was typed after the command: `RSP/SPY`, or a row's key from the watchlist picker. */
  text: string;
  explicitTargetId?: string | null;
  activeCollectionId: string | null;
  deps: SharedWorkflowDeps;
  pushRoute: (route: CommandBarRoute) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error"; duration?: number }) => void;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
}

/**
 * AW and RW on a ratio or a spread (RSP/SPY), which is a row of the watchlist's own and no saved ticker; AP and RP say a
 * portfolio holds none. False when the text is a symbol's or a company's, for the command to run on that.
 */
export async function runFormulaCommand(options: FormulaCommandOptions): Promise<boolean> {
  const { commandId, text, deps, notify } = options;
  const adds = getCollectionCommandAction(commandId) === "add";
  const inPortfolio = getCollectionCommandKind(commandId) === "portfolio";
  const refuse = (message: string) => {
    notify(message, { type: "error" });
    return true;
  };

  if (!adds) {
    const { config } = deps.getState();
    const holding = inPortfolio ? [] : config.watchlists.filter((list) => matchingFormulas(watchlistFormulas(list), text).length > 0);
    if (holding.length === 0) {
      const reading = readFormula(text);
      if (!reading || (reading.kind === "formula" && reading.formula.listingFirst)) return false;
      notify(tf(inPortfolio ? "{symbol} is not in any portfolio." : "{symbol} is not in any watchlist.", { symbol: text }), { type: "info" });
      return true;
    }
    const list = chosenList(options, holding);
    if (!list) return pickList(options, holding, text);
    const rows = watchlistFormulas(list);
    const [key, ...others] = matchingFormulas(rows, text);
    // The same formula on another venue's listings is a row of its own.
    if (others.length > 0) return refuse(tf("{symbol} is several rows; name one with its exchanges: {rows}.", { symbol: text, rows: [key, ...others].join(", ") }));
    const symbol = rows[key!]!.expression;
    applyConfig(deps.getState(), deps.dispatch, removeWatchlistFormulas(config, list.id, [key!]));
    notify(tf("Removed {symbol} from {collection}.", { symbol, collection: listName(deps, list) }), { type: "success" });
    options.closeAll({ revertThemePreview: false });
    return true;
  }

  const found = await resolveFormulaAdd(text, { store: deps.tickerRepository, dataProvider: deps.dataProvider });
  if (!found) return false;
  if (found.kind === "refused") return refuse(found.message);
  const { key, formula, notes } = found;
  const symbol = formula.expression;
  if (inPortfolio) return refuse(portfolioRefusal(symbol));
  const { config, tickers } = deps.getState();
  const named = config.watchlists.find((list) => list.id === (options.explicitTargetId ?? options.activeCollectionId));
  if (named && !watchlistTakesFormulas(named)) return refuse(teamListRefusal(named.name));
  // The command's row named this list, so the formula goes to no other.
  if (named && watchlistFormulas(named)[key]) {
    notify(tf("{symbol} is already in {collection}.", { symbol, collection: listName(deps, named) }), { type: "info" });
    options.closeAll({ revertThemePreview: false });
    return true;
  }
  const takers = config.watchlists.filter((list) => watchlistTakesFormulas(list) && !watchlistFormulas(list)[key]);
  if (takers.length === 0) {
    notify(config.watchlists.some(watchlistTakesFormulas)
      ? tf("{symbol} is already on your watchlist.", { symbol }) : t("No watchlists are available."), { type: "info" });
    return true;
  }
  const list = chosenList(options, takers) ?? (takers.length === 1 ? takers[0]! : null);
  if (!list) return pickList(options, takers, symbol);
  applyConfig(deps.getState(), deps.dispatch, addWatchlistFormulas(config, list.id, { [key]: formula }, tickers.values()));
  notify([tf("Added {symbol} to {collection}.", { symbol, collection: listName(deps, list) }), ...notes].join("\n"), { type: "success" });
  options.closeAll({ revertThemePreview: false });
  return true;
}

/** The list picked, or the one on screen, when it is one of these. */
function chosenList({ explicitTargetId, activeCollectionId }: FormulaCommandOptions, lists: readonly Watchlist[]): Watchlist | null {
  return lists.find((list) => list.id === (explicitTargetId ?? activeCollectionId)) ?? null;
}

function listName({ getState }: SharedWorkflowDeps, list: Watchlist): string {
  const name = collectionDisplayName(list, getState().config);
  return getLanguage() === "en" ? `"${name}"` : name;
}

/** Asks which list; the command then runs again on the text with the one chosen. */
function pickList({ commandId, text, deps, pushRoute }: FormulaCommandOptions, lists: readonly Watchlist[], symbol: string): true {
  const action = getCollectionCommandAction(commandId);
  const ids = new Set(lists.map((list) => list.id));
  pushRoute({
    kind: "picker",
    pickerId: "collection-target",
    title: action === "add"
      ? tf("Add {symbol} to Watchlist", { symbol })
      : zhOnlyTemplate("Remove {symbol} from Watchlist", { symbol }),
    query: "",
    selectedIdx: 0,
    hoveredIdx: null,
    options: getCollectionTargetOptions(deps.getState(), "watchlist", action, null)
      .filter(({ id }) => ids.has(id))
      .map(({ id, label, description }) => ({ id, label, detail: description, description })),
    payload: { commandId, kind: "watchlist", action, symbol: text },
  });
  return true;
}
