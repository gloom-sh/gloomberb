import { MISSING_VALUE, formatNumber } from "../../../../utils/format";
import { rankTickerMatches } from "../../../../utils/ticker-match-order";
import type { AttentionPayload, AttentionPoint, AttentionRow, AttentionWindow } from "../../../../api-client/attention";
import type { DataTableColumn } from "../../../../components";
import { countOf, freePreviewNote, previewCantFilter } from "../../shared/free-preview";
import { formatReaderClock, formatReaderTime, parseInstant, readerDate } from "../../../../utils/utc-time";
export const ATTENTION_TABS = [{ value: "ranking", label: "Ranking" }, { value: "abnormal", label: "Abnormal" },
  { value: "sectors", label: "Sectors" }, { value: "countries", label: "Countries" }, { value: "history", label: "History" }, { value: "evidence", label: "Evidence" }] as const;
export type AttentionTab = typeof ATTENTION_TABS[number]["value"];
export const attentionTab = (value: unknown): AttentionTab => ATTENTION_TABS.find((tab) => tab.value === value)?.value ?? "ranking";
export const attentionWindow = (value: unknown): AttentionWindow => value === "today" || value === "week" ? value : "now";
export const WINDOWS = [{ value: "now", label: "Now" }, { value: "today", label: "Today" }, { value: "week", label: "Week" }];
export const number = (value: number | null | undefined, digits = 0) => value == null ? MISSING_VALUE : formatNumber(value, digits);
export const signed = (value: number | null | undefined, suffix = "", digits = 2) => {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const body = formatNumber(Math.abs(value), digits);
  if (!/[1-9]/.test(body)) return `${body}${suffix}`;
  return `${value > 0 ? "+" : "-"}${body}${suffix}`;
};
/** An instant on the reader's clock, its zone named: `2026-10-09 16:00 SGT`. */
export const date = (value: string | null | undefined) => value ? formatReaderTime(parseInstant(value)) || value : MISSING_VALUE;
/** An instant on the reader's clock in a column whose header names the zone: `2026-10-09 16:00`. */
export const hour = (value: string) => {
  const at = parseInstant(value);
  return Number.isFinite(at) ? `${readerDate(at)} ${formatReaderClock(at)}` : value;
};
export const COLUMNS: DataTableColumn[] = [
  { id: "rank", label: "Rank", width: 5, align: "right" }, { id: "symbol", label: "Ticker", width: 15, align: "left" },
  { id: "name", label: "Name", width: 23, flexGrow: 1, align: "left" }, { id: "researchUnits", label: "Research hrs", width: 12, align: "right" },
  { id: "sharePct", label: "Share %", width: 16, align: "right" }, { id: "zScore", label: "1H Z-score", width: 10, align: "right" },
  { id: "priceChangePct", label: "Price %", width: 9, align: "right" }, { id: "relativeVolume", label: "Rel vol", width: 8, align: "right" },
  { id: "sector", label: "Sector", width: 20, align: "left" }, { id: "country", label: "Country", width: 9, align: "left" },
];
export const GROUP_COLUMNS: DataTableColumn[] = [{ id: "name", label: "Group", width: 25, flexGrow: 1, align: "left" },
  { id: "researchUnits", label: "Research hrs", width: 13, align: "right" }, { id: "sharePct", label: "Share %", width: 30, align: "right" },
  { id: "tickers", label: "Tickers", width: 9, align: "right" }];
export const HISTORY_COLUMNS: DataTableColumn[] = [{ id: "bucketStart", label: "Hour (UTC)", clockLabel: "Hour", width: 22, flexGrow: 1, align: "left" },
  { id: "researchUnits", label: "Research hrs", width: 14, align: "right" }, { id: "change", label: "Change", width: 11, align: "right" }];
export function attentionRows(rows: readonly AttentionRow[], tab: AttentionTab, query: string, column: string, direction: "asc" | "desc") {
  const needle = query.trim().toLowerCase();
  const sorted = rows.filter((row) => (tab !== "abnormal" || row.zScore !== null)
    && (!needle || [row.symbol, row.name, row.country, row.sector].join(" ").toLowerCase().includes(needle))).sort((a, b) => {
    const left = a[column as keyof AttentionRow], right = b[column as keyof AttentionRow];
    if (left == null || right == null) return left == null ? right == null ? a.symbol.localeCompare(b.symbol) : 1 : -1;
    const result = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return (direction === "asc" ? result : -result) || a.symbol.localeCompare(b.symbol);
  });
  return rankTickerMatches(sorted, query, (row) => [row.symbol, row.name]);
}
export function rowCell(row: AttentionRow, column: string) {
  const value = row[column as keyof AttentionRow];
  if (column === "zScore") return signed(row.zScore);
  if (column === "priceChangePct") return signed(row.priceChangePct, "%");
  if (column === "relativeVolume") return row.relativeVolume === null ? MISSING_VALUE : `${number(row.relativeVolume, 2)}x`;
  if (column === "sharePct") return number(row.sharePct, 1);
  return typeof value === "number" ? number(value) : typeof value === "string" ? value : MISSING_VALUE;
}
/**
 * What a board that has published nothing says, for a ticker when one was asked: nothing is published for any
 * ticker, so no plan changes the answer.
 */
export const emptyAttention = (data: AttentionPayload | null | undefined, ticker?: string) => data?.status === "disabled"
  ? "Research attention feed is not available yet."
  : ticker ? `No research attention data is published yet for ${ticker}.` : "No research attention data published yet.";

/** How many tickers the free preview lists: the top of the board by research hours. */
const PREVIEW_ROWS = 3;

/**
 * What the free preview of the board shows and what Pro adds, for the lock
 * line of `fn ATTN`. The server picks the preview's rows before it looks a
 * ticker up, so a ticker outside them comes back empty and `outside` says the
 * rows are the board's, not the ticker's. Null when there is nothing to
 * preview, which includes a board still collecting.
 */
export function attentionPreviewNote(data: AttentionPayload, asked: string | undefined, outside: boolean): string | null {
  if (data.entitlement !== "preview" || !data.rows.length) return null;
  const total = Math.max(data.counts.rows, data.rows.length);
  const listed = total > data.rows.length ? `${data.rows.length} of ${total.toLocaleString("en-US")} tickers` : countOf(data.rows.length, "ticker");
  const shows = asked && outside ? `the top ${listed}, not ${asked}: ${previewCantFilter(["ticker"])}`
    : asked ? `${data.rows[0]!.symbol}, one of the top ${PREVIEW_ROWS} of ${total.toLocaleString("en-US")} tickers, for the latest hour`
      : `the top ${listed}, for the latest hour`;
  const hidden = total - PREVIEW_ROWS;
  return freePreviewNote({ shows, adds: `${hidden > 0 ? `the other ${hidden.toLocaleString("en-US")} tickers and ` : ""}hourly history for any ticker` });
}

/** An unpublished hour is a gap, never a measured zero or an interpolated count. */
export function historyPoints(history: readonly AttentionPoint[]) {
  const points = [...history].sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));
  const result: Array<{ date: Date; observedAt: Date; value: number | null }> = [];
  for (const point of points) {
    const at = Date.parse(point.bucketStart);
    const previous = result.at(-1)?.date.getTime();
    if (previous !== undefined) for (let gap = previous + 3_600_000; gap < at && gap - previous < 28 * 86_400_000; gap += 3_600_000)
      result.push({ date: new Date(gap), observedAt: new Date(gap), value: null });
    result.push({ date: new Date(at), observedAt: new Date(at), value: point.researchUnits });
  }
  return result;
}
