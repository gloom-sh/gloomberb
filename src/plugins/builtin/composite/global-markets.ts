import { composeBuiltinPlugin } from "../plugin-module";
import { globalMarketsPluginMeta } from "../builtin-plugin-meta";
import { fxMatrixModule } from "../fx-matrix";
import { relativeRotationModule } from "../relative-rotation";
import { sectorsModule } from "../sectors";
import { geoSeriesModule } from "../geo-series";
import { worldIndicesModule } from "../world-indices";

export const globalMarketsPlugin = composeBuiltinPlugin({
  ...globalMarketsPluginMeta,
  modules: [worldIndicesModule, geoSeriesModule, sectorsModule, fxMatrixModule, relativeRotationModule],
});
