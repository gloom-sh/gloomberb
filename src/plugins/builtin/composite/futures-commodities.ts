import { composeBuiltinPlugin } from "../plugin-module";
import { runtimeOnly } from "./shared";
import { futuresCommoditiesPluginMeta } from "../builtin-plugin-meta";
import { commoditiesEnergyModule } from "../commodities/commodities-energy";
import { commodityBalancesModule } from "../commodities/commodity-balances";
import { cotModule } from "../commodities/cot";
import { doeModule } from "../commodities/doe";
import { futuresModule } from "../commodities/futures";
import { futuresCurveModule } from "../commodities/futures-curve";
import { jodiModule } from "../commodities/jodi";

export const futuresCommoditiesPlugin = composeBuiltinPlugin({
  ...futuresCommoditiesPluginMeta,
  modules: [
    commoditiesEnergyModule,
    runtimeOnly(futuresModule),
    runtimeOnly(futuresCurveModule),
    runtimeOnly(cotModule),
    runtimeOnly(doeModule),
    { module: runtimeOnly(commodityBalancesModule), stateId: "commodity-balances" },
    { module: runtimeOnly(jodiModule), stateId: "jodi" },
  ],
});
