import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { ownershipPluginMeta } from "../builtin-plugin-meta";
import { buybacksModule } from "../filings/buybacks";
import { dilutionModule } from "../filings/dilution";
import { holdersModule } from "../filings/holders";
import { insiderModule } from "../filings/insider";
import { shortInterestModule } from "../filings/short-interest";
import { shortVolumeModule } from "../filings/short-volume";
import { thirteenFModule } from "../filings/thirteenf";

export const ownershipPlugin = composeBuiltinPlugin({
  ...ownershipPluginMeta,
  description: "Holders, 13F funds, insider trades, Hong Kong buybacks, short interest and volume.",
  modules: [
    holdersModule,
    thirteenFModule,
    insiderModule,
    buybacksModule,
    dilutionModule,
    shortInterestModule,
    shortVolumeModule,
  ].map(rendererOnly),
});
