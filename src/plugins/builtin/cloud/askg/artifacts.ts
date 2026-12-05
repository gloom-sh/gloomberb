import { safeExternalUrl } from "../../../../utils/external-url";
import { plainUntrustedLine, sliceWholeCharacters, withoutControlCharacters } from "../../../../utils/untrusted-text";
import type { ASKGTurnArtifacts } from "./model";
import type {
  ASKGArtifactChart,
  ASKGArtifactCitation,
  ASKGArtifactExcerpt,
  ASKGArtifactExcerptItem,
  ASKGArtifactKpi,
  ASKGArtifactTable,
} from "./protocol";

/**
 * Most of each kind a turn keeps. An answer that places its blocks may name
 * any its reads produced, so these are generous; a view that stacks them
 * under the answer shows its own few (answer-artifacts.tsx).
 */
const MAX_KPIS = 32;
const MAX_CHARTS = 16;
const MAX_TABLES = 16;
const MAX_EXCERPTS = 12;
/** Rows kept of one table: what a script may draw (the platform's ASKG_DRAWN_BLOCK_LIMITS). */
const MAX_TABLE_ROWS = 60;
/** Quotes kept from one group. */
const MAX_EXCERPT_ITEMS = 6;
const MAX_CITATIONS = 64;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function line(value: unknown, limit = 256): string | undefined {
  return typeof value === "string" ? plainUntrustedLine(sliceWholeCharacters(value, limit)) || undefined : undefined;
}

function items<T>(value: unknown, max: number, parse: (value: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, max).flatMap((raw) => {
    const parsed = parse(raw);
    return parsed === null ? [] : [parsed];
  });
}

export function artifactUrlDestination(value: unknown): { url: string; hostname: string } | null {
  if (typeof value !== "string" || value.length > 2048 || /[\t\n]/.test(value) || withoutControlCharacters(value) !== value) return null;
  const url = safeExternalUrl(value);
  if (!url || url.length > 2048) return null;
  const { hostname, username, password } = new URL(url);
  return hostname && !username && !password ? { url, hostname } : null;
}

function kpi(value: unknown): ASKGArtifactKpi | null {
  const raw = record(value);
  const id = line(raw?.id, 96);
  const label = line(raw?.label);
  const amount = line(raw?.value);
  if (!raw || !id || !label || !amount) return null;
  const { tone } = raw;
  return { id, label, value: amount, delta: line(raw.delta), source: line(raw.source),
    tone: tone === "pos" || tone === "neg" || tone === "neutral" ? tone : undefined };
}

function chart(value: unknown): ASKGArtifactChart | null {
  const raw = record(value);
  const id = line(raw?.id, 96);
  const title = line(raw?.title);
  // The platform names the drawing `chartType`, with `multi_line` for several lines in one frame.
  const drawing = raw?.kind ?? raw?.chartType;
  const kind = drawing === "bar" ? "bar" : drawing === "line" || drawing === "multi_line" ? "line" : null;
  if (!raw || !id || !title || !kind) return null;
  const series = items(raw.series, 6, (value) => {
    const item = record(value);
    const label = line(item?.label);
    if (!item || !label) return null;
    const points = items(item.points, 1024, (value) => {
      const point = record(value);
      const x = line(point?.x, 64);
      const y = point?.y;
      return x && (y === null || (typeof y === "number" && Number.isFinite(y))) ? { x, y } : null;
    });
    return points.some((point) => point.y !== null) ? { label, unit: line(item.unit), points } : null;
  });
  return series.length ? { id, title, kind, subtitle: line(raw.subtitle), unit: line(raw.unit), source: line(raw.source), series } : null;
}

function table(value: unknown): ASKGArtifactTable | null {
  const raw = record(value);
  const id = line(raw?.id, 96);
  const title = line(raw?.title);
  if (!raw || !id || !title) return null;
  const keys = new Set<string>();
  const columns = items<ASKGArtifactTable["columns"][number]>(raw.columns, 12, (value) => {
    const column = record(value);
    const key = line(column?.key, 96);
    const label = line(column?.label);
    if (!column || !key || key !== column.key || keys.has(key) || key in Object.prototype) return null;
    if (!label) return null;
    keys.add(key);
    return { key, label, align: column.align === "left" || column.align === "right" ? column.align : undefined };
  });
  const rows = items<ASKGArtifactTable["rows"][number]>(raw.rows, MAX_TABLE_ROWS, (value) => {
    const row = record(value);
    if (!row) return null;
    return Object.fromEntries(columns.map(({ key }) => {
      const cell = Object.hasOwn(row, key) ? row[key] : null;
      return [key, typeof cell === "number" && Number.isFinite(cell) ? cell : line(cell, 512) ?? null];
    }));
  });
  return columns.length && rows.length ? { id, title, source: line(raw.source), columns, rows } : null;
}

function excerptItem(value: unknown): ASKGArtifactExcerptItem | null {
  const raw = record(value);
  const id = line(raw?.id, 96);
  if (!raw || !id || typeof raw.excerpt !== "string") return null;
  const excerpt = withoutControlCharacters(sliceWholeCharacters(raw.excerpt, 4096)).trim();
  return excerpt ? { id, excerpt, ticker: line(raw.ticker, 32), companyName: line(raw.companyName), title: line(raw.title),
    docType: line(raw.docType, 64), date: line(raw.date, 64), url: artifactUrlDestination(raw.url)?.url } : null;
}

function excerpt(value: unknown): ASKGArtifactExcerpt | null {
  const raw = record(value);
  const id = line(raw?.id, 96);
  const title = line(raw?.title);
  if (!raw || !id || !title) return null;
  const excerpts = items(raw.items, MAX_EXCERPT_ITEMS, excerptItem);
  return excerpts.length ? { id, title, source: line(raw.source), items: excerpts } : null;
}

function citation(value: unknown): ASKGArtifactCitation | null {
  const raw = record(value);
  const title = line(raw?.title);
  const source = line(raw?.source);
  const index = raw?.index;
  if (!raw || !title || typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) return null;
  return { index, title, source: source ?? "", date: line(raw.date, 64), metric: line(raw.metric), url: artifactUrlDestination(raw.url)?.url };
}

function merge<T, Id>(previous: T[], incoming: T[], max: number, key: (entry: T) => Id): T[] {
  const combined = new Map(previous.map((entry) => [key(entry), entry]));
  for (const entry of incoming) {
    if (combined.size >= max) break;
    const id = key(entry);
    if (!combined.has(id)) combined.set(id, entry);
  }
  return [...combined.values()];
}

export function ingestArtifacts(previous: ASKGTurnArtifacts | undefined, event: unknown): ASKGTurnArtifacts | undefined {
  const raw = record(event);
  if (!raw) return previous;
  const kpis = items(raw.kpis, MAX_KPIS, kpi);
  const charts = items(raw.charts, MAX_CHARTS, chart);
  const tables = items(raw.tables, MAX_TABLES, table);
  const excerpts = items(raw.excerpts, MAX_EXCERPTS, excerpt);
  const cited = citation(raw.citation);
  if (!cited && !kpis.length && !charts.length && !tables.length && !excerpts.length) return previous;
  const byId = (entry: { id: string }) => entry.id;
  return {
    kpis: merge(previous?.kpis ?? [], kpis, MAX_KPIS, byId),
    charts: merge(previous?.charts ?? [], charts, MAX_CHARTS, byId),
    tables: merge(previous?.tables ?? [], tables, MAX_TABLES, byId),
    excerpts: merge(previous?.excerpts ?? [], excerpts, MAX_EXCERPTS, byId),
    citations: merge(previous?.citations ?? [], cited ? [cited] : [], MAX_CITATIONS, (entry) => entry.index),
  };
}
