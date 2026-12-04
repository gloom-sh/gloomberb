import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { attentionModule } from "../attention";
import { altDataPluginMeta } from "../builtin-plugin-meta";
import { exposureModule } from "../exposure";
import { gpuModule } from "../gpu";
import { jobsModule } from "../jobs";
import { supplyChainModule } from "../supply-chain";

export const altDataPlugin = composeBuiltinPlugin({
  ...altDataPluginMeta,
  modules: [
    ...[attentionModule, gpuModule].map((module) => ({ module, stateId: "market-overview" })),
    ...[supplyChainModule, exposureModule, jobsModule].map(rendererOnly),
  ],
});
