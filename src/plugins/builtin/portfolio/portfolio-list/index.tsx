import { lazyBuiltinComponent } from "../../lazy-component";
import type { PaneTemplateContext, PaneTemplateInstanceConfig, ShortcutArgError } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { unknownCollectionArgError } from "../../../../portfolio/collection-name";
import {
  buildPortfolioPaneSettingsDef,
  getPortfolioPaneSettings,
  resolveCollectionPaneId,
} from "./settings";
import { portfolioCliCommand } from "./cli/portfolio-command";
import { watchlistCliCommand } from "./cli/watchlist-command";
import { collectionHoldingsHeadless } from "./headless";
import { findCollection } from "./cli/render";
import {
  LIVE_STREAMING_QUICK_SETTING,
  withLiveStreamingSetting,
} from "../../../../state/hooks/live-streaming";

function resolveCollectionIdForKind(context: PaneTemplateContext, kind: "portfolio" | "watchlist"): string | null {
  if (context.activeCollectionId) {
    const matchesKind = kind === "portfolio"
      ? context.config.portfolios.some((portfolio) => portfolio.id === context.activeCollectionId)
      : context.config.watchlists.some((watchlist) => watchlist.id === context.activeCollectionId);
    if (matchesKind) return context.activeCollectionId;
  }

  return kind === "portfolio"
    ? (context.config.portfolios[0]?.id ?? null)
    : (context.config.watchlists[0]?.id ?? null);
}

/** `PF Nope`: no portfolio or watchlist has that name or id, so the bar names those that do. */
function unknownCollectionArg(arg: string, context: PaneTemplateContext): ShortcutArgError | null {
  if (findCollection(context.config, arg, { prefix: true })) return null;
  return unknownCollectionArgError(arg, [...context.config.portfolios, ...context.config.watchlists], "portfolio or watchlist", undefined, { prefix: true });
}

function createCollectionPaneInstance(
  context: PaneTemplateContext,
  kind?: "portfolio" | "watchlist",
  argument?: string,
): PaneTemplateInstanceConfig | null {
  // `PF Retirement` (or `shot PF Retirement`) opens the collection it names, or the one whose name starts so (`PF ret`).
  const named = argument?.trim() ? findCollection(context.config, argument, { prefix: true }) : null;
  const collectionId = named && (!kind || named.kind === kind)
    ? named.id
    // PF alone is the portfolio: the one in view, else the first, and a watchlist only where there is no portfolio.
    : resolveCollectionIdForKind(context, kind ?? "portfolio") ?? (kind ? null : resolveCollectionPaneId(context));
  return collectionId ? { params: { collectionId } } : null;
}

export const portfolioListModule: PluginModule = {
  panes: [
    {
      id: "portfolio-list",
      reportFreshness: { source: "Local portfolio and Gloom Cloud" },
      name: "Portfolio",
      icon: "P",
      ...lazyBuiltinComponent(() => import("./pane"), "PortfolioListPane"),
      defaultPosition: "left",
      defaultMode: "floating",
      defaultWidth: "40%",
      tickerSource: true,
      tableExport: true,
      // A watchlist is tickers someone follows; a portfolio is what they hold.
      personalData: (context) => (
        context.config.watchlists.some((watchlist) => watchlist.id === context.activeCollectionId) ? null : "holdings"
      ),
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      portableShare: {
        private: {
          params: ["collectionId"],
          settings: ["collectionId", "visibleCollectionIds"],
          state: ["collectionId", "collectionSorts"],
        },
      },
      settings: (context) => withLiveStreamingSetting(
        buildPortfolioPaneSettingsDef(
          context.config,
          getPortfolioPaneSettings(context.settings),
          context.activeCollectionId,
        ),
        context.settings,
      ),
    },
  ],
  cliCommands: [
    portfolioCliCommand,
    watchlistCliCommand,
  ],
  paneTemplates: [
    {
      id: "new-collection-pane",
      paneId: "portfolio-list",
      label: "Portfolio",
      description: "Holdings, weights and P&L of a portfolio or watchlist; set target weights to see drift and the trades that rebalance",
      // Phrases rather than bare words, so `fn rebalance` and `fn target` keep resolving where they did.
      keywords: [
        "portfolio", "watchlist", "collection", "pane", "list",
        "portfolio rebalance", "allocation drift", "target weights", "asset allocation", "cash balance",
        "我的持仓",
      ],
      // The argument is the report's: `PF Book` opens Book, by name or id in any case, or the start of one name.
      shortcut: { prefix: "PF", argError: unknownCollectionArg },
      headless: collectionHoldingsHeadless,
      canCreate: (context) => resolveCollectionPaneId(context) !== null,
      createInstance: (context, options) => createCollectionPaneInstance(context, undefined, options?.arg),
    },
    {
      id: "new-portfolio-pane",
      paneId: "portfolio-list",
      label: "New Portfolio Pane",
      description: "Open another portfolio list pane",
      keywords: ["new", "portfolio", "pane", "list"],
      canCreate: (context) => context.config.portfolios.length > 0,
      createInstance: (context) => createCollectionPaneInstance(context, "portfolio"),
    },
    {
      id: "new-watchlist-pane",
      paneId: "portfolio-list",
      label: "New Watchlist Pane",
      description: "Open another watchlist pane",
      keywords: ["new", "watchlist", "pane", "list"],
      canCreate: (context) => context.config.watchlists.length > 0,
      createInstance: (context, options) => {
        // A link to a particular list must never fall back to another one with the same name.
        const collectionId = options?.values?.watchlistId;
        if (!collectionId) return createCollectionPaneInstance(context, "watchlist");
        return context.config.watchlists.some((entry) => entry.id === collectionId) ? { params: { collectionId } } : null;
      },
    },
  ],
};
