import type { PluginModule } from "../plugin-module";
import { altKpisCache } from "./client";
import { altKpisHeadless } from "./headless";

export const altKpisModule: PluginModule = {
  panes: [
    {
      id: "alt-kpis",
      name: "Operational KPIs & SSS",
      icon: "K",
      get component(): typeof import("./pane").AltKpisPane {
        const { AltKpisPane } = require("./pane");
        return AltKpisPane;
      },
      defaultPosition: "right",
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 114, height: 34 },
      tableExport: true,
      headless: altKpisHeadless,
    },
  ],
  paneTemplates: [
    {
      id: "alt-kpis-pane",
      paneId: "alt-kpis",
      label: "Operational KPIs & SSS",
      description: "High-frequency operational KPIs, monthly same-store sales, unit deliveries, and sector demand series.",
      keywords: ["kpi", "akpi", "sss", "same-store", "monthly", "sales", "deliveries", "traffic", "asia", "altdata"],
      shortcut: {
        prefix: "AKPI",
        argKind: "text",
        argPlaceholder: "Ticker or entity",
        argOptional: true,
      },
      headless: altKpisHeadless,
      createInstance: (_context, options) => ({
        placement: "floating",
        params: { query: options?.arg?.trim() ?? "" },
      }),
    },
  ],
  caches: [altKpisCache],
};
