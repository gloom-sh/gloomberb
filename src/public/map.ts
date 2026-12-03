/**
 * Public map layer extension surface for external plugins (`gloomberb/map`).
 *
 * Allows external plugins to register local geographic layers into the World
 * Map (`MAP`) catalog and read/write the shared map scope state key.
 */

export type {
  GeoBbox,
  GeoColumn,
  GeoEntitiesPayload,
  GeoEntityPayload,
  GeoEntityRow,
  GeoFeature,
  GeoFeaturesPayload,
  GeoLayerInfo,
  GeoPropValue,
} from "../api-client/geo";
export {
  registerLocalGeoLayer,
  type GeoScope,
  type LocalEntityQuery,
  type LocalFeatureQuery,
  type LocalGeoLayer,
} from "../plugins/builtin/world-venue-map/local-layers";
export { GEO_SCOPE_STATE_KEY } from "../plugins/builtin/world-venue-map/scope";
