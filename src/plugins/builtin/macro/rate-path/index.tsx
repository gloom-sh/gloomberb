import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { ratePathCache } from "./client";
import { ratePathHeadless } from "./headless";

export const ratePathModule: PluginModule = {
  panes: [{ id: "rate-path", name: "US Rate Path", icon: "R", ...lazyBuiltinComponent(() => import("./pane"), "RatePathPane"),
    defaultPosition: "right", defaultMode: "floating", defaultFloatingSize: { width: 86, height: 30 },
    tableExport: true, headless: ratePathHeadless }],
  paneTemplates: [{
    id: "rate-path-pane", paneId: "rate-path", label: "US Rate Path",
    description: "Futures-implied Fed rate path and estimated target odds after each meeting.",
    keywords: ["rates", "fed", "fomc", "futures", "probability", "wirp", "ffip"],
    shortcut: { prefix: "WIRP", aliases: ["FFIP"] }, headless: ratePathHeadless,
  }],
  caches: [ratePathCache],
};
