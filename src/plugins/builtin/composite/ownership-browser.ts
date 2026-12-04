import { composeBuiltinPlugin } from "../plugin-module";
import { ownershipPluginMeta } from "../builtin-plugin-meta";
import { buybacksModule } from "../filings/buybacks";
import { dilutionModule } from "../filings/dilution";
import { holdersModule } from "../filings/holders";
import { insiderModule } from "../filings/insider";
import { shortInterestModule } from "../filings/short-interest";
import { shortVolumeModule } from "../filings/short-volume";
import { thirteenFModule } from "../filings/thirteenf";

/** The web app's Ownership & Insiders plugin. */
export const browserOwnershipPlugin = composeBuiltinPlugin({
  ...ownershipPluginMeta,
  description: "Holders, 13F funds, insider trades, Hong Kong buybacks, short interest and volume.",
  // The public 13F fallback goes through the same host proxy as other plugins.
  hosts: ["forms13f.com"],
  modules: [
    holdersModule,
    thirteenFModule,
    // Form 4s come through Gloom Cloud, behind a sign-in wall.
    insiderModule,
    buybacksModule,
    dilutionModule,
    // Daily volume shares open this pane.
    shortInterestModule,
    shortVolumeModule,
  ],
});
