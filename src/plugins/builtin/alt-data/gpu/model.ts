import { MISSING_VALUE } from "../../../../utils/format";
import { formatShortDate, formatWeekdayDay } from "../../../../utils/datetime-format";
import { GPU_TERMS, type GpuBasis, type GpuBoardRow, type GpuEvent, type GpuIndexLatest, type GpuObservation, type GpuSettle } from "../../../../api-client/gpu";
import { staticSeries } from "../../../../components/chart/static/series";
import { SERIES_COLORS } from "../../../../theme/series-colors";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { PricePoint } from "../../../../types/financials";
import { formatReaderClock, parseInstant, readerDate, readerZoneLabel } from "../../../../utils/utc-time";

export const GPU_TABS = [{ value: "index", label: "Index" }, { value: "board", label: "Board" }, { value: "terms", label: "Terms" }, { value: "history", label: "History" },
  { value: "availability", label: "Availability" }, { value: "changes", label: "Changes" }, { value: "equities", label: "Equities" }] as const;
export type GpuTab = typeof GPU_TABS[number]["value"];
export const gpuTab = (value: unknown): GpuTab => GPU_TABS.find((tab) => tab.value === value)?.value ?? "board";
export const GPU_MODELS = ["H100", "H200", "B200", "B300", "GB200", "GB300", "A100", "MI300X", "MI355X", "L40S", "RTX PRO 6000"];
export const gpuArgument = (value: string | null | undefined) => (value ?? "").trim().toUpperCase().replace(/\s+/g, " ");
/** After the ones above, the other data center chips, newest first; workstation and gaming cards follow by name. */
const GPU_ORDER = [...GPU_MODELS, "RUBIN", "MI350X", "MI325X", "GH200", "H200 NVL", "L40", "A40", "A30", "A10", "L4", "V100", "T4",
  "TPU V7", "TPU V6E", "TPU V5P", "TPU V5E", "TRAINIUM3", "TRAINIUM2", "TRAINIUM", "GAUDI2"];
const gpuModelRank = (name: string) => GPU_ORDER.indexOf(name) < 0 ? GPU_ORDER.length : GPU_ORDER.indexOf(name);
/** Board order: the GPUs people rent most first, the rest by name. */
export const gpuModelOrder = (a: string, b: string) => gpuModelRank(a) - gpuModelRank(b) || a.localeCompare(b);

/** Every GPU name a reader can ask for: the ones on this board and the ones the full board carries. */
export const gpuFamilies = (rows: readonly Pick<GpuObservation, "gpuModel">[]) =>
  [...new Set([...GPU_MODELS, ...rows.map((row) => row.gpuModel)])].sort(gpuModelOrder);

/** A GPU name as typed, for comparison: case, spaces, dashes and underscores do not matter. */
const gpuKey = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, "");

/** The GPU a typed name means, so "h100", "H-100" and "H100 80GB SXM" all read H100. */
export function gpuFamily(query: string, families: readonly string[]): string | null {
  const words = query.trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return null;
  const ordered = [...new Set(families)].sort(gpuModelOrder);
  for (let count = words.length; count > 0; count -= 1) {
    const key = gpuKey(words.slice(0, count).join(""));
    const exact = ordered.find((family) => gpuKey(family) === key);
    if (exact) return exact;
  }
  const key = gpuKey(query);
  return ordered.find((family) => gpuKey(family).startsWith(key))
    ?? [...ordered].sort((a, b) => gpuKey(b).length - gpuKey(a).length).find((family) => key.startsWith(gpuKey(family)))
    ?? null;
}

/** The sentence for a name that matches no GPU, naming the ones that do. */
export const gpuNoMatch = (query: string, families: readonly string[]) =>
  `No GPU matches "${query.trim()}". GPUs: ${families.join(", ")}.`;
export const gpuBasisLabel = (basis: GpuBasis, compact = false): string => compact
  ? ({ list: "List", spot: "Spot", ask: "Ask", reserved: "Rsvd", index: "Locked", reference: "Reference" })[basis]
  : ({ list: "List price", spot: "Provider-declared spot", ask: "Ask", reserved: "Reserved", index: "Index (licensed)", reference: "Reference" })[basis];
export const gpuPrice = (value: number | null | undefined) => value == null ? MISSING_VALUE : value.toFixed(2);
export function gpuChange(value: number | null | undefined): string {
  if (value == null) return MISSING_VALUE;
  const rounded = Math.round(Math.abs(value) * 10) / 10;
  return `${rounded === 0 ? "" : value > 0 ? "+" : "-"}${rounded.toFixed(1)}%`;
}
/** A move's colour; an unchanged rate reads quiet rather than as a figure. */
export const gpuChangeColor = (value: number, colors: { marketUp: string; marketDown: string; textMuted: string }) =>
  Math.round(Math.abs(value) * 10) === 0 ? colors.textMuted : value > 0 ? colors.marketUp : colors.marketDown;
export const gpuLabel = (row: Pick<GpuObservation, "gpuModel" | "memoryGb" | "formFactor">) =>
  [row.gpuModel, row.memoryGb ? `${row.memoryGb}GB` : null, row.formFactor].filter(Boolean).join(" ");

const PROVIDER_NAMES: Record<string, string> = {
  aws: "AWS", azure: "Azure", gcp: "GCP", oci: "OCI", lambdalabs: "Lambda", lambda: "Lambda",
  coreweave: "CoreWeave", digitalocean: "DigitalOcean", nebius: "Nebius", voltagepark: "Voltage Park",
  massedcompute: "Massed Compute", paperspace: "Paperspace", hyperstack: "Hyperstack", denvr: "Denvr",
  scaleway: "Scaleway", horizon: "Horizon", verda: "Verda", latitude: "Latitude", imwt: "IMWT",
};

/**
 * The provider-class rows are chain-linked list indexes, not raw medians. Servers that predate the
 * rename still send "list median"; both strings read as the index.
 */
const LIST_INDEX_PROVIDER = /^(Hyperscaler|Neocloud) list (?:index|median)$/;

/** Cloud operators are the product being compared. The data collection intermediary stays invisible. */
export function gpuSource(row: Pick<GpuObservation, "source" | "provider" | "skuKey">): string {
  const listIndex = LIST_INDEX_PROVIDER.exec(row.provider);
  if (listIndex) return `${listIndex[1]} list index`;
  if (row.source === "vast" || row.source === "vast-ai") return "Marketplace ask median";
  if (row.source === "akash") return "Decentralized ask median";
  if (row.source === "runpod") return /community/i.test(`${row.provider} ${row.skuKey}`) ? "Community cloud asks" : "Secure cloud asks";
  return PROVIDER_NAMES[row.provider.toLowerCase()] ?? row.provider;
}

/** A source inside its basis section: the section already says list or ask, so an index or median drops the word. */
export const gpuShortSource = (row: Pick<GpuObservation, "source" | "provider" | "skuKey">) =>
  gpuSource(row).replace(/ list index$/, " index").replace(/ ask median$/, " median");

/** Provenances representing published daily observations (dated by calendar day, not collection minute). */
const DAILY_PROVENANCES = new Set<GpuObservation["provenance"]>(["reference", "archive", "official-history"]);

/** Date-only values and daily-provenance observations name a calendar day; live collector observations keep their clock time even at 00:00Z. */
export function isGpuDailyStamp(value: string, provenance?: GpuObservation["provenance"]): boolean {
  return !value.includes("T") || (provenance !== undefined && DAILY_PROVENANCES.has(provenance));
}

/**
 * `9 Oct 16:00` on the reader's clock (`compact`, under a header that names the zone), else `9 Oct 2026 16:00 SGT`.
 * Date-only values and daily-provenance observations print as their calendar day (`1 Jun 2025`), whatever the reader's zone.
 */
export function gpuTime(value: string | null | undefined, compact = false, provenance?: GpuObservation["provenance"]): string {
  const at = value ? parseInstant(value) : Number.NaN;
  if (!Number.isFinite(at)) return MISSING_VALUE;
  if (isGpuDailyStamp(value!, provenance)) return formatShortDate(at, { utc: true });
  const day = formatShortDate(at, { year: false });
  const time = formatReaderClock(at);
  return compact ? `${day} ${time}` : `${day} ${readerDate(at).slice(0, 4)} ${time} ${readerZoneLabel(at)}`;
}

/** Whether an ISO instant falls on the reader's day `asOf` names: its time alone then says when. Daily stamps never collapse to a clock time. */
export function gpuSameDay(value: string, asOf: string | null | undefined, provenance?: GpuObservation["provenance"]): boolean {
  const at = parseInstant(value), day = asOf ? parseInstant(asOf) : Number.NaN;
  return Number.isFinite(at) && Number.isFinite(day) && !isGpuDailyStamp(value, provenance) && readerDate(at) === readerDate(day);
}

export function gpuRows<T extends GpuBoardRow>(rows: readonly T[], model = "", basis = "all"): T[] {
  const rank = (row: GpuBoardRow) => row.providerClass === "aggregate" ? 0 : row.basis === "list" ? 1 : row.basis === "spot" ? 2 : row.basis === "reserved" ? 3 : 4;
  return rows.filter((row) => (!model || row.gpuModel === model) && (basis === "all" || row.basis === basis)).sort((a, b) =>
    gpuModelOrder(a.gpuModel, b.gpuModel) || rank(a) - rank(b)
      || gpuSource(a).localeCompare(gpuSource(b)) || (b.memoryGb ?? 0) - (a.memoryGb ?? 0) || (a.formFactor ?? "").localeCompare(b.formFactor ?? ""));
}

/** A row the free board leaves out, read from the free preview of its GPU: the latest price, with its moves left to Pro. */
export type GpuPreviewRow = GpuBoardRow & { changesLocked: true };
export const gpuChangesLocked = (row: GpuBoardRow): row is GpuPreviewRow => (row as Partial<GpuPreviewRow>).changesLocked === true;

/**
 * The free board carries three rows of one GPU. For another GPU, the latest
 * rows its free history preview serves stand in, one per series; reference
 * indexes stay out, as they do on the board.
 */
export function gpuPreviewRows(points: readonly GpuObservation[]): GpuPreviewRow[] {
  const latest = new Map<string, GpuObservation>();
  for (const point of points) {
    if (point.basis === "reference" || point.provenance === "reference" || point.basis === "index") continue;
    const id = `${point.source}:${point.skuKey}`;
    if (!latest.has(id) || point.observedAt > latest.get(id)!.observedAt) latest.set(id, point);
  }
  return [...latest].map(([id, point]) => ({ ...point, id, label: gpuLabel(point), sourceLabel: gpuSource(point),
    change1d: null, change7d: null, change30d: null, stale: false, lastError: null, changesLocked: true }));
}

/** The bases in board order. The licensed index never reaches the board. */
const GPU_BASES = ["list", "spot", "reserved", "ask"] as const satisfies readonly GpuBasis[];
/** Commitments from the shortest; a rate without one first. */
const gpuTermRank = (row: Pick<GpuBoardRow, "term">) => row.term ? GPU_TERMS.indexOf(row.term) : -1;
const basisRank = (basis: GpuBasis) => { const index = (GPU_BASES as readonly GpuBasis[]).indexOf(basis); return index < 0 ? GPU_BASES.length : index; };

/** One colour per basis from the shared series palette, the same in the ladder, the chart and the table. */
export function gpuBasisColor(basis: GpuBasis): string {
  return SERIES_COLORS[basis === "list" ? 0 : basis === "spot" ? 1 : basis === "ask" ? 2 : 3];
}

/** Hardware variant chips: form factor, then memory. */
export const gpuVariant = (row: Pick<GpuObservation, "formFactor" | "memoryGb">): string[] =>
  [row.formFactor, row.memoryGb ? `${row.memoryGb}GB` : null].filter((part): part is string => !!part);

/** Indexes and medians lead their section: the provider-class list indexes and the marketplace offer medians. */
export const gpuHeadline = (row: Pick<GpuObservation, "providerClass" | "source">) =>
  !row.source.startsWith("ref-") && (row.providerClass === "aggregate" || row.source === "vast" || row.source === "vast-ai" || row.source === "akash");

/** Reference list entries come only from published history, never from our price basket. */
export function gpuReferenceRows(points: readonly GpuObservation[]): GpuBoardRow[] {
  const latest = new Map<string, GpuObservation>();
  for (const point of points) {
    if (point.provenance !== "reference" || point.basis !== "reference") continue;
    const id = `${point.source}:${point.skuKey}`;
    if (!latest.has(id) || point.observedAt > latest.get(id)!.observedAt) latest.set(id, point);
  }
  return [...latest].map(([id, point]) => ({ ...point, id, label: point.provider, sourceLabel: "Reference index (third party), anonymised",
    change1d: null, change7d: null, change30d: null, stale: false, lastError: null }));
}

export interface GpuBoardSection { id: string; label: string; basis: GpuBasis; gpuModel: string; rows: GpuBoardRow[] }

/**
 * The board grouped by model, then basis, medians first. One model reads its
 * sections by basis alone; every model names the model in each heading.
 */
export function gpuBoardSections(rows: readonly GpuBoardRow[], model = ""): GpuBoardSection[] {
  const ordered = rows.filter((row) => (!model || row.gpuModel === model) && row.basis !== "index").sort((a, b) =>
    gpuModelOrder(a.gpuModel, b.gpuModel) || basisRank(a.basis) - basisRank(b.basis)
    || Number(gpuHeadline(b)) - Number(gpuHeadline(a))
    // The index most providers stand behind leads; one of a single provider is that provider's price again.
    || (gpuHeadline(a) && gpuHeadline(b) ? (b.stats?.n ?? 0) - (a.stats?.n ?? 0) : 0) || gpuSource(a).localeCompare(gpuSource(b))
    || (b.memoryGb ?? 0) - (a.memoryGb ?? 0) || (a.formFactor ?? "").localeCompare(b.formFactor ?? "") || gpuTermRank(a) - gpuTermRank(b));
  const sections: GpuBoardSection[] = [];
  for (const row of ordered) {
    const id = `${row.gpuModel}:${row.basis}`;
    const last = sections.at(-1);
    if (last?.id === id) last.rows.push(row);
    else sections.push({ id, basis: row.basis, gpuModel: row.gpuModel, rows: [row],
      label: model ? gpuBasisLabel(row.basis) : `${row.gpuModel} ${gpuBasisLabel(row.basis)}` });
  }
  return sections;
}

/** Gloom's daily settle as a board row: it leads the board, above every quote. */
export interface GpuSettleRow { kind: "settle"; id: string; settle: GpuSettle }
export type GpuBoardItem = GpuBoardRow | GpuSettleRow;
export const isGpuSettleRow = (row: GpuBoardItem): row is GpuSettleRow => (row as Partial<GpuSettleRow>).kind === "settle";
export const GPU_SETTLE_SECTION = "Gloom daily settle";

/**
 * The settle rows of the board: every form factor of the picked GPU, settled
 * or not, so a day with too few prices says so; across all GPUs only the ones
 * settled. GPUs in board order, SXM first.
 */
export function gpuSettleRows(settles: readonly GpuSettle[] | undefined, model = ""): GpuSettleRow[] {
  return (settles ?? []).filter((settle) => model ? settle.gpuModel === model : settle.status === "settled")
    .sort((a, b) => gpuModelOrder(a.gpuModel, b.gpuModel) || Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM")
      || a.formFactor.localeCompare(b.formFactor))
    .map((settle) => ({ kind: "settle", id: `settle:${settle.gpuModel}:${settle.formFactor}`, settle }));
}

export type GpuChangeKey = "change1d" | "change7d" | "change30d";
/** Change windows with at least one figure; missing windows remain unavailable. */
export const gpuChangeWindows = (rows: readonly Pick<GpuBoardRow, GpuChangeKey>[]): GpuChangeKey[] =>
  (["change1d", "change7d", "change30d"] as const).filter((key) => rows.some((row) => row[key] != null));

/**
 * The series a board fetches history for: only the medians of the one model
 * shown, and only once some change figure exists. All GPUs, or no comparable
 * observation, fetches nothing; no board row ever fetches its own.
 */
export function gpuSparklineSeries(rows: readonly GpuBoardRow[], model: string): string[] {
  if (!model) return [];
  const modelRows = rows.filter((row) => row.gpuModel === model);
  return gpuChangeWindows(modelRows).length ? modelRows.filter(gpuHeadline).map((row) => row.id) : [];
}

export interface GpuLadderRow { basis: GpuBasis; n: number; min: number; p25: number; median: number; p75: number; max: number }

function quantile(sorted: readonly number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at), high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}
export const gpuMedian = (values: readonly number[]): number | null =>
  values.length ? quantile([...values].sort((a, b) => a - b), 0.5) : null;

/**
 * One model's prices per basis: range, quartiles and median over the quotes
 * the board lists. Provider-class medians are left out: their constituents
 * are already rows, and counting both would weigh those providers twice.
 */
export function gpuPriceLadder(rows: readonly GpuBoardRow[], model: string): GpuLadderRow[] {
  return GPU_BASES.flatMap((basis) => {
    const prices = rows.filter((row) => row.gpuModel === model && row.basis === basis && row.providerClass !== "aggregate")
      .map((row) => row.pricePerGpuHr).sort((a, b) => a - b);
    return prices.length ? [{ basis, n: prices.length, min: prices[0]!, max: prices.at(-1)!,
      p25: quantile(prices, 0.25), median: quantile(prices, 0.5), p75: quantile(prices, 0.75) }] : [];
  });
}

/** Round dollar ticks for a price axis: one, two or five times a power of ten, four to six of them. */
function gpuAxisTicks(low: number, high: number): number[] {
  if (!(high > low)) return [low];
  const raw = (high - low) / 5;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= raw) ?? raw;
  const ticks: number[] = [];
  for (let tick = Math.floor(low / step) * step; tick <= high + step * 0.999; tick += step) ticks.push(Math.round(tick * 1000) / 1000);
  return ticks;
}

export interface GpuAxisLabel { value: number; text: string; ratio: number; start: number }

/**
 * Labels for a price axis `cells` wide over `low`..`high`: each centred on its
 * tick's own value, on the linear scale the bands and markers use (`ratio`, and
 * `start`, the first cell on the terminal), with the decimals the tick step
 * needs so neighbours never read alike ($2.0 $2.1 $2.2, $2.05 $2.10). A label
 * that would touch its neighbour or run past the room beside the axis is left
 * out, never moved off its value.
 */
export function gpuAxisLabels(low: number, high: number, cells: number, room: { left: number; right: number } = { left: 0, right: 0 }): GpuAxisLabel[] {
  const ticks = gpuAxisTicks(low, high).filter((tick) => tick >= low && tick <= high);
  const digits = [0, 1, 2, 3].find((places) => ticks.every((tick) => Math.abs(Number(tick.toFixed(places)) - tick) < 1e-9)) ?? 3;
  const labels: GpuAxisLabel[] = [];
  for (const value of ticks) {
    const text = `$${value.toFixed(digits)}`;
    const ratio = high > low ? (value - low) / (high - low) : 0.5;
    // The cell a track draws this value in, so the label's middle sits on the marker's cell.
    const start = Math.round(ratio * (cells - 1)) - Math.floor(text.length / 2);
    const previous = labels.at(-1);
    if (start < -room.left || start + text.length > cells + room.right || (previous && start <= previous.start + previous.text.length)) continue;
    labels.push({ value, text, ratio, start });
  }
  return labels;
}

/** Published notices use their effective date; observed changes use the dated evidence. */
export const gpuEventDate = (event: Pick<GpuEvent, "origin" | "effectiveAt" | "observedAt">) =>
  event.origin === "published" ? event.effectiveAt ?? event.observedAt : event.observedAt;

/**
 * The day a change is listed under: a published notice's effective date as written, an observed change's
 * day on the reader's clock, as its row's time reads (`Observed 04:00 SGT`).
 */
function gpuEventDay(event: Pick<GpuEvent, "origin" | "effectiveAt" | "observedAt">): string {
  const at = gpuEventDate(event);
  const instant = event.origin === "published" ? Number.NaN : parseInstant(at);
  return Number.isFinite(instant) ? readerDate(instant) : at.slice(0, 10);
}

/** Price changes as a timeline: one section per day (gpuEventDay), newest first, keeping the server's order within a day. */
export function gpuEventSections(events: readonly GpuEvent[]): { label: string; items: GpuEvent[] }[] {
  const days = new Map<string, GpuEvent[]>();
  for (const event of [...events].sort((a, b) => gpuEventDate(b).localeCompare(gpuEventDate(a)))) {
    const day = gpuEventDay(event);
    days.set(day, [...(days.get(day) ?? []), event]);
  }
  return [...days].sort(([a], [b]) => b.localeCompare(a))
    .map(([day, items]) => ({ label: formatWeekdayDay(`${day}T00:00:00Z`, { timeZone: "UTC", year: true }), items }));
}

export interface GpuAvailability { label: string; tone: "positive" | "warning" | "muted" }
/** A provider's capacity note as a short word and a tone, for a status dot. */
export function gpuAvailability(text: string | null | undefined): GpuAvailability | null {
  const value = text?.trim();
  if (!value) return null;
  const pooled = value.match(/^pooled:\s*(\w+)/i)?.[1]?.toLowerCase();
  if (pooled) return { label: pooled, tone: pooled === "low" ? "warning" : pooled === "none" ? "muted" : "positive" };
  if (/^unavailable$/i.test(value) || /^0\s/.test(value)) return { label: value.toLowerCase(), tone: "muted" };
  const offers = value.match(/^(\d+)\s+rentable offers?$/i);
  if (offers) return { label: `${offers[1]} offers`, tone: "positive" };
  return { label: value.toLowerCase().startsWith("available") ? "available" : value, tone: "positive" };
}

const gpuSeriesLabel = (row: GpuObservation) => `${gpuLabel(row)} / ${gpuSource(row)} / ${gpuBasisLabel(row.basis)}${row.term ? ` ${row.term}` : ""}`;
export const gpuMatches = (row: GpuBoardRow, query: string) => query.split(/\s+/).every((part) => gpuSeriesLabel(row).toLowerCase().includes(part));

/** Observations are dated by their evidence, never by a backdated effective-date label. */
function gpuHistorySeries(row: GpuBoardRow, points: readonly GpuObservation[], color: string, archiveColor: string): ResolvedSeries[] {
  const own = points.filter((point) => `${point.source}:${point.skuKey}` === row.id).sort((a, b) => a.observedAt.localeCompare(b.observedAt));
  if (own.length < 3) return [];
  const plotted = (observations: readonly GpuObservation[]) => observations.map((point) => ({
    date: new Date(point.observedAt), observedAt: new Date(point.observedAt), value: point.pricePerGpuHr,
  }));
  const unit = { unit: "$/GPU-hr", unitGroup: "gpu-rental-usd" };
  return [{ ...staticSeries(plotted(own), { id: "rental-price", label: `${gpuSource(row)} ${gpuBasisLabel(row.basis).toLowerCase()}`,
    color, style: "step", calendarSpaced: true }), ...unit, interpolation: "step-after" },
    ...([false, true] as const).flatMap((archived) => {
      const observations = own.filter((point) => (point.provenance === "archive") === archived);
      return observations.length ? [{ ...staticSeries(plotted(observations), { id: archived ? "archived-observations" : "observations",
        label: archived ? "Archived" : "Observations", color: archived ? archiveColor : color, style: "points", calendarSpaced: true }), ...unit }] : [];
    })];
}

/** The selected series has real-observation markers; peer medians retain their own step lines. */
export function gpuHistoryChart(rows: readonly GpuBoardRow[], points: readonly GpuObservation[],
  colors: { selected: string; marker: string }): ResolvedSeries[] {
  const lines: ResolvedSeries[] = [];
  const markers: ResolvedSeries[] = [];
  const others = [0, 1, 3, 4, 5] as const;
  rows.forEach((row, index) => {
    const reference = row.provenance === "reference";
    const color = reference ? row.source === "ref-a" ? "#879da5" : row.skuKey.endsWith("-hs") ? "#9daa8d" : "#a39ab0" : index === 0 ? colors.selected : SERIES_COLORS[others[(index - 1) % others.length]!];
    const [line, ...observations] = gpuHistorySeries(row, points, color, colors.marker);
    if (!line) return;
    const ambiguous = rows.some((other) => other.id !== row.id && gpuShortSource(other) === gpuShortSource(row));
    const name = [gpuShortSource(row), ...(ambiguous ? gpuVariant(row) : []), row.term?.toUpperCase()].filter(Boolean).join(" ");
    lines.push({ ...line, id: `rental-price:${row.id}`, label: reference ? name.replace("Reference index ", "Reference ") : name });
    if (index === 0) markers.push(...observations.map((entry) => reference
      ? { ...entry, label: "Published readings", color } : entry));
  });
  return [...lines, ...markers];
}

/** Override the daily-chart minimum: no blank fortnight before the first evidence point. */
export function gpuHistoryViewport(series: readonly ResolvedSeries[]): { start: Date; end: Date } | undefined {
  let first = Infinity, last = -Infinity;
  for (const entry of series) for (const point of entry.points) {
    const time = point.date.getTime();
    if (point.value == null || !Number.isFinite(time)) continue;
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  if (!Number.isFinite(first)) return undefined;
  // Five percent on the right lets the latest marker breathe; never more than a day.
  const padding = Math.min(86_400_000, Math.max(60_000, (last - first) * 0.05));
  return { start: new Date(first), end: new Date(last + padding) };
}

export const gpuProvenanceLabel = (point: Pick<GpuObservation, "provenance">, full = false) =>
  point.provenance === "reference" ? full ? "Reference index (third party), anonymised" : "Reference"
    : point.provenance === "archive" ? full ? "archived page, reconstructed" : "Archived"
    : point.provenance === "official-history" ? full ? "official published history" : "Published" : full ? "observed price" : "Observed";

export interface GpuPricePeriod { from: string; to: string; price: number; change: number | null; provenance: GpuObservation["provenance"] }

/** Fold equal-price observations only within the same provenance. End at the last real observation. */
export function gpuPricePeriods(points: readonly Pick<GpuObservation, "observedAt" | "pricePerGpuHr" | "provenance">[]): GpuPricePeriod[] {
  const periods: GpuPricePeriod[] = [];
  for (const point of [...points].sort((a, b) => a.observedAt.localeCompare(b.observedAt))) {
    const last = periods.at(-1);
    const provenance = point.provenance ?? "live";
    if (last && Math.abs(last.price - point.pricePerGpuHr) < 1e-9 && last.provenance === provenance) {
      last.to = point.observedAt;
      continue;
    }
    if (last) last.to = point.observedAt;
    periods.push({ from: point.observedAt, to: point.observedAt, price: point.pricePerGpuHr, provenance,
      change: last ? (point.pricePerGpuHr / last.price - 1) * 100 : null });
  }
  return periods.reverse();
}

export const GPU_EQUITIES = [
  { symbol: "NVDA", exchange: "NASDAQ", role: "Chips" }, { symbol: "AMD", exchange: "NASDAQ", role: "Chips" },
  { symbol: "AVGO", exchange: "NASDAQ", role: "Chips" },
  { symbol: "AMZN", exchange: "NASDAQ", role: "Hyperscaler", provider: "AWS" }, { symbol: "MSFT", exchange: "NASDAQ", role: "Hyperscaler", provider: "Azure" },
  { symbol: "GOOGL", exchange: "NASDAQ", role: "Hyperscaler", provider: "GCP" }, { symbol: "ORCL", exchange: "NYSE", role: "Hyperscaler", provider: "OCI" },
  { symbol: "CRWV", exchange: "NASDAQ", role: "Neocloud", provider: "CoreWeave" }, { symbol: "NBIS", exchange: "NASDAQ", role: "Neocloud", provider: "Nebius" },
  { symbol: "DOCN", exchange: "NYSE", role: "Neocloud", provider: "DigitalOcean" }, { symbol: "IREN", exchange: "NASDAQ", role: "Host" },
  { symbol: "APLD", exchange: "NASDAQ", role: "Host" }, { symbol: "CIFR", exchange: "NASDAQ", role: "Host" },
  { symbol: "WULF", exchange: "NASDAQ", role: "Host" }, { symbol: "SMCI", exchange: "NASDAQ", role: "Server builder" },
  { symbol: "DELL", exchange: "NYSE", role: "Server builder" },
] as const;

/** How the Equities tab groups the shares: who makes the chips, who rents them out, who hosts and builds the machines. */
export const GPU_EQUITY_GROUPS = [
  { label: "Chip makers", roles: ["Chips"] }, { label: "Hyperscalers", roles: ["Hyperscaler"] },
  { label: "Neoclouds", roles: ["Neocloud"] }, { label: "Hosts and builders", roles: ["Host", "Server builder"] },
] as const;

const equityModel = (symbol: string, selectedModel: string) => symbol === "AMD" && !selectedModel.startsWith("MI") ? "MI300X"
  : symbol === "NVDA" && selectedModel.startsWith("MI") ? "H100" : selectedModel;

/** The GPUs the Equities tab reads for one selected GPU: AMD reads its own chip, NVIDIA reads H100 beside an AMD chip. */
export const gpuEquityModels = (selectedModel: string) => [...new Set(GPU_EQUITIES.map(({ symbol }) => equityModel(symbol, selectedModel)))];

/** The GPU price a share is read beside: its own list price, or Gloom's index for a share that sells to every provider. */
export interface GpuEquityGauge {
  source: string;
  gpuModel: string;
  formFactor: string | null;
  memoryGb: number | null;
  price: number;
  change30d: number | null;
  /** The free board shows the price and leaves the move to Pro. */
  locked: boolean;
}

/** What the index prices a day at. The day's plain average stands in on an answer from before the fixed base. */
export const gpuIndexPrice = (row: Pick<GpuIndexLatest, "pricePerGpuHr" | "indexPricePerGpuHr">): number | null => row.indexPricePerGpuHr ?? row.pricePerGpuHr;

/** The on-demand index of a GPU's main variant, SXM first. */
function gpuIndexGauge(index: readonly GpuIndexLatest[], model: string): GpuEquityGauge | null {
  const row = index.filter((entry) => entry.gpuModel === model && entry.market === "on-demand" && gpuIndexPrice(entry) !== null)
    .sort((a, b) => Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM") || b.providers - a.providers)[0];
  return row ? { source: "Gloom index", gpuModel: model, formFactor: row.formFactor, memoryGb: row.memoryGb, price: gpuIndexPrice(row)!, change30d: row.change30d, locked: false } : null;
}

const gpuListGauge = (row: GpuBoardRow | null | undefined): GpuEquityGauge | null => row ? { source: gpuShortSource(row), gpuModel: row.gpuModel,
  formFactor: row.formFactor, memoryGb: row.memoryGb, price: row.pricePerGpuHr, change30d: row.change30d ?? null, locked: gpuChangesLocked(row) } : null;

/**
 * Each share beside the GPU price that ties it to rents. A share with none
 * says why: `pro` when the free board leaves its series out, `unlisted` when
 * the board has no such series at all.
 */
export function gpuEquityRows(rows: readonly GpuBoardRow[], selectedModel: string, locked = false, index: readonly GpuIndexLatest[] = []) {
  return GPU_EQUITIES.map((equity) => {
    const model = equityModel(equity.symbol, selectedModel);
    const candidates = gpuRows(rows, model, "list");
    const gauge = "provider" in equity ? gpuListGauge(candidates.filter((row) => gpuSource(row) === equity.provider).sort((a, b) => Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM"))[0])
      : gpuIndexGauge(index, model) ?? gpuListGauge(gpuListIndex(candidates, model));
    const gap: "pro" | "unlisted" | null = gauge ? null : locked ? "pro" : "unlisted";
    return { ...equity, gpuModel: model, gauge, gap };
  });
}
export type GpuEquityRow = ReturnType<typeof gpuEquityRows>[number];

/**
 * A GPU's list index: of its main variant (SXM first, then the most
 * providers, then the most memory), the neocloud index, else the hyperscaler
 * one. The series History opens on, and the catalog's GPU list indexes.
 */
export function gpuListIndex<T extends GpuBoardRow>(rows: readonly T[], model: string): T | null {
  const indexes = gpuRows(rows, model, "list").filter((row) => row.providerClass === "aggregate").sort((a, b) =>
    Number(b.formFactor === "SXM") - Number(a.formFactor === "SXM") || (b.stats?.n ?? 0) - (a.stats?.n ?? 0) || (b.memoryGb ?? 0) - (a.memoryGb ?? 0));
  return indexes.find((row) => row.provider.startsWith("Neocloud")) ?? indexes[0] ?? null;
}

/** The series a share would read, named when it has none: "AWS H100 list", "H100 index". */
const gpuEquitySeries = (row: Pick<GpuEquityRow, "gpuModel"> & { provider?: string }) =>
  row.provider ? `${row.provider} ${row.gpuModel} list` : `${row.gpuModel} index`;

/**
 * The series column of a share with no series: the one Pro unlocks (its price
 * and move cells read Pro), or the one the board does not list.
 */
export const gpuEquityGap = (row: GpuEquityRow) => row.gap === "pro" ? gpuEquitySeries(row)
  : row.gap === "unlisted" ? `No ${gpuEquitySeries(row)}` : null;

export function equityFiveDayReturn(history: readonly PricePoint[]): { value: number | null; asOf: string | null } {
  const dates = new Map<string, { time: number; close: number }>();
  for (const point of history) {
    const time = new Date(point.date).getTime();
    if (Number.isFinite(time) && Number.isFinite(point.close) && point.close > 0) {
      const day = new Date(time).toISOString().slice(0, 10);
      if (time >= (dates.get(day)?.time ?? -Infinity)) dates.set(day, { time, close: point.close });
    }
  }
  const ordered = [...dates].sort(([a], [b]) => a.localeCompare(b));
  const latest = ordered.at(-1);
  const previous = ordered.at(-6);
  // Six sessions spanning more than two weeks indicate a gap, not a five-day return.
  return { value: latest && previous && Date.parse(latest[0]) - Date.parse(previous[0]) <= 14 * 86_400_000
    ? (latest[1].close / previous[1].close - 1) * 100 : null, asOf: latest?.[0] ?? null };
}
