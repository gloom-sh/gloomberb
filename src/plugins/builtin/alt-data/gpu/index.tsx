import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { gpuBoardCache, gpuEventsCache, gpuHistoryCache } from "./client";
import { gpuHeadless } from "./headless";
import { GPU_MODELS, gpuArgument } from "./model";
import { GPU_SERIES } from "./series";

export const gpuModule: PluginModule = {
  panes: [{ id: "gpu", name: "GPU Rental Prices", icon: "G", shareItem: { argument: true }, ...lazyBuiltinComponent(() => import("./pane"), "GpuPane"), defaultPosition: "right", defaultMode: "floating",
    // Wide enough for the board with every Pro column and its longest name whole (`Hyperscaler index  4 providers`).
    defaultFloatingSize: { width: 126, height: 34 }, tableExport: true, headless: gpuHeadless }],
  paneTemplates: [{ id: "gpu-pane", paneId: "gpu", label: "GPU Rental Prices",
    description: "Pro GPU rental list prices, provider-declared spot and marketplace asks, with sourced price history and related equities. Free preview available.",
    keywords: ["gpu", "h100", "h200", "b200", "gb200", "compute", "rental", "neocloud", "hourly"],
    shortcut: { prefix: "GPU", argKind: "text", argOnlySelects: true, argPlaceholder: "GPU", argOptional: true,
      argOptions: () => GPU_MODELS.map((value) => ({ value, label: value })) }, headless: gpuHeadless,
    createInstance: (_context, options) => ({ placement: "floating", params: { gpuModel: gpuArgument(options?.arg) } }) }],
  series: GPU_SERIES,
  caches: [gpuBoardCache, gpuHistoryCache, gpuEventsCache],
};
