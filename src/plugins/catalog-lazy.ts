import type { GloomPlugin } from "../types/plugin";

/** The built-in plugins of the catalog, each loaded when first asked for. */
export interface LazyBuiltinPlugin {
  id: string;
  load(): GloomPlugin;
}

const lazy = (id: string, load: () => GloomPlugin): LazyBuiltinPlugin => ({ id, load });

export const lazyBuiltinPlugins: readonly LazyBuiltinPlugin[] = [
  lazy("gloomberb-cloud", () => require("./builtin/cloud").gloomberbCloudPlugin),
  lazy("portfolio", () => require("./builtin/composite/portfolio").portfolioPlugin),
  lazy("ticker-core", () => require("./builtin/composite/ticker-core").tickerCorePlugin),
  lazy("options-volatility", () => require("./builtin/composite/options-volatility").optionsVolatilityPlugin),
  lazy("ownership", () => require("./builtin/composite/ownership").ownershipPlugin),
  lazy("filings", () => require("./builtin/composite/filings").filingsPlugin),
  lazy("broker", () => require("./builtin/composite/broker").brokerPlugin),
  lazy("application", () => require("./builtin/composite/application").applicationPlugin),
  lazy("news", () => require("./builtin/markets/news").newsPlugin),
  lazy("notes", () => require("./builtin/app/notes").notesPlugin),
  lazy("custom-view", () => require("./builtin/app/custom-view").customViewPlugin),
  lazy("global-markets", () => require("./builtin/composite/global-markets").globalMarketsPlugin),
  lazy("screeners", () => require("./builtin/composite/screeners").screenersPlugin),
  lazy("futures-commodities", () => require("./builtin/composite/futures-commodities").futuresCommoditiesPlugin),
  lazy("crypto", () => require("./builtin/composite/crypto").cryptoPlugin),
  lazy("alt-data", () => require("./builtin/composite/alt-data").altDataPlugin),
  lazy("quant", () => require("./builtin/composite/quant").quantPlugin),
  lazy("market-heatmap", () => require("./builtin/markets/market-heatmap").marketHeatmapPlugin),
  lazy("market-halts", () => require("./builtin/markets/market-halts").marketHaltsPlugin),
  lazy("fear-greed", () => require("./builtin/markets/fear-greed").fearGreedPlugin),
  lazy("members", () => require("./builtin/markets/members").membersPlugin),
  lazy("ipo-calendar", () => require("./builtin/markets/ipo-calendar").ipoCalendarPlugin),
  lazy("comment-letters", () => require("./builtin/filings/comment-letters").commentLettersPlugin),
  lazy("rates-macro", () => require("./builtin/composite/rates-macro").ratesMacroPlugin),
  lazy("credit", () => require("./builtin/composite/credit").creditPlugin),
  lazy("earnings", () => require("./builtin/composite/earnings").earningsPlugin),
  lazy("alerts", () => require("./builtin/app/alerts").alertsPlugin),
  lazy("research-search", () => require("./builtin/equities/research-search").researchSearchPlugin),
];

/** The built-in plugin with this id, loaded now; undefined for an id no built-in plugin has. */
export function loadBuiltinPlugin(id: string): GloomPlugin | undefined {
  return lazyBuiltinPlugins.find((plugin) => plugin.id === id)?.load();
}
