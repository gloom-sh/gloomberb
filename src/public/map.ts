/**
 * Public map and geo-layer surface for external plugins (`gloomberb/map`).
 *
 * Lets external plugins register local geographic layers into the World Map
 * catalog, query geo layers and venue schedules, and read the shared map scope
 * state key.
 */

export type {
  CloudWorldVenueMapPayload,
  CloudWorldVenuePayload,
  WorldVenueSession,
} from "../api-client";
export {
  GEO_FEATURE_LIMIT,
  GEO_MAX_LIVE_LAYERS,
  getGeoEntities,
  getGeoFeatures,
  loadGeoCatalog,
  peekGeoCatalog,
  type GeoBbox,
  type GeoCluster,
  type GeoColumn,
  type GeoColumnFormat,
  type GeoEntitiesPayload,
  type GeoEntitiesQuery,
  type GeoEntityPayload,
  type GeoEntityRow,
  type GeoFeature,
  type GeoFeaturesPayload,
  type GeoLayerInfo,
  type GeoLayersPayload,
  type GeoPropValue,
  type GeoRequest,
  type GeoSeriesInfo,
  type GeoTickerLink,
} from "../api-client/geo";
export {
  GEO_SCOPE_STATE_KEY,
  isLocalGeoLayer,
  registerLocalGeoLayer,
  type GeoScope,
  type LocalEntityQuery,
  type LocalFeatureQuery,
  type LocalGeoLayer,
} from "../plugins/builtin/geo-series/local-layers";
export {
  ENTITY_PAGE_SIZE,
  cloudGeoRequest,
  loadEntityDetail,
  loadEntityPage,
  loadMapCatalog,
  loadWorldVenues,
  scopedGeoRequest,
} from "../plugins/builtin/geo-series/client";
export { formatGeoSeriesExpression } from "../plugins/builtin/chart-composer/series-expression";
