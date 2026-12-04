import { composeBuiltinPlugin } from "../plugin-module";
import { rendererOnly } from "./shared";
import { optionsVolatilityPluginMeta } from "../builtin-plugin-meta";
import { ivHistoryModule } from "../derivatives/iv-history";
import { optionsModule } from "../derivatives/options";
import { optionsCalculatorModule } from "../derivatives/options-calculator";
import { optionsPositioningModule } from "../derivatives/options-positioning";
import { optionsScenarioModule } from "../derivatives/options-scenario";
import { realizedVolModule } from "../derivatives/realized-vol";
import { volSurfaceModule } from "../derivatives/vol-surface";

export const optionsVolatilityPlugin = composeBuiltinPlugin({
  ...optionsVolatilityPluginMeta,
  modules: [
    optionsModule,
    optionsPositioningModule,
    optionsCalculatorModule,
    optionsScenarioModule,
    volSurfaceModule,
    realizedVolModule,
    ivHistoryModule,
  ].map(rendererOnly),
});
