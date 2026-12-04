import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { attentionModule } from "../alt-data/attention";
import { altDataPluginMeta } from "../builtin-plugin-meta";
import { exposureModule } from "../alt-data/exposure";
import { gpuModule } from "../alt-data/gpu";
import { jobsModule } from "../alt-data/jobs";
import { supplyChainModule } from "../alt-data/supply-chain";

export const altDataPlugin = composeBuiltinPlugin({
  ...altDataPluginMeta,
  modules: [
    ...[attentionModule, gpuModule].map((module) => ({ module, stateId: "market-overview" })),
    ...[supplyChainModule, exposureModule, jobsModule].map(rendererOnly),
  ],
});
