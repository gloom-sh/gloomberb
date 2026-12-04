import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { backtestModule } from "../quant/backtest";
import { quantPluginMeta } from "../builtin-plugin-meta";
import { correlationModule } from "../quant/correlation";
import { macroDayModule } from "../quant/macro-day";
import { seasonalityModule } from "../quant/seasonality";

export const quantPlugin = composeBuiltinPlugin({
  ...quantPluginMeta,
  modules: [
    { module: correlationModule, stateId: "market-overview" },
    ...[backtestModule, seasonalityModule, macroDayModule].map(rendererOnly),
  ],
});
