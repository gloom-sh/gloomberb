import type { PaneTemplateContext, PaneTemplateInstanceConfig, ShortcutArgError } from "../../../../types/plugin";
import { getVerifiedCloudSession } from "../../../../api-client/verified-session";
import { withVisibleBrokerPortfolios } from "../../../../brokers/signed-in/portfolio-scope";
import type { PluginModule } from "../../plugin-module";
import { unknownCollectionArgError } from "../../../../portfolio/collection-name";
import {
  buildPortfolioPaneSettingsDef,
  getCollectionEntries,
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
  const collections = getCollectionEntries(context.config).filter((entry) => entry.kind === kind);
  if (context.activeCollectionId) {
    const matchesKind = collections.some((entry) => entry.id === context.activeCollectionId);
    if (matchesKind) return context.activeCollectionId;
  }

  return collections[0]?.id ?? null;
}

/** `PF Nope`: no portfolio or watchlist has that name or id, so the bar names those that do. */
function unknownCollectionArg(arg: string, context: PaneTemplateContext): ShortcutArgError | null {
  return unknownCollectionArgError(arg, getCollectionEntries(context.config), "portfolio or watchlist", undefined, { prefix: true });
}

function createCollectionPaneInstance(
  context: PaneTemplateContext,
  kind?: "portfolio" | "watchlist",
  argument?: string,
): PaneTemplateInstanceConfig | null {
  // `PF Retirement` (or `shot PF Retirement`) opens the collection it names, or the one whose name starts so (`PF ret`).
  const config = withVisibleBrokerPortfolios(context.config, getVerifiedCloudSession()?.accountId);
  const named = argument?.trim() ? findCollection(config, argument, { prefix: true }) : null;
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
      get component(): typeof import("./pane").PortfolioListPane { const { PortfolioListPane } = require("./pane"); return PortfolioListPane; },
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
      canCreate: (context) => resolveCollectionIdForKind(context, "portfolio") !== null,
      createInstance: (context) => createCollectionPaneInstance(context, "portfolio"),
    },
    {
      id: "new-watchlist-pane",
      paneId: "portfolio-list",
      label: "New Watchlist Pane",
      description: "Open another watchlist pane",
      keywords: ["new", "watchlist", "pane", "list"],
      canCreate: (context) => context.config.watchlists.length > 0,
      createInstance: (context) => createCollectionPaneInstance(context, "watchlist"),
    },
  ],
};
