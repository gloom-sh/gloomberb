import { GPU_TERMS, type GpuBoardRow, type GpuTerm } from "../../../../api-client/gpu";
import type { CurveSeries } from "../../../../components";
import { SERIES_COLORS } from "../../../../theme/series-colors";
import { gpuMedian, gpuSource } from "./model";

/** What a commitment rate asks for, as a column and in words. `open` is a reserved rate whose length the provider does not publish. */
export type GpuTermKey = GpuTerm | "open";
const TERM_TEXT: Record<GpuTermKey, { short: string; long: string; months: number | null }> = {
  open: { short: "Reserved", long: "reserved, length not published", months: null },
  flex: { short: "Flex", long: "flexible start", months: null },
  block: { short: "Block", long: "dated block", months: null },
  "1m": { short: "1M", long: "1 month", months: 1 }, "3m": { short: "3M", long: "3 months", months: 3 }, "6m": { short: "6M", long: "6 months", months: 6 },
  "1y": { short: "1Y", long: "1 year", months: 12 }, "2y": { short: "2Y", long: "2 years", months: 24 }, "3y": { short: "3Y", long: "3 years", months: 36 },
  "5y": { short: "5Y", long: "5 years", months: 60 },
};
const TERM_ORDER: readonly GpuTermKey[] = ["open", ...GPU_TERMS];
export const gpuTermShort = (term: GpuTermKey) => TERM_TEXT[term].short;
export const gpuTermLong = (term: GpuTermKey) => TERM_TEXT[term].long;
/** A row's commitment in words; a term this version does not know reads as sent. */
export const gpuTermText = (row: Pick<GpuBoardRow, "term">): string => row.term ? TERM_TEXT[row.term]?.long ?? row.term : "";

/** One provider's commitment rates for one variant of a GPU, beside what it charges on demand. */
export interface GpuTermRow {
  id: string;
  provider: string;
  formFactor: string | null;
  memoryGb: number | null;
  onDemand: number | null;
  prices: Partial<Record<GpuTermKey, number>>;
  /** The deepest commitment discount against its own on-demand rate, in percent. */
  deepest: number | null;
}

export interface GpuTermSheet {
  terms: GpuTermKey[];
  rows: GpuTermRow[];
  /**
   * The middle discount per term, each provider against its own on-demand rate, so a dear provider does not read as
   * a dear term. One provider's discount is its own row, not a middle.
   */
  typical: Partial<Record<GpuTermKey, number>>;
}

const variantKey = (row: Pick<GpuBoardRow, "provider" | "source" | "skuKey" | "formFactor" | "memoryGb">) =>
  `${gpuSource(row)}|${row.formFactor ?? ""}|${row.memoryGb ?? ""}`;
const isTerm = (term: string): term is GpuTerm => (GPU_TERMS as readonly string[]).includes(term);

/** One GPU's commitment rates by provider and length. */
export function gpuTermSheet(board: readonly GpuBoardRow[], model: string): GpuTermSheet {
  const quotes = board.filter((row) => row.gpuModel === model && row.providerClass !== "aggregate");
  const onDemand = new Map<string, number>();
  // A provider's own list rate stands before a marketplace's offer of its machines.
  for (const basis of ["ask", "list"] as const) {
    for (const row of quotes) if (row.basis === basis && !row.term) onDemand.set(variantKey(row), row.pricePerGpuHr);
  }
  const rows = new Map<string, GpuTermRow>();
  for (const quote of quotes) {
    if (quote.basis !== "reserved" || (quote.term && !isTerm(quote.term))) continue;
    const id = variantKey(quote), term = quote.term ?? "open";
    const row = rows.get(id) ?? { id, provider: gpuSource(quote), formFactor: quote.formFactor, memoryGb: quote.memoryGb,
      onDemand: onDemand.get(id) ?? null, prices: {}, deepest: null };
    row.prices[term] = Math.min(row.prices[term] ?? Infinity, quote.pricePerGpuHr);
    if (row.onDemand) row.deepest = (Math.min(...Object.values(row.prices)) / row.onDemand - 1) * 100;
    rows.set(id, row);
  }
  const ordered = [...rows.values()].sort((a, b) => a.provider.localeCompare(b.provider)
    || Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM") || (b.memoryGb ?? 0) - (a.memoryGb ?? 0));
  const terms = TERM_ORDER.filter((term) => ordered.some((row) => row.prices[term] !== undefined));
  const typical: GpuTermSheet["typical"] = {};
  for (const term of terms) {
    const quoted = ordered.filter((row) => row.onDemand && row.prices[term] !== undefined);
    const gap = gpuMedian(quoted.map((row) => (row.prices[term]! / row.onDemand! - 1) * 100));
    if (gap !== null && new Set(quoted.map((row) => row.provider)).size > 1) typical[term] = gap;
  }
  return { terms, rows: ordered, typical };
}

const ON_DEMAND_POINT = { id: "now", label: "On demand", x: 0 };

/** Providers a chart of commitments can hold apart. */
const MAX_CURVES = 6;

/**
 * Each provider's commitment rates by length, as a share of its own on-demand rate. A line per provider and none
 * across them: every length is quoted by different providers, so an average would bend where the providers change.
 */
export function gpuTermCurves(sheet: GpuTermSheet, pickedId: string | null, colors: { picked: string }): CurveSeries[] {
  const lengths = sheet.terms.filter((term) => TERM_TEXT[term].months !== null);
  const quoted = sheet.rows.filter((row) => row.onDemand && lengths.some((term) => row.prices[term] !== undefined));
  const shown = quoted.slice(0, MAX_CURVES);
  const picked = quoted.find((row) => row.id === pickedId);
  if (picked && !shown.includes(picked)) shown[MAX_CURVES - 1] = picked;
  if (!lengths.length) return [];
  return shown.map((row, index): CurveSeries => ({
    id: row.id, role: row === (picked ?? shown[0]) ? "primary" : "ghost",
    label: shown.some((other) => other !== row && other.provider === row.provider) ? [row.provider, row.formFactor].filter(Boolean).join(" ") : row.provider,
    color: row === picked ? colors.picked : SERIES_COLORS[index % SERIES_COLORS.length]!,
    // A length the provider does not sell is left out, not a hole: its line runs on to the next one it does.
    points: [{ ...ON_DEMAND_POINT, value: 100 }, ...lengths.flatMap((term) => row.prices[term] === undefined ? []
      : [{ id: term, label: TERM_TEXT[term].short, x: TERM_TEXT[term].months!, value: row.prices[term]! / row.onDemand! * 100 }])],
  }));
}
