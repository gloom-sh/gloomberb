import { creditDocumentsModule } from "./builtin/credit/credit-documents";
import { attentionModule } from "./builtin/alt-data/attention";
import { catalystsModule } from "./builtin/filings/catalysts";
import { disclosuresModule } from "./builtin/filings/disclosures";
import { companyKpisModule } from "./builtin/equities/company-kpis";
import { perpsModule } from "./builtin/crypto/perps";
import { exposureModule } from "./builtin/alt-data/exposure";
import { supplyChainModule } from "./builtin/alt-data/supply-chain";
import { debtMaturitiesModule } from "./builtin/credit/debt-maturities";
import { fixedIncomeModule } from "./builtin/credit/fixed-income";
import { primaryDealersModule } from "./builtin/credit/primary-dealers";
import { traceBondsModule } from "./builtin/credit/trace-bonds";
import { treasuryDailyModule } from "./builtin/credit/treasury-daily";
import { revenueBreakdownModule } from "./builtin/equities/revenue-breakdown";
import { mnaModule } from "./builtin/filings/mna";
import { cryptoBoardModule } from "./builtin/crypto/crypto-board";
import { cryptoEtfFlowsModule } from "./builtin/crypto/crypto-etf-flows";
import { timeSalesModule } from "./builtin/equities/time-sales";
import { estimateRevisionsModule } from "./builtin/equities/estimate-revisions";
import type { GloomPlugin } from "../types/plugin";
import type { LoadedExternalPlugin } from "./loader";
import { portfolioAnalyticsModule } from "./builtin/portfolio/analytics";
import { earningsCallsModule } from "./builtin/equities/earnings-calls";
import { earningsModule } from "./builtin/equities/earnings";
import { browserDividendYieldModule } from "./builtin/equities/dividend-yield/browser";
import { executivesModule } from "./builtin/equities/executives";
import { filingEventsModule } from "./builtin/filings/filing-events";
import { riskFactorsModule } from "./builtin/filings/risk-factors";
import { researchSearchPlugin } from "./builtin/equities/research-search";
import { alertsPlugin } from "./builtin/app/alerts";
import { marketHeatmapPlugin } from "./builtin/markets/market-heatmap";
import { marketHaltsPlugin } from "./builtin/markets/market-halts";
import { fearGreedPlugin } from "./builtin/markets/fear-greed";
import { membersPlugin } from "./builtin/markets/members";
import { ipoCalendarPlugin } from "./builtin/markets/ipo-calendar";
import { commentLettersPlugin } from "./builtin/filings/comment-letters";
import { gloomberbCloudPlugin } from "./builtin/cloud";
import { browserChatSettings } from "../renderers/browser/notifications";
import { changelogModule } from "./builtin/app/changelog";
import { roadmapModule } from "./builtin/cloud/roadmap";
import { chartComposerModule } from "./builtin/equities/chart-composer";
import { connectionsModule } from "./builtin/app/connections";
import { relativeRotationModule } from "./builtin/markets/relative-rotation";
import { screenersPlugin } from "./builtin/composite/screeners";
import { browserOwnershipPlugin } from "./builtin/composite/ownership-browser";
import { correlationModule } from "./builtin/quant/correlation";
import { cdsModule } from "./builtin/credit/cds";
import { creditBoardsModule } from "./builtin/credit/credit-boards";
import { creditConditionsModule } from "./builtin/credit/credit-conditions";
import { marketValuationModule } from "./builtin/macro/market-valuation";
import { macroSharedResourcesModule } from "./builtin/macro-resources";
import { economicCalendarModule } from "./builtin/macro/econ";
import { cpiModule } from "./builtin/macro/cpi";
import { econStatisticsModule } from "./builtin/macro/econ-statistics";
import { futuresModule } from "./builtin/commodities/futures";
import { futuresCurveModule } from "./builtin/commodities/futures-curve";
import { cotModule } from "./builtin/commodities/cot";
import { doeModule } from "./builtin/commodities/doe";
import { commodityBalancesModule } from "./builtin/commodities/commodity-balances";
import { jodiModule } from "./builtin/commodities/jodi";
import { commoditiesEnergyModule } from "./builtin/commodities/commodities-energy";
import { gpuModule } from "./builtin/alt-data/gpu";
import { fxMatrixModule } from "./builtin/markets/fx-matrix";
import { docsModule } from "./builtin/app/docs";
import { helpModule } from "./builtin/app/help";
import { positionSizerModule } from "./builtin/portfolio/kelly-sizer";
import { layoutManagerModule } from "./builtin/app/layout-manager";
import { pluginMarketplaceModule } from "./builtin/app/plugin-marketplace";
import { customViewPlugin } from "./builtin/app/custom-view";
import { tickerNewsModule } from "./builtin/markets/news";
import { browserNewsWireModule } from "./builtin/markets/news/wire";
import { secModule } from "./builtin/filings/sec";
import { jobsModule } from "./builtin/alt-data/jobs";
import { optionsModule } from "./builtin/derivatives/options";
import { optionsPositioningModule } from "./builtin/derivatives/options-positioning";
import { optionsScenarioModule } from "./builtin/derivatives/options-scenario";
import { optionsCalculatorModule } from "./builtin/derivatives/options-calculator";
import { volSurfaceModule } from "./builtin/derivatives/vol-surface";
import { realizedVolModule } from "./builtin/derivatives/realized-vol";
import { seasonalityModule } from "./builtin/quant/seasonality";
import { earningsRippleModule } from "./builtin/equities/earnings-ripple";
import { reverseDcfModule } from "./builtin/equities/reverse-dcf";
import { peBandModule } from "./builtin/equities/pe-band";
import { macroDayModule } from "./builtin/quant/macro-day";
import { ivHistoryModule } from "./builtin/derivatives/iv-history";
import { backtestModule } from "./builtin/quant/backtest";
import { composeBuiltinPlugin, type PluginModule } from "./builtin/plugin-module";
import { portfolioListModule } from "./builtin/portfolio/portfolio-list";
import { researchModule } from "./builtin/equities/research";
import { sectorsModule } from "./builtin/markets/sectors";
import { tickerDetailModule } from "./builtin/equities/ticker-detail";
import { treasuryAuctionsModule } from "./builtin/credit/treasury-auctions";
import { volatilityModule } from "./builtin/macro/volatility";
import { worldIndicesModule } from "./builtin/markets/world-indices";
import { geoSeriesModule } from "./builtin/markets/geo-series";
import { bondCalculatorModule } from "./builtin/credit/bond-calculator";
import { yieldCurveModule } from "./builtin/macro/yield-curve";
import { centralBankRatesModule } from "./builtin/macro/central-bank-rates";
import { moneyMarketsModule } from "./builtin/macro/money-markets";
import { ratePathModule } from "./builtin/macro/rate-path";
import {
  applicationPluginMeta,
  creditPluginMeta,
  earningsPluginMeta,
  filingsPluginMeta,
  optionsVolatilityPluginMeta,
  ratesMacroPluginMeta,
  tickerCorePluginMeta,
  altDataPluginMeta,
  cryptoPluginMeta,
  futuresCommoditiesPluginMeta,
  globalMarketsPluginMeta,
  quantPluginMeta,
  newsPluginMeta,
  portfolioPluginMeta,
} from "./builtin/builtin-plugin-meta";
import { FIXED_INCOME_HOSTS } from "./builtin/credit/fixed-income/model";

const browserApplicationPlugin = composeBuiltinPlugin({
  ...applicationPluginMeta,
  modules: [layoutManagerModule, pluginMarketplaceModule, helpModule, changelogModule, connectionsModule, docsModule, roadmapModule],
});

const runtimeOnly = (module: PluginModule): PluginModule => {
  const { panes: _panes, paneTemplates: _paneTemplates, ...runtime } = module;
  return runtime;
};

const browserPortfolioPlugin = composeBuiltinPlugin({
  ...portfolioPluginMeta,
  modules: [portfolioListModule, portfolioAnalyticsModule, positionSizerModule],
});

// Ticker Research's successors with browser-safe data paths.
const browserTickerCorePlugin = composeBuiltinPlugin({
  ...tickerCorePluginMeta,
  modules: [
    tickerDetailModule,
    chartComposerModule,
    researchModule,
    estimateRevisionsModule,
    companyKpisModule,
    revenueBreakdownModule,
    browserDividendYieldModule,
    reverseDcfModule,
    peBandModule,
    executivesModule,
    timeSalesModule,
  ],
});

const browserOptionsVolatilityPlugin = composeBuiltinPlugin({
  ...optionsVolatilityPluginMeta,
  modules: [
    optionsModule,
    optionsPositioningModule,
    optionsCalculatorModule,
    optionsScenarioModule,
    volSurfaceModule,
    realizedVolModule,
    ivHistoryModule,
  ],
});

const browserFilingsPlugin = composeBuiltinPlugin({
  ...filingsPluginMeta,
  // Filings come through Gloom Cloud, behind a sign-in wall.
  modules: [secModule, disclosuresModule, riskFactorsModule, filingEventsModule, catalystsModule, mnaModule],
});

const browserNewsPlugin = composeBuiltinPlugin({
  ...newsPluginMeta,
  modules: [tickerNewsModule, browserNewsWireModule],
});

const browserGlobalMarketsPlugin = composeBuiltinPlugin({
  ...globalMarketsPluginMeta,
  modules: [worldIndicesModule, geoSeriesModule, sectorsModule, fxMatrixModule, relativeRotationModule],
});

const browserFuturesCommoditiesPlugin = composeBuiltinPlugin({
  ...futuresCommoditiesPluginMeta,
  modules: [
    commoditiesEnergyModule,
    ...[futuresModule, futuresCurveModule, cotModule, doeModule].map(runtimeOnly),
    { module: runtimeOnly(commodityBalancesModule), stateId: "commodity-balances" },
    { module: runtimeOnly(jodiModule), stateId: "jodi" },
  ],
});

const browserCryptoPlugin = composeBuiltinPlugin({
  ...cryptoPluginMeta,
  modules: [cryptoBoardModule, cryptoEtfFlowsModule, perpsModule],
});

const browserAltDataPlugin = composeBuiltinPlugin({
  ...altDataPluginMeta,
  modules: [
    ...[attentionModule, gpuModule].map((module) => ({ module, stateId: "market-overview" })),
    supplyChainModule,
    exposureModule,
    // Hiring data is a Gloom Cloud Pro dataset.
    jobsModule,
  ],
});

const browserQuantPlugin = composeBuiltinPlugin({
  ...quantPluginMeta,
  modules: [{ module: correlationModule, stateId: "market-overview" }, backtestModule, seasonalityModule, macroDayModule],
});

// The same panes as on the terminal.
const browserRatesMacroPlugin = composeBuiltinPlugin({
  ...ratesMacroPluginMeta,
  modules: [
    macroSharedResourcesModule,
    economicCalendarModule,
    econStatisticsModule,
    cpiModule,
    yieldCurveModule,
    ratePathModule,
    moneyMarketsModule,
    centralBankRatesModule,
    volatilityModule,
    marketValuationModule,
  ],
});

const browserCreditPlugin = composeBuiltinPlugin({
  ...creditPluginMeta,
  modules: [
    fixedIncomeModule,
    cdsModule,
    creditBoardsModule,
    creditConditionsModule,
    treasuryAuctionsModule,
    bondCalculatorModule,
    traceBondsModule,
    treasuryDailyModule,
    primaryDealersModule,
    { module: creditDocumentsModule, stateId: "ticker-research" },
    { module: debtMaturitiesModule, stateId: "ticker-research" },
  ],
});
browserCreditPlugin.hosts = [...FIXED_INCOME_HOSTS];

// The calendar keeps Macro's state namespace, as on the desktop and terminal.
// Calls and the ripple keep the Ticker Research namespace they used on the web.
const browserEarningsPlugin = composeBuiltinPlugin({
  ...earningsPluginMeta,
  description: "Earnings calendar, call transcripts, and the earnings ripple through customers and suppliers.",
  modules: [
    earningsModule,
    { module: earningsCallsModule, stateId: "ticker-research" },
    { module: earningsRippleModule, stateId: "ticker-research" },
  ],
});

/** Reviewed browser catalog. */
export const browserBuiltinPlugins: readonly GloomPlugin[] = [
  {
    ...gloomberbCloudPlugin,
    panes: gloomberbCloudPlugin.panes?.map((pane) => pane.id === "chat"
      ? Object.create(Object.getPrototypeOf(pane), {
        ...Object.getOwnPropertyDescriptors(pane),
        settings: { value: browserChatSettings, enumerable: true },
      })
      : pane),
  },
  browserPortfolioPlugin,
  browserTickerCorePlugin,
  browserOptionsVolatilityPlugin,
  browserOwnershipPlugin,
  browserFilingsPlugin,
  browserApplicationPlugin,
  browserNewsPlugin,
  browserGlobalMarketsPlugin,
  screenersPlugin,
  browserFuturesCommoditiesPlugin,
  browserCryptoPlugin,
  browserAltDataPlugin,
  browserQuantPlugin,
  marketHeatmapPlugin,
  marketHaltsPlugin,
  fearGreedPlugin,
  membersPlugin,
  ipoCalendarPlugin,
  commentLettersPlugin,
  browserRatesMacroPlugin,
  browserCreditPlugin,
  browserEarningsPlugin,
  alertsPlugin,
  researchSearchPlugin,
  customViewPlugin,
];

/**
 * The plugin list the hosted web app runs: the reviewed built-ins above plus the plugins compiled into
 * the build from their own repositories, which arrive as loaded modules rather than imports (see `renderers/browser/bundled-plugins.ts`).
 */
export function getBrowserPlugins(
  bundledPlugins: readonly LoadedExternalPlugin[] = [],
): readonly GloomPlugin[] {
  return [
    ...browserBuiltinPlugins,
    ...bundledPlugins.filter((entry) => !entry.unsupportedTarget && (!entry.error || entry.plugin.panes?.length)).map((entry) => entry.plugin),
  ];
}
