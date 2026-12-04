import { composeBuiltinPlugin } from "../plugin-module";
import { applicationPluginMeta } from "../builtin-plugin-meta";
import { changelogModule } from "../app/changelog";
import { connectionsModule } from "../app/connections";
import { docsModule } from "../app/docs";
import { helpModule } from "../app/help";
import { layoutManagerModule } from "../app/layout-manager";
import { pluginMarketplaceModule } from "../app/plugin-marketplace";
import { roadmapModule } from "../cloud/roadmap";

export const applicationPlugin = composeBuiltinPlugin({
  ...applicationPluginMeta,
  modules: [layoutManagerModule, pluginMarketplaceModule, helpModule, changelogModule, connectionsModule, docsModule, roadmapModule],
});
