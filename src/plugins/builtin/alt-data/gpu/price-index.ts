import type { GpuBoardRow, GpuIndexLatest, GpuIndexPoint } from "../../../../api-client/gpu";
import { staticSeries } from "../../../../components/chart/static/series";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { PricePoint } from "../../../../types/financials";
import type { SortComparableValue } from "../../../../utils/sort-values";
import { gpuBasisColor, gpuIndexPrice, gpuModelOrder } from "./model";
import { gpuTermSheet } from "./terms";

/** One GPU of Gloom's index: on demand and spot on one line. */
export interface GpuIndexRow {
  id: string;
  name: string;
  gpuModel: string | null;
  formFactor: string | null;
  memoryGb: number | null;
  onDemand: GpuIndexLatest | null;
  spot: GpuIndexLatest | null;
  /** The market the row's moves and trend are read from: on demand, else spot. */
  lead: GpuIndexLatest;
  /** Spot against on demand, in percent. */
  spotGap: number | null;
  /** The middle discount for committing a year, each provider against its own on-demand rate, in percent. The free board has none. */
  yearGap: number | null;
}

type IndexPrice = Pick<GpuIndexPoint, "pricePerGpuHr" | "indexPricePerGpuHr">;

/** The composite across the data center GPUs; it has a level, no price. */
const COMPOSITE_NAME = "All data center GPUs";

const yearDiscount = (rows: readonly GpuBoardRow[], gpuModel: string, formFactor: string | null): number | null =>
  gpuTermSheet(rows.filter((row) => row.formFactor === formFactor), gpuModel).typical["1y"] ?? null;

export function gpuIndexRows(latest: readonly GpuIndexLatest[], board: readonly GpuBoardRow[] = []): GpuIndexRow[] {
  const groups = new Map<string, GpuIndexLatest[]>();
  for (const row of latest) {
    const id = row.kind === "composite" ? "composite" : `${row.gpuModel}:${row.formFactor ?? ""}`;
    groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  return [...groups].map(([id, markets]): GpuIndexRow => {
    const onDemand = markets.find((row) => row.market === "on-demand") ?? null;
    const spot = markets.find((row) => row.market === "spot") ?? null;
    const lead = onDemand ?? spot!;
    const onDemandPrice = onDemand && gpuIndexPrice(onDemand);
    const spotPrice = spot && gpuIndexPrice(spot);
    return {
      id, name: lead.gpuModel ?? COMPOSITE_NAME, gpuModel: lead.gpuModel, formFactor: lead.formFactor, memoryGb: lead.memoryGb,
      onDemand, spot, lead,
      spotGap: onDemandPrice && spotPrice ? (spotPrice / onDemandPrice - 1) * 100 : null,
      yearGap: lead.gpuModel ? yearDiscount(board, lead.gpuModel, lead.formFactor) : null,
    };
  }).sort((a, b) => Number(a.gpuModel !== null) - Number(b.gpuModel !== null) || gpuModelOrder(a.name, b.name)
    || Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM") || (a.formFactor ?? "").localeCompare(b.formFactor ?? ""));
}

/** A series' newest figure: dollars an hour for a GPU, points for the composite. */
export const gpuIndexFigure = (row: IndexPrice & Pick<GpuIndexLatest, "level">) => gpuIndexPrice(row) ?? row.level;
export const formatGpuIndexFigure = (value: number, composite: boolean) => composite ? value.toFixed(1) : `$${value.toFixed(2)}`;

export type GpuIndexChangeKey = "change1d" | "change7d" | "change30d" | "change1y";

/** A column's value for sorting. */
export function gpuIndexSortValue(row: GpuIndexRow, column: string): SortComparableValue {
  switch (column) {
    case "gpu": return row.name;
    case "price": return row.onDemand && gpuIndexPrice(row.onDemand);
    case "spot": return row.spot && gpuIndexPrice(row.spot);
    case "spotGap": return row.spotGap;
    case "yearGap": return row.yearGap;
    case "range": return row.lead.high;
    case "providers": return row.lead.providers;
    case "change1d": case "change7d": case "change30d": case "change1y": return row.lead[column];
    default: return null;
  }
}

/** The moment an index day stands for. */
const indexInstant = (date: string) => new Date(`${date}T20:00:00Z`);

/**
 * The like-for-like line in dollars, so a cheap provider joining draws no fall and moves no earlier day. An answer
 * without the index's own prices carries the newest one back by the level. The composite reads as its level.
 */
export function gpuIndexLine(latest: IndexPrice & Pick<GpuIndexLatest, "level">, points: readonly GpuIndexPoint[]): { date: Date; value: number }[] {
  const newest = gpuIndexPrice(latest);
  const scale = newest === null ? 1 : newest / latest.level;
  return [...points].sort((a, b) => a.date.localeCompare(b.date)).map((point) => ({ date: indexInstant(point.date), value: point.indexPricePerGpuHr ?? point.level * scale }));
}

export function gpuIndexTrail(row: GpuIndexLatest): PricePoint[] {
  const end = indexInstant(row.date).getTime();
  return row.trail.map((close, index) => ({ date: new Date(end - (row.trail.length - 1 - index) * 86_400_000), close }));
}

export const GPU_INDEX_RANGES = [
  { value: "3M", label: "3M", days: 91 }, { value: "1Y", label: "1Y", days: 365 }, { value: "MAX", label: "All", days: Infinity },
] as const;

const MARKET_LINES = [["onDemand", "on demand", "list"], ["spot", "spot", "spot"]] as const;

/** A GPU's on-demand and spot lines over the range, ending on their newest day. */
export function gpuIndexChart(row: GpuIndexRow, points: ReadonlyMap<string, readonly GpuIndexPoint[]>, days: number): ResolvedSeries[] {
  const composite = row.gpuModel === null;
  const start = indexInstant(row.lead.date).getTime() - days * 86_400_000;
  const name = [row.name, row.formFactor].filter(Boolean).join(" ");
  return MARKET_LINES.flatMap(([market, label, basis]) => {
    const latest = row[market];
    if (!latest) return [];
    const line = gpuIndexLine(latest, points.get(latest.seriesId) ?? []).filter((point) => point.date.getTime() >= start);
    if (line.length < 2) return [];
    return [{
      ...staticSeries(line.map((point) => ({ ...point, observedAt: point.date })), {
        id: `gpu-index:${latest.seriesId}`, label: `${name} ${label}`, color: gpuBasisColor(basis), calendarSpaced: true,
      }),
      unit: composite ? "index" : "$/GPU-hr", unitGroup: composite ? "gpu-index" : "gpu-rental-usd",
    }];
  });
}
