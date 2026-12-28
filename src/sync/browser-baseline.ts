import { ALERTS_PLUGIN_ID } from "../plugins/builtin/app/alerts/constants";
import type { Portfolio, Watchlist } from "../types/ticker";
import { isRecord } from "../utils/guards";
import { stableStringify } from "../utils/hash";
import { withPartsShown } from "./collection-merge";
import {
  collectWatchlistFormulas,
  collectWatchlistOrders,
  PORTFOLIO_SYMBOL_WEIGHTS,
  sanitizeUnknown,
  WATCHLIST_FORMULAS,
  WATCHLIST_ORDERS,
  withListParts,
  withSymbolWeights,
} from "./sanitize";

type Payload = Record<string, unknown>;

const same = (a: unknown, b: unknown) => a === b || stableStringify(a) === stableStringify(b);

/** The settings of `own` with those of `sibling` that `shown` has too. Alert rules carry when each was last armed, and need no more. */
function withSettingsShown(own: Payload, sibling: Payload, shown: Payload): Payload {
  const next = { ...own };
  for (const pluginId of new Set([...Object.keys(own), ...Object.keys(sibling)])) {
    if (pluginId === ALERTS_PLUGIN_ID) continue;
    const [mine, theirs, view] = [own, sibling, shown].map((settings) => (isRecord(settings[pluginId]) ? settings[pluginId] : {}));
    const state = { ...mine };
    for (const key of new Set([...Object.keys(mine!), ...Object.keys(theirs!)])) {
      if (!same(view![key], theirs![key])) continue;
      if (key in theirs!) state[key] = theirs![key];
      else delete state[key];
    }
    if (pluginId in own || Object.keys(state).length > 0) next[pluginId] = state;
  }
  return next;
}

/**
 * What a browser page last synced (`own`), with the values another page of its browser has synced since (`sibling`)
 * wherever this page shows them: they came through the config both save to, so they are no edit made here. `keep` are
 * the fields left as they are.
 */
export function withValuesShown(own: Payload, sibling: Payload, shown: Payload, keep: readonly string[]): Payload {
  const next = { ...own };
  for (const [key, value] of Object.entries(sibling)) {
    if (!(key in own) || keep.includes(key) || [WATCHLIST_ORDERS, WATCHLIST_FORMULAS, PORTFOLIO_SYMBOL_WEIGHTS].includes(key)) continue;
    if (key === "pluginConfig" && isRecord(own[key]) && isRecord(value) && isRecord(shown[key])) next[key] = withSettingsShown(own[key], value, shown[key]);
    else if (key !== "watchlists" && key !== "portfolios" && same(shown[key], value)) next[key] = value;
  }
  const [mine, theirs, view] = [own, sibling, shown].map((payload) => withListParts(payload));
  const entries = <T extends Watchlist | Portfolio>(key: "watchlists" | "portfolios"): T[] | null => {
    const lists = [mine, theirs, view].map((payload) => payload![key]);
    if (!lists.every(Array.isArray)) return null;
    const [before, agreed, here] = lists as [T[], T[], T[]];
    const taken = withPartsShown(before, agreed, here);
    return same(taken, before) ? null : taken as T[];
  };
  const watchlists = entries<Watchlist>("watchlists");
  if (watchlists) {
    next.watchlists = watchlists.map(({ order: _order, formulas: _formulas, ...list }) => list);
    next[WATCHLIST_ORDERS] = collectWatchlistOrders(watchlists);
    next[WATCHLIST_FORMULAS] = collectWatchlistFormulas(watchlists);
  }
  const portfolios = entries<Portfolio>("portfolios");
  if (portfolios) {
    next.portfolios = sanitizeUnknown(portfolios);
    return withSymbolWeights(next, portfolios);
  }
  return next;
}
