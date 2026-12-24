import type { SeriesDefinition } from "../../../../series/types";
import { cachedSeriesNote } from "../../shared/series-warning";
import { loadGpuBoard, loadGpuHistory, loadGpuIndexSeries } from "./client";
import { GPU_MODELS, gpuListIndex } from "./model";
import { gpuIndexLine } from "./price-index";

/** What the GPU pane says when the free preview leaves history out. */
const GPU_PRO_ONLY = "Full history is available with Pro.";
const BASE = { frequency: "daily", group: "Alternative data" } as const;
const TAGS = ["GPU", "rental", "compute", "cloud"];

const both = ["on-demand", "spot"], onDemand = ["on-demand"];
/** Every index line the server publishes, by GPU and form factor, in the pane's order. */
const INDEX_GPUS: readonly (readonly [name: string, id: string, markets: readonly string[]])[] = [
  ["H100 SXM", "h100:sxm", both], ["H100 PCIe", "h100:pcie", onDemand], ["H200 SXM", "h200:sxm", both], ["B200 SXM", "b200:sxm", both],
  ["B300 SXM", "b300:sxm", both], ["GB200 NVL72", "gb200:nvl72", onDemand], ["A100 SXM", "a100:sxm", both], ["A100 PCIe", "a100:pcie", onDemand],
  ["MI300X OAM", "mi300x:oam", onDemand], ["L40S PCIe", "l40s:pcie", both], ["RTX PRO 6000 PCIe", "rtx-pro-6000:pcie", both],
  ["GH200", "gh200", onDemand], ["L40 PCIe", "l40:pcie", onDemand], ["A40 PCIe", "a40:pcie", onDemand], ["A10 PCIe", "a10:pcie", onDemand],
  ["L4 PCIe", "l4:pcie", onDemand], ["V100", "v100", onDemand], ["A6000 PCIe", "a6000:pcie", onDemand], ["RTX 3090", "rtx-3090:pcie", onDemand],
  ["RTX 4090", "rtx-4090:pcie", onDemand], ["RTX 5090", "rtx-5090:pcie", onDemand], ["RTX 6000 Ada", "rtx-6000:pcie", onDemand],
];
const marketText = (market: string) => market === "spot" ? "spot" : "on demand";

/** Gloom's index as a series: a GPU like for like in today's dollars, the composite as its level. */
function indexSeries(id: string, name: string, market: string, composite = false): SeriesDefinition {
  const seriesId = `${id}:${market}`;
  return {
    ...BASE,
    id: `gpu:index-${seriesId.replaceAll(":", "-")}`,
    name: `${name} rental index, ${marketText(market)}`,
    unit: composite ? "index" : "USD/GPU-hour",
    tags: [...TAGS, "index", market, name],
    description: composite
      ? `What data center GPUs rent for ${marketText(market)}, one vote per GPU, as a level that starts at 100. The last 30 days are free, all of it needs Pro.`
      : `What one ${name} rents for ${marketText(market)} on average across providers, like for like in today's dollars: each provider is compared only with its own earlier prices. The last 30 days are free, all of it needs Pro.`,
    load: async () => {
      const index = await loadGpuIndexSeries(seriesId);
      const latest = index.payload.latest[0];
      if (!latest) throw new Error(`No ${name} ${marketText(market)} index is published yet.`);
      return {
        points: gpuIndexLine(latest, index.payload.points),
        ...(index.payload.access?.locked ? { warning: "The last 30 days; the full history needs Pro." } : {}),
        ...cachedSeriesNote(index),
      };
    },
  };
}

/** Gloom's index lines, and each GPU's median list price. */
export const GPU_SERIES: readonly SeriesDefinition[] = [
  ...both.map((market) => indexSeries("gpu-compute", "Data center GPU", market, true)),
  ...INDEX_GPUS.flatMap(([name, id, markets]) => markets.map((market) => indexSeries(id, name, market))),
  ...GPU_MODELS.map((model): SeriesDefinition => ({
    ...BASE,
    id: `gpu:${model.toLowerCase().replaceAll(" ", "-")}-list-index`,
    name: `${model} rental list index`,
    unit: "USD/GPU-hour",
    tags: [...TAGS, "list price", model],
    description: `Median list price to rent one ${model} from neocloud providers (hyperscalers where none list it), chained so a change of providers causes no jump, as GPU charts it. Needs Pro.`,
    style: "step",
    load: async () => {
      const board = await loadGpuBoard();
      if (board.payload.access?.locked) throw new Error(GPU_PRO_ONLY);
      const index = gpuListIndex(board.payload.rows, model);
      if (!index) throw new Error(`No ${model} list index is listed yet.`);
      const history = await loadGpuHistory({ id: index.id, daily: true });
      if (history.payload.access?.locked) throw new Error(GPU_PRO_ONLY);
      return {
        points: history.payload.points
          .filter((point) => `${point.source}:${point.skuKey}` === index.id)
          .map((point) => ({ date: point.observedAt, value: point.pricePerGpuHr })),
        ...cachedSeriesNote(history),
      };
    },
  })),
];
