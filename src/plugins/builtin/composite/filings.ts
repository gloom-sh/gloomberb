import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { filingsPluginMeta } from "../builtin-plugin-meta";
import { catalystsModule } from "../filings/catalysts";
import { disclosuresModule } from "../filings/disclosures";
import { filingEventsModule } from "../filings/filing-events";
import { mnaModule } from "../filings/mna";
import { riskFactorsModule } from "../filings/risk-factors";
import { secModule } from "../filings/sec";

export const filingsPlugin = composeBuiltinPlugin({
  ...filingsPluginMeta,
  modules: [secModule, disclosuresModule, riskFactorsModule, filingEventsModule, catalystsModule, mnaModule].map(rendererOnly),
});
