import { composeBuiltinPlugin } from "../plugin-module";
import { globalMarketsPluginMeta } from "../builtin-plugin-meta";
import { fxMatrixModule } from "../markets/fx-matrix";
import { relativeRotationModule } from "../markets/relative-rotation";
import { sectorsModule } from "../markets/sectors";
import { geoSeriesModule } from "../markets/geo-series";
import { worldIndicesModule } from "../markets/world-indices";

export const globalMarketsPlugin = composeBuiltinPlugin({
  ...globalMarketsPluginMeta,
  modules: [worldIndicesModule, geoSeriesModule, sectorsModule, fxMatrixModule, relativeRotationModule],
});
