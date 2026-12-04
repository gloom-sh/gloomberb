import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { tickerCorePluginMeta } from "../builtin-plugin-meta";
import { chartComposerModule } from "../equities/chart-composer";
import { userSeriesModule } from "../equities/chart-composer/user-series";
import { companyKpisModule } from "../equities/company-kpis";
import { dividendYieldModule } from "../equities/dividend-yield";
import { estimateRevisionsModule } from "../equities/estimate-revisions";
import { executivesModule } from "../equities/executives";
import { peBandModule } from "../equities/pe-band";
import { researchModule } from "../equities/research";
import { revenueBreakdownModule } from "../equities/revenue-breakdown";
import { reverseDcfModule } from "../equities/reverse-dcf";
import { tickerDetailModule } from "../equities/ticker-detail";
import { timeSalesModule } from "../equities/time-sales";

export const tickerCorePlugin = composeBuiltinPlugin({
  ...tickerCorePluginMeta,
  modules: [
    ...[
      tickerDetailModule,
      chartComposerModule,
      researchModule,
      estimateRevisionsModule,
      companyKpisModule,
      revenueBreakdownModule,
      dividendYieldModule,
      reverseDcfModule,
      peBandModule,
      executivesModule,
      timeSalesModule,
    ].map(rendererOnly),
    // Reads the profile's series folder, so it runs where the disk is: the desktop backend too.
    userSeriesModule,
  ],
});
