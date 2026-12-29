import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { gpuBoardCache, gpuEventsCache, gpuHistoryCache, gpuIndexCache } from "./client";
import { gpuHeadless } from "./headless";
import { GPU_MODELS, gpuArgument } from "./model";
import { GPU_SERIES } from "./series";

export const gpuModule: PluginModule = {
  panes: [{ id: "gpu", name: "GPU Rental Prices", icon: "G", shareItem: { argument: true }, ...lazyBuiltinComponent(() => import("./pane"), "GpuPane"), defaultPosition: "right", defaultMode: "floating",
    // Wide enough for the board with every Pro column and its longest name whole (`Hyperscaler index  4 providers`).
    defaultFloatingSize: { width: 126, height: 34 }, tableExport: true, headless: gpuHeadless }],
  paneTemplates: [{ id: "gpu-pane", paneId: "gpu", label: "GPU Rental Prices",
    description: "What every GPU rents for: Gloom's daily index on demand and on spot with years of history, and Pro list, spot, commitment and marketplace prices per provider. Free preview available.",
    keywords: ["gpu", "gpu index", "h100", "h200", "b200", "b300", "gb200", "a100", "compute", "rental", "neocloud", "hourly", "spot", "commitment"],
    shortcut: { prefix: "GPU", argKind: "text", argOnlySelects: true, argPlaceholder: "GPU", argOptional: true,
      argOptions: () => GPU_MODELS.map((value) => ({ value, label: value })) }, headless: gpuHeadless,
    createInstance: (_context, options) => ({ placement: "floating", params: { gpuModel: gpuArgument(options?.arg) } }) }],
  series: GPU_SERIES,
  caches: [gpuBoardCache, gpuIndexCache, gpuHistoryCache, gpuEventsCache],
};
