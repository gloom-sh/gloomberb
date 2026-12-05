/**
 * What `gloom shot HM` certifies: the tab the heat map drew, what its tiles are sized by, how many
 * tiles and sectors are plotted, and whether its snapshot had loaded.
 */
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { isNonNegativeInt, isRecord } from "../../../../utils/guards";
import { heatmapMove } from "./model";
import { heatmapTabId, type HeatmapBoardAsset, type HeatmapSizeBy, type HeatmapTabId } from "./portfolio";

/** What the tile areas follow: the pane's Size by, or a portfolio's position value, which it does not change. */
type HeatmapSizedBy = HeatmapSizeBy | "position-value";
const SIZED_BY: readonly HeatmapSizedBy[] = ["day-move", "market-cap", "sqrt-market-cap", "position-value"];

interface MarketHeatmapEvidence {
  kind: "market-heatmap";
  version: 1;
  complete: boolean;
  plottedValueCount: number;
  tab: HeatmapTabId;
  sizedBy: HeatmapSizedBy;
  tiles: number;
  sectors: number;
  /** Tiles colored by a move, not left grey for want of one. */
  moved: number;
}

interface HeatmapEvidenceInput {
  tab: HeatmapTabId;
  sizedBy: HeatmapSizedBy;
  /** A sector's tile, on a pane too small for single names, stands for its `members`. */
  tiles: readonly { item: { id: string; data: Pick<HeatmapBoardAsset, "sector"> }; members?: readonly { id: string }[] }[];
  /** The assets the tiles are colored by. */
  assets: readonly HeatmapBoardAsset[];
  /** Whether the tiles are grouped into sectors, rather than laid out flat. */
  grouped: boolean;
  /** A snapshot is on its way. */
  loading: boolean;
  /** The tiles are a retained board: its refresh failed, or the server served a stale snapshot. */
  retained: boolean;
}

function marketHeatmapEvidence({ tab, sizedBy, tiles, assets, grouped, loading, retained }: HeatmapEvidenceInput): MarketHeatmapEvidence {
  const sectors = grouped
    ? new Set(tiles.flatMap((tile) => (tile.item.data.sector ? [tile.item.data.sector] : []))).size
    : 0;
  // A tile is coloured by a move when any name it draws has one.
  const movedSymbols = new Set(assets.filter((asset) => heatmapMove(asset) != null).map((asset) => asset.symbol));
  const moved = tiles.filter((tile) => (tile.members ?? [tile.item]).some((name) => movedSymbols.has(name.id))).length;
  return {
    kind: "market-heatmap",
    version: 1,
    complete: !loading && !retained && moved > 0,
    plottedValueCount: tiles.length,
    tab,
    sizedBy,
    tiles: tiles.length,
    sectors,
    moved,
  };
}

export function useMarketHeatmapEvidence(input: HeatmapEvidenceInput) {
  useRemoteUiNode({
    role: "chart-data",
    label: "Rendered market heatmap",
    // The capture waits for a board that is still loading.
    getMetadata: () => ({ ...marketHeatmapEvidence(input), ready: !input.loading }),
  });
}

export const marketHeatmapScreenshotEvidence: PaneScreenshotEvidenceHook<MarketHeatmapEvidence> = {
  paneId: "market-heatmap",
  kind: "market-heatmap",
  label: "market heatmap",
  read(value) {
    if (!isRecord(value) || value.kind !== "market-heatmap" || value.version !== 1 || typeof value.complete !== "boolean"
      || !isNonNegativeInt(value.plottedValueCount) || value.tiles !== value.plottedValueCount
      || value.tab !== heatmapTabId(typeof value.tab === "string" ? value.tab : null)
      || !SIZED_BY.includes(value.sizedBy as HeatmapSizedBy)
      || !isNonNegativeInt(value.sectors) || value.sectors > value.tiles
      || !isNonNegativeInt(value.moved) || value.moved > value.tiles
      || (value.complete && value.moved === 0)) return null;
    return value as unknown as MarketHeatmapEvidence;
  },
  mismatches(evidence, { resolved, payload }) {
    const asked = capturedPaneSettings(payload)?.universe ?? resolved.options.universe;
    return evidence.tab === heatmapTabId(typeof asked === "string" ? asked : null) ? [] : ["Heat map tab differs from the request"];
  },
  unavailable(evidence) {
    return evidence?.complete ? [] : ["market heatmap"];
  },
  symbols() {
    return [];
  },
};
