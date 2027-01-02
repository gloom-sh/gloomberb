import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { parseTickerListInput, formatTickerListInput } from "../../../../tickers/list";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { EarningsEstimatesView } from "./earnings-estimates-pane";
import { EventsDividendsView, EventsPane, EventsResearchEarnings } from "./event-views";
import { relativeValuationHeadless } from "./relative-valuation-headless";
import { AUTO_PEERS_SETTING, relativeValuationTitle } from "./relative-valuation-peers";
import { buildRelativeValuationSettingsDef, MAX_RELATIVE_VALUATION_TICKERS } from "./relative-valuation-settings";
import { analystResearchHeadless } from "./analyst-headless";
import { eventsHeadless } from "./events-headless";
import { earningsEstimatesHeadless } from "./headless";

const DIAGNOSTIC_INSTRUMENTS = ["equity", "fund", "index", "currency", "crypto"] as const;

export const researchModule: PluginModule = {
  setup(ctx) {
    ctx.registerTickerResearchTab({
      id: "analyst-research",
      // Not "Analyst" under Analysts (FORMER_VIEW_NAMES): its ratings and price targets.
      name: "Coverage",
      order: 32,
      ...lazyBuiltinComponent(() => import("./analyst-pane"), "AnalystResearchView"),
      instruments: ["equity"],
    });
    ctx.registerTickerResearchTab({
      id: "equity-diagnostic",
      name: "Diagnostic",
      order: 33,
      ...lazyBuiltinComponent(() => import("./equity-diagnostic-pane"), "EquityDiagnosticView"),
      instruments: DIAGNOSTIC_INSTRUMENTS,
    });
    ctx.registerTickerResearchTab({
      // The id saved layouts, `--tab` and links have always named the Events tab's first view by.
      id: "corporate-actions",
      name: "Earnings",
      order: 34,
      // A fund's is its distributions and splits: it has no Dividends view beside it, and no earnings.
      component: EventsResearchEarnings,
      instruments: ["equity", "fund"],
      instrumentNames: { fund: "Corporate Actions" },
    });
    ctx.registerTickerResearchTab({
      id: "event-dividends",
      name: "Dividends",
      order: 34,
      component: EventsDividendsView,
      instruments: ["equity"],
    });
  },

  panes: [
    {
      id: "analyst-research",
      name: "Analyst Research",
      icon: "A",
      ...lazyBuiltinComponent(() => import("./analyst-pane"), "AnalystResearchView"),
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      instruments: ["equity"],
      defaultMode: "floating",
      defaultFloatingSize: { width: 90, height: 28 },
      tableExport: true,
    },
    {
      id: "equity-diagnostic",
      reportFreshness: { status: "not-a-feed", basis: "daily closes and company research" },
      // Market reads daily prices. Review asks for sign-in and shows a preview on Free.
      reportRequirements: ["Free Gloom sign-in for company reviews"],
      name: "Diagnostic",
      icon: "D",
      ...lazyBuiltinComponent(() => import("./equity-diagnostic-pane"), "EquityDiagnosticView"),
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      instruments: DIAGNOSTIC_INSTRUMENTS,
      defaultMode: "floating",
      defaultFloatingSize: { width: 96, height: 30 },
    },
    {
      id: "corporate-actions",
      name: "Corporate Actions",
      icon: "E",
      component: EventsPane,
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 104, height: 24 },
      tableExport: true,
      headless: eventsHeadless,
    },
    {
      id: "relative-valuation",
      name: "Relative Valuation",
      icon: "R",
      ...lazyBuiltinComponent(() => import("./relative-valuation-pane"), "RelativeValuationPane"),
      headless: relativeValuationHeadless,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 104, height: 24 },
      tableExport: true,
      settings: buildRelativeValuationSettingsDef,
    },
    {
      id: "earnings-estimates",
      name: "Earnings Estimates",
      icon: "E",
      component: EarningsEstimatesView,
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      instruments: ["equity"],
      defaultMode: "floating",
      defaultFloatingSize: { width: 104, height: 22 },
      tableExport: true,
    },
  ],

  paneTemplates: [
    {
      ...createTickerSurfacePaneTemplate({
        id: "analyst-research-pane",
        paneId: "analyst-research",
        label: "Analyst Research",
        description: "Price targets, recommendations, and recent analyst actions.",
        keywords: ["analyst", "research", "ratings", "target", "anr"],
        shortcut: "ANR",
        publicShare: true,
      }),
      headless: analystResearchHeadless,
    },
    createTickerSurfacePaneTemplate({
      id: "equity-diagnostic-pane",
      paneId: "equity-diagnostic",
      label: "Diagnostic",
      description: "Price trends, drawdowns and volatility for stocks, funds, indices, currencies and crypto. Company reviews include cited flags and watch items.",
      keywords: ["diagnostic", "equity diagnostic", "diag", "drawdown", "volatility", "red flags", "anomalies", "green flags", "review", "evidence"],
      shortcut: "DIAG",
      publicShare: true,
    }),
    createTickerSurfacePaneTemplate({
      id: "corporate-actions-pane",
      paneId: "corporate-actions",
      label: "Corporate Actions",
      description: "What is next, reported earnings against estimates by quarter, and dividends, splits and spin-off adjustments by year.",
      keywords: ["events", "corporate", "actions", "split", "spin-off", "spinoff", "demerger", "earnings", "estimate", "revenue", "evt"],
      shortcut: "EVT",
      publicShare: true,
    }),
    {
      ...createTickerSurfacePaneTemplate({
        id: "earnings-estimates-pane",
        paneId: "earnings-estimates",
        label: "Earnings Estimates",
        description: "EPS and revenue estimates with reported earnings.",
        keywords: ["earnings", "estimates", "ee", "analyst", "eps", "revenue", "events"],
        shortcut: "EE",
        publicShare: true,
      }),
      headless: earningsEstimatesHeadless,
    },
    {
      id: "relative-valuation-pane",
      headless: relativeValuationHeadless,
      paneId: "relative-valuation",
      label: "Relative Valuation",
      description: "Compare valuation and operating metrics across peers.",
      // The words an analyst asks for a comp table by.
      keywords: ["relative", "valuation", "comps", "peers", "rv", "comp table", "comparable companies", "peer comparison", "competitors"],
      shortcut: { prefix: "RV", argPlaceholder: "tickers", argKind: "ticker-list" },
      canCreate: (context, options) => !!(options?.symbols?.length || options?.arg || context.activeTicker),
      createInstance: (context, options) => {
        let symbols: string[];
        try {
          symbols = options?.symbols?.length
            ? options.symbols
            : parseTickerListInput(options?.arg ?? context.activeTicker ?? "", MAX_RELATIVE_VALUATION_TICKERS);
        } catch {
          // Intentional ignore: a ticker list the parser rejects creates no pane.
          return null;
        }
        return {
          title: relativeValuationTitle(symbols, null),
          placement: "floating",
          // One ticker is compared with the peers `--peers` picks, which the pane finds once it opens.
          settings: { symbols, symbolsText: formatTickerListInput(symbols), ...(symbols.length === 1 ? { [AUTO_PEERS_SETTING]: true } : {}) },
        };
      },
    },
  ],
};
