import { publicTickerBindingSymbol } from "../../../tickers/selection";
import { TAX_RATE_PANE_OPTIONS } from "../../../market-data/tax-equivalent";
import type { PluginModule } from "../plugin-module";
import type { PaneReportOptionDef } from "../../../types/plugin";
import { holdsActiveTicker } from "../../../shares/pane-image";
import { TICKER_RESEARCH_PANE_ID } from "../../../types/config";
import { normalizeTickerInput } from "../../../tickers/search";
import { createTickerSurfacePaneTemplate } from "../shared/ticker-surface";
import { futuresContractCache } from "./overview/futures-contract";
import { offeringFilingsCache } from "./financials/offerings";
import { TICKER_RESEARCH_BUILTIN_TABS } from "./research-tabs";
import { researchTabChoices } from "./research-groups";
import { knownResearchTabs } from "../../registry/shared";
import { matchOptionChoice, optionChoiceNames } from "../../../utils/option-choice";
import { financialStatementsHeadless, historicalPricesHeadless, quoteComparisonHeadless, returnsHeadless } from "./headless";
import { FINANCIAL_STATEMENT_OPTION } from "./headless-schema";
import { FINANCIAL_PERIOD_OPTION } from "../shared/headless-options";
import {
  buildQuoteMonitorSettingsDef,
  buildQuoteMonitorPaneTitle,
  buildTickerResearchSettingsDef,
  getTickerResearchPaneSettings,
} from "./settings";
import { formatTickerListInput } from "../../../tickers/list";
import { withCommandTab } from "../shared/command-tab";
import { buildTickerSurfaceInstanceId } from "../shared/ticker-surface";
import { adrPairHeadless, ADR_PAIR_KEYWORDS } from "./adr-pair/headless";
import { ADR_PAIR_TAB_ID, ADR_PAIR_TEMPLATE_ID } from "./adr-pair/model";
import {
  LIVE_STREAMING_QUICK_SETTING,
  withLiveStreamingSetting,
} from "../../../state/hooks/live-streaming";

/**
 * `fn T AAPL --tab risk-factors`: the research tab or view the rendered pane
 * opens on, by the id a link's `?tab=` names it with; a Financials statement
 * and period open that tab on them.
 */
// `--statement` and `--period` open the financials tab on them; a value the tab has none of is refused.
const RESEARCH_VIEW_REPORT_OPTIONS: PaneReportOptionDef[] = [
  { key: "tab", aliases: ["activeTab", "activeTabId", "paneTab"], type: "string", placeholder: "view",
    description: "Tab or view to open, by label or id (Events, Corporate Actions, risk-factors); an unknown tab lists the available choices.",
    example: "--tab risk-factors",
    // A name no ticker's tabs have fails before the pane opens; a tab this ticker lacks, the pane names.
    normalize(value) {
      const tabs = knownResearchTabs();
      if (tabs.length === 0) return value;
      const choices = researchTabChoices(tabs);
      if (matchOptionChoice(choices, value)) return value;
      throw new Error(`Invalid --tab value "${value}". Use one of: ${optionChoiceNames(choices)}.`);
    } },
  { ...FINANCIAL_STATEMENT_OPTION,
    description: "Financials statement or ratio tab to open; opens the financials tab." },
  { key: "period", aliases: ["financialPeriod"], type: "enum", values: FINANCIAL_PERIOD_OPTION.values,
    description: "Financials period; opens the financials tab." },
];

const floatingTickerPane = (width: number, height: number) => ({
  defaultPosition: "right",
  shareItem: { ticker: true },
  tickerFollower: true,
  defaultMode: "floating",
  defaultFloatingSize: { width, height },
  tableExport: true,
} as const);

export const tickerDetailModule: PluginModule = {
  caches: [futuresContractCache, offeringFilingsCache],
  setup(ctx) {
    for (const tab of TICKER_RESEARCH_BUILTIN_TABS) {
      ctx.registerTickerResearchTab(tab);
    }
  },

  panes: [
    {
      id: TICKER_RESEARCH_PANE_ID,
      name: "Research",
      icon: "D",
      get component(): typeof import("./pane").TickerResearchPane { const { TickerResearchPane } = require("./pane"); return TickerResearchPane; },
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      // DES and ADR open this pane; ADR's window is named by its params (the tab it asked for), so settings never say whose a window is.
      identitySettings: [],
      personalData: (context) => {
        const settings = getTickerResearchPaneSettings(context.settings);
        const tab = settings.hideTabs ? settings.lockedTabId : context.paneState.activeTabId;
        // Notes and theses stay private even for a ticker the person does not hold.
        if (tab === "notes") return "messages";
        return tab === "thesis" || holdsActiveTicker(context) ? "holdings" : null;
      },
      defaultMode: "floating",
      // `fn DES MUB --tax-rate 40.8`: a muni fund's tax-equivalent yield and muni/Treasury ratio under its fundamentals.
      reportOptions: [...TAX_RATE_PANE_OPTIONS, ...RESEARCH_VIEW_REPORT_OPTIONS],
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      settings: (context) => withLiveStreamingSetting(
        buildTickerResearchSettingsDef(getTickerResearchPaneSettings(context.settings)),
        context.settings,
      ),
    },
    {
      ...floatingTickerPane(98, 30),
      id: "financial-analysis",
      name: "Financials",
      icon: "F",
      get component(): typeof import("./financials/pane").FinancialAnalysisPane { const { FinancialAnalysisPane } = require("./financials/pane"); return FinancialAnalysisPane; },
      headless: financialStatementsHeadless,
    },
    {
      id: "quote-monitor",
      name: "Quote Monitor",
      icon: "Q",
      get component(): typeof import("./quote-monitor").QuoteMonitorPane { const { QuoteMonitorPane } = require("./quote-monitor"); return QuoteMonitorPane; },
      headless: quoteComparisonHeadless,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 72, height: 10 },
      // The board's quotes as `fn QQ --csv` writes them.
      tableExport: true as const,
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      settings: (context) => withLiveStreamingSetting(
        buildQuoteMonitorSettingsDef(context.settings),
        context.settings,
      ),
    },
    {
      ...floatingTickerPane(92, 26),
      id: "historical-prices",
      name: "Historical Prices",
      icon: "H",
      get component(): typeof import("./data-panes/historical-prices").HistoricalPricesPane { const { HistoricalPricesPane } = require("./data-panes/historical-prices"); return HistoricalPricesPane; },
      headless: historicalPricesHeadless,
    },
    {
      ...floatingTickerPane(100, 28),
      id: "returns",
      reportFreshness: { status: "not-a-feed", basis: "price history" },
      name: "Returns",
      icon: "R",
      get component(): typeof import("./data-panes/returns-pane").ReturnsPane { const { ReturnsPane } = require("./data-panes/returns-pane"); return ReturnsPane; },
      headless: returnsHeadless,
    },
  ],
  paneTemplates: [
    {
      id: "new-ticker-detail-pane",
      paneId: TICKER_RESEARCH_PANE_ID,
      label: "Ticker Research",
      description: "Open another research pane for the selected ticker or current collection",
      keywords: ["new", "ticker", "research", "detail", "pane", "inspector", "runway", "cash runway", "burn", "cash burn", "months of cash"],
      shortcut: { prefix: "T", aliases: ["DES"], argPlaceholder: "ticker", argKind: "ticker" },
      canCreate: (context) => context.activeTicker !== null || context.activeCollectionId !== null,
      createInstance: (context) => (
        context.activeTicker
          ? {
            title: context.activeTicker,
            binding: { kind: "fixed", symbol: context.activeTicker },
          }
          : {}
      ),
      publicShare: {
        serialize: ({ pane }) => pane.binding?.kind === "fixed" && publicTickerBindingSymbol(pane.binding)
          ? { title: pane.title?.trim() || pane.binding.symbol, data: { symbol: publicTickerBindingSymbol(pane.binding)! } }
          : null,
        restore: (data) => Object.keys(data).length === 1 && typeof data.symbol === "string" && data.symbol.trim()
          ? { symbol: data.symbol.trim().toUpperCase(), instrument: null }
          : null,
      },
    },
    {
      // DES on its Cross-Listings tab: no pane of its own.
      ...withCommandTab({
        id: ADR_PAIR_TEMPLATE_ID,
        paneId: TICKER_RESEARCH_PANE_ID,
        label: "Cross-Listings",
        description: "Cross-listing spreads at spot FX: a depositary receipt beside its home listing (ratio, implied FX/CCL rate, premium or discount) and China multi-class shares (A/H and Frankfurt CEINEX D-shares).",
        keywords: [...ADR_PAIR_KEYWORDS],
        shortcut: { prefix: "ADR", argPlaceholder: "ticker", argKind: "ticker" },
        canCreate: (context, options) => normalizeTickerInput(context.activeTicker, options?.arg) !== null,
        // One window a listing: ADR again focuses it and brings its tab back.
        createInstance: (context, options) => {
          const symbol = options?.symbol?.trim().toUpperCase() || normalizeTickerInput(context.activeTicker, options?.arg);
          return symbol ? {
            instanceId: buildTickerSurfaceInstanceId(TICKER_RESEARCH_PANE_ID, symbol, "ADR"),
            title: symbol, binding: { kind: "fixed", symbol }, placement: "floating",
          } : null;
        },
      }, ADR_PAIR_TAB_ID),
      headless: adrPairHeadless,
    },
    {
      id: "quote-monitor-pane",
      headless: quoteComparisonHeadless,
      paneId: "quote-monitor",
      label: "Quote Monitor",
      description: "Open a compact quote monitor for one or more tickers",
      keywords: ["quote", "monitor", "price", "ticker", "pane"],
      shortcut: { prefix: "QQ", argPlaceholder: "tickers", argKind: "ticker-list" },
      wizard: [
        {
          key: "tickers",
          label: "Quote Tickers",
          placeholder: "AAPL, MSFT, NVDA",
          body: ["Enter one or more ticker symbols separated by commas."],
          type: "text",
        },
      ],
      canCreate: (context, options) => (
        (options?.symbols?.length ?? 0) > 0
        || normalizeTickerInput(context.activeTicker, options?.arg) !== null
      ),
      createInstance: (context, options) => {
        const symbols = options?.symbols?.length
          ? options.symbols
          : [normalizeTickerInput(context.activeTicker, options?.arg)].filter((symbol): symbol is string => !!symbol);
        const primarySymbol = symbols[0];
        return primarySymbol
          ? {
            title: buildQuoteMonitorPaneTitle(symbols),
            binding: { kind: "fixed", symbol: primarySymbol },
            settings: {
              symbol: primarySymbol,
              symbols,
              symbolsText: formatTickerListInput(symbols),
            },
            placement: "floating",
          }
          : null;
      },
    },
    {
      ...createTickerSurfacePaneTemplate({
        id: "returns-pane",
        paneId: "returns",
        label: "Returns",
        description: "Inspect interval and cumulative price returns over a selectable range and granularity.",
        keywords: ["returns", "return", "performance", "change", "interval", "granularity", "drawdown", "max drawdown", "peak to trough"],
        shortcut: "RETURN",
        publicShare: true,
        titlePrefix: "RETURN",
      }),
      headless: returnsHeadless,
    },
    {
      ...createTickerSurfacePaneTemplate({
        id: "historical-prices-pane",
        paneId: "historical-prices",
        label: "Historical Prices",
        description: "Open a historical OHLCV table for a ticker.",
        keywords: ["historical", "prices", "hp", "ohlc", "volume", "drawdown", "max drawdown", "peak to trough"],
        shortcut: "HP",
        publicShare: true,
      }),
      headless: historicalPricesHeadless,
    },
    {
      ...createTickerSurfacePaneTemplate({
        id: "financial-analysis-pane",
        paneId: "financial-analysis",
        label: "Financial Analysis",
        description: "Open financial statements for a ticker.",
        keywords: ["fa", "financial", "analysis", "statements", "runway", "cash runway", "burn", "cash burn", "months of cash"],
        shortcut: "FA",
        publicShare: true,
        titlePrefix: "FA",
      }),
      headless: financialStatementsHeadless,
    },
  ],
};
