import { composeBuiltinPlugin } from "../plugin-module";
import { portfolioAnalyticsModule } from "../portfolio/analytics";
import { portfolioPluginMeta } from "../builtin-plugin-meta";
import { positionSizerModule } from "../portfolio/kelly-sizer";
import { portfolioListModule } from "../portfolio/portfolio-list";

export const portfolioPlugin = composeBuiltinPlugin({
  ...portfolioPluginMeta,
  modules: [portfolioListModule, portfolioAnalyticsModule, positionSizerModule],
});
