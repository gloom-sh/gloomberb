import { composeBuiltinPlugin } from "../plugin-module";
import { cryptoPluginMeta } from "../builtin-plugin-meta";
import { cryptoBoardModule } from "../crypto/crypto-board";
import { cryptoEtfFlowsModule } from "../crypto/crypto-etf-flows";
import { perpsModule } from "../crypto/perps";

export const cryptoPlugin = composeBuiltinPlugin({
  ...cryptoPluginMeta,
  modules: [cryptoBoardModule, cryptoEtfFlowsModule, perpsModule],
});
