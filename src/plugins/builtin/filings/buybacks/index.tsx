import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { buybacksCache, buybackSymbol } from "./client";
import { BUYBACK_SERIES } from "./series";

/** Ticker Research's Buybacks view: a Hong Kong listing's repurchases by session, its mandate and its blackout windows. */
export const buybacksModule: PluginModule = {
  series: BUYBACK_SERIES,
  caches: [buybacksCache],
  setup(ctx) {
    ctx.registerTickerResearchTab({
      id: "buybacks",
      name: "Buybacks",
      order: 44,
      ...lazyBuiltinComponent(() => import("./pane"), "BuybacksView"),
      instruments: ["equity"],
      isVisible: ({ ticker }) => !!ticker && !!buybackSymbol(ticker.metadata.ticker, ticker.metadata.exchange),
    });
  },
};
