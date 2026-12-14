import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { countrySeries } from "./countries";
import { ASIA_MACRO_SERIES } from "./series";
import { statsCache } from "./cache";
import { STAT_CATEGORIES } from "./defs";
import { econStatisticsHeadless } from "./headless";
import { resolveStatArg, STATS, DEFAULT_STAT_ID } from "./stats";


const ECON_STATISTICS_PANE_ID = "econ-statistics";

export const econStatisticsModule: PluginModule = {
  series: [...countrySeries, ...ASIA_MACRO_SERIES],
  panes: [{
    id: ECON_STATISTICS_PANE_ID,
    name: "Economic Statistics",
    icon: "E",
    shareItem: { open: true, argument: true },
    ...lazyBuiltinComponent(() => import("./pane"), "EconStatisticsPane"),
    defaultPosition: "right",
    defaultMode: "floating",
    defaultFloatingSize: { width: 120, height: 36 },
    shotFitsRows: true,
  }],
  paneTemplates: [{
    id: "econ-statistics-pane",
    paneId: ECON_STATISTICS_PANE_ID,
    label: "Economic Statistics",
    description: "Inflation, labour, growth and rates by country, with US housing and other indicators.",
    keywords: [...new Set([
      "economic",
      "statistics",
      "macro",
      "indicators",
      "data",
      ...STAT_CATEGORIES.map((entry) => entry.label.toLowerCase()),
      ...STATS.flatMap((entry) => [entry.shortLabel, ...entry.keywords ?? []].map((keyword) => keyword.toLowerCase())),
    ])],
    shortcut: {
      prefix: "ECST",
      argPlaceholder: "statistic",
      argKind: "text", argOnlySelects: true,
      argOptional: true,
      argOptions: () => STATS.map((stat) => ({ value: stat.id, label: `${stat.label} (${stat.shortLabel})` })),
    },
    headless: econStatisticsHeadless,
    canCreate: () => true,
    createInstance: (_context, options) => ({
      settings: { stat: resolveStatArg(options?.arg)?.id ?? DEFAULT_STAT_ID },
    }),
  }],
  caches: [statsCache],
};
