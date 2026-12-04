import { composeBuiltinPlugin } from "../plugin-module";
import { ratesMacroPluginMeta } from "../builtin-plugin-meta";
import { centralBankRatesModule } from "../macro/central-bank-rates";
import { cpiModule } from "../macro/cpi";
import { economicCalendarModule } from "../macro/econ";
import { econStatisticsModule } from "../macro/econ-statistics";
import { macroSharedResourcesModule } from "../macro-resources";
import { marketValuationModule } from "../macro/market-valuation";
import { moneyMarketsModule } from "../macro/money-markets";
import { ratePathModule } from "../macro/rate-path";
import { volatilityModule } from "../macro/volatility";
import { yieldCurveModule } from "../macro/yield-curve";

export const ratesMacroPlugin = composeBuiltinPlugin({
  ...ratesMacroPluginMeta,
  modules: [
    // The FRED cache the other panes and the chart composer read too. Every
    // plugin is set up whether or not it is switched on, so it stays attached.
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
