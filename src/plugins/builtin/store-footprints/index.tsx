import type { PluginModule } from "../plugin-module";
import { storeFootprintsCache } from "./client";
import { storeFootprintsHeadless } from "./headless";

export const storeFootprintsModule: PluginModule = {
  panes: [
    {
      id: "store-footprints",
      name: "Store Footprints",
      icon: "S",
      get component(): typeof import("./pane").StoreFootprintsPane {
        const { StoreFootprintsPane } = require("./pane");
        return StoreFootprintsPane;
      },
      defaultPosition: "right",
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 110, height: 32 },
      tableExport: true,
      headless: storeFootprintsHeadless,
    },
  ],
  paneTemplates: [
    {
      id: "store-footprints-pane",
      paneId: "store-footprints",
      label: "Store Footprints",
      description: "Physical retail and restaurant store counts, 30-day openings and closures, ratings, and branch directories.",
      keywords: ["stores", "footprints", "locations", "branches", "retail", "restaurants", "openings", "osm", "asia"],
      shortcut: {
        prefix: "STORES",
        argKind: "text",
        argPlaceholder: "Ticker or brand",
        argOptional: true,
      },
      headless: storeFootprintsHeadless,
      createInstance: (_context, options) => ({
        placement: "floating",
        params: { query: options?.arg?.trim() ?? "" },
      }),
    },
  ],
  caches: [storeFootprintsCache],
};
