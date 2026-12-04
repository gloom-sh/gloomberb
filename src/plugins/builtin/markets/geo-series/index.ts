import type { GeoRequest } from "../../../../api-client/geo";
import { CHART_COMPOSER_PANE_ID } from "../../../../types/config";
import type { HeadlessPaneContext } from "../../../../types/headless";
import type { PaneTemplateDef } from "../../../../types/plugin";
import { chartHeadless } from "../../equities/chart-composer/headless";
import type { PluginModule } from "../../plugin-module";
import { ACTIVITY_SERIES } from "./activity-series";
import { createChokepointInstance } from "./chokepoint-chart";
import { withTransitAverages } from "./chokepoint-report";
import { cloudGeoRequest } from "./client";
import { CHOKEPOINT_SERIES, createGeoChartSeriesCapability } from "./geo-series";

const chartComposerHeadless = chartHeadless("chart-composer-pane");

function contextGeoRequest(context: HeadlessPaneContext): GeoRequest {
  return <T>(path: string, init?: RequestInit) => context.apiClient.geo<T>(path, { ...init, signal: init?.signal ?? context.signal });
}

const chokepointTemplate: PaneTemplateDef = {
  id: "chokepoint-chart-pane",
  paneId: CHART_COMPOSER_PANE_ID,
  headless: {
    ...chartComposerHeadless,
    description: "Daily vessel transits through the main shipping chokepoints, or one chokepoint by name, with 7- and 28-day averages and the change on the same 28 days a year before.",
    load: async (args, context) => withTransitAverages(await chartComposerHeadless.load(args, context), contextGeoRequest(context), context),
    discovery: {
      ...chartComposerHeadless.discovery,
      aliases: ["chokepoint transits", "shipping chokepoints"],
      limitations: [
        "Transit counts are estimates from ships' position reports (AIS), published weekly a few days after the ships pass; the latest weeks can be revised.",
        "A ship that turns off its transponder is not counted.",
      ],
    },
  },
  label: "Chokepoint Transits",
  description: "Chart daily vessel transits through the main shipping chokepoints, or one of them.",
  keywords: ["chokepoint", "chokepoints", "transits", "suez", "panama", "hormuz", "malacca", "shipping", "strait", "canal"],
  shortcut: { prefix: "CHOKE", argPlaceholder: "chokepoint", argKind: "text", argOnlySelects: true, argOptional: true },
  canCreate: () => true,
  catalogSettings: {},
  createInstance: (_context, options) => createChokepointInstance(cloudGeoRequest, options?.arg),
};

export const geoSeriesModule: PluginModule = {
  paneTemplates: [chokepointTemplate],
  capabilities: [createGeoChartSeriesCapability()],
  series: [...CHOKEPOINT_SERIES, ...ACTIVITY_SERIES],
};
