export type GpuBasis = "list" | "spot" | "ask" | "reserved" | "index" | "reference";

export const GPU_TERMS = ["flex", "block", "1m", "3m", "6m", "1y", "2y", "3y", "5y"] as const;
export type GpuTerm = typeof GPU_TERMS[number];
type GpuProvenance = "archive" | "official-history" | "live" | "reference";
interface GpuAccess { tier: "pro" | "preview"; preview: boolean; locked: boolean }

export interface GpuObservation {
  source: string;
  skuKey: string;
  provider: string;
  providerClass: "hyperscaler" | "neocloud" | "marketplace" | "aggregate";
  region: string;
  gpuModel: string;
  gpuCount: number;
  formFactor: string | null;
  memoryGb: number | null;
  basis: GpuBasis;
  /** What a reserved rate commits to: a length, a dated block, or a flexible start. Absent on rates without one. */
  term?: GpuTerm;
  pricePerGpuHr: number;
  priceNodeHr: number | null;
  currency: "USD";
  availability: string | null;
  observedAt: string;
  effectiveAt: string | null;
  provenance?: GpuProvenance;
  provenanceLabel?: string;
  evidenceUrl?: string | null;
  sourceUrl?: string | null;
  stats?: {
    n: number; min: number; max: number;
    p25?: number; p75?: number;
    constituents?: string[];
    rawMedian?: number;
    chainFactor?: number;
    constituentPrices?: Record<string, number>;
  };
}

export interface GpuBoardRow extends GpuObservation {
  id: string;
  label: string;
  sourceLabel: string;
  change1d: number | null;
  change7d: number | null;
  change30d: number | null;
  stale: boolean;
  lastError: string | null;
}

/** Gloom's daily settle: the official price of one GPU and form factor for a day, set at 20:00 UTC and never revised. */
export interface GpuSettle {
  id: string;
  /** The settle day, YYYY-MM-DD. */
  date: string;
  /** The moment the price stands for: the day at 20:00 UTC. */
  settleAt: string;
  gpuModel: string;
  formFactor: string;
  memoryGb: number | null;
  label: string;
  status: "settled" | "no-settle";
  pricePerGpuHr: number | null;
  currency: "USD";
  kind: "settle" | "correction";
  corrects: string | null;
  publishedAt: string;
  change1d: number | null;
  change7d: number | null;
  change30d: number | null;
}

export interface GpuBoardPayload {
  access?: GpuAccess;
  generatedAt: string;
  status: "available" | "partial" | "unavailable";
  asOf: string | null;
  stale: boolean;
  gaps: string[];
  rows: GpuBoardRow[];
  /** Each GPU's latest daily settle, the same on every plan. Older servers send none. */
  settles?: GpuSettle[];
}

export interface GpuHistoryPayload {
  access?: GpuAccess;
  generatedAt: string;
  points: GpuObservation[];
  /** Provider effective dates are separate from observations collected by Gloom. */
  effectivePoints: GpuObservation[];
}

export interface GpuEvent {
  id: string;
  origin?: "published" | "observed";
  kind: "price" | "membership" | "availability";
  provenance?: GpuProvenance;
  provenanceLabel?: string;
  evidenceUrl?: string | null;
  sourceUrl?: string | null;
  oldAvailability?: string | null;
  newAvailability?: string | null;
  source: string;
  skuKey: string;
  provider: string;
  gpuModel: string;
  formFactor: string | null;
  memoryGb: number | null;
  basis: GpuBasis;
  observedAt: string;
  effectiveAt: string | null;
  oldPrice: number;
  newPrice: number;
  changePct: number;
  oldMembers: string[] | null;
  newMembers: string[] | null;
}

export interface GpuEventsPayload { access?: GpuAccess; generatedAt: string; events: GpuEvent[] }
export interface GpuEventsQuery { gpuModel?: string; kind?: GpuEvent["kind"] }
/** `interval: "day"` keeps the last reading of each day. */
export interface GpuHistoryQuery { gpuModel?: string; basis?: GpuBasis; seriesId?: string; from?: string; to?: string; interval?: "day"; limit?: number }

type GpuIndexMarket = "on-demand" | "spot";

/** One day of Gloom's GPU index. */
export interface GpuIndexPoint {
  seriesId: string;
  /** The index day, YYYY-MM-DD, taken at 20:00 UTC. */
  date: string;
  /** The average rent across the providers quoting it that day; null on a composite, which has no single unit. */
  pricePerGpuHr: number | null;
  /** The level in dollars on a fixed base, so a published day keeps its price; absent from an older answer. */
  indexPricePerGpuHr?: number | null;
  /** The like-for-like line, 100 on the series' first day: each provider is compared only with its own earlier prices. */
  level: number;
  providers: number;
  /** Built afterwards from stored and archived prices, not as the day closed. */
  reconstructed: boolean;
  calculatedAt: string;
}

/** A series' newest day with its like-for-like moves in percent. */
export interface GpuIndexLatest extends GpuIndexPoint {
  kind: "gpu" | "composite";
  gpuModel: string | null;
  formFactor: string | null;
  memoryGb: number | null;
  market: GpuIndexMarket;
  label: string;
  historyStart: string;
  low: number | null;
  high: number | null;
  change1d: number | null;
  change7d: number | null;
  change30d: number | null;
  change90d: number | null;
  change1y: number | null;
  /** The newest levels, oldest first. */
  trail: number[];
}

export interface GpuIndexPayload {
  access?: GpuAccess;
  generatedAt: string;
  latest: GpuIndexLatest[];
  /** The daily history, sent when one GPU or series is asked for. */
  points: GpuIndexPoint[];
}
export interface GpuIndexQuery { gpuModel?: string; seriesId?: string; market?: GpuIndexMarket; from?: string; to?: string; limit?: number }
