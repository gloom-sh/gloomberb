import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { seasonalityHeadless } from "./headless";
import { LOOKBACK_OPTIONS, SeasonalityPane } from "./pane";

export const seasonalityModule: PluginModule = {
  panes: [{
    id: "seasonality", name: "Seasonality", icon: "S", component: SeasonalityPane,
    defaultPosition: "right", shareItem: { ticker: true }, tickerFollower: true, defaultMode: "floating", defaultFloatingSize: { width: 112, height: 30 },
    tableExport: true,
    settings: { title: "Seasonality Settings", fields: [
      // Unset reads as the 10Y the pane shows.
      { key: "lookbackYears", label: "Lookback", type: "select", options: LOOKBACK_OPTIONS, defaultValue: "10" },
    ] },
  }],
  paneTemplates: [{ ...createTickerSurfacePaneTemplate({
    id: "seasonality-pane", paneId: "seasonality", label: "Seasonality",
    description: "Monthly returns by year, each month's average and hit rate, every year's path on one calendar, and returns by weekday and turn of month.",
    keywords: ["seas", "seasonality", "seasonal", "monthly returns", "calendar", "weekday", "day of week", "turn of month"], shortcut: "SEAS", publicShare: true,
  }), headless: seasonalityHeadless }],
};
