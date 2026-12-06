import type { PerpBoardRow } from "../../../../api-client/perps";
import type { HeadlessPaneFreshness } from "../../../../types/headless";
import { readAsOne, rowReadAt, type PerpOpenInterest } from "../../../../market-data/perpetual-open-interest";
import { venueName, venuesOf } from "./model";
import { formatReaderClock, formatReaderWeekdayTime, parseInstant, readerDate, readerZoneLabel } from "../../../../utils/utc-time";

type Dated = Pick<PerpBoardRow, "venue" | "observedAt" | "stale"> & PerpOpenInterest;
type Funded = Pick<PerpBoardRow, "venue" | "fundingRate" | "fundingRate8h" | "fundingKind" | "nextFundingAt">;

const KINDS: Array<[PerpBoardRow["fundingKind"], string]> = [["current", "current estimate"], ["last-paid", "last paid"], ["continuous", "accrues continuously"]];

/** `16:00` on the reader's day of `now`, else with its weekday: `Mon 08:00`. */
function payTime(at: number, now: number): string {
  return readerDate(at) === readerDate(now) ? formatReaderClock(at) : formatReaderWeekdayTime(at);
}

/**
 * When current estimates pay: the next funding time when every contract shown pays then, else each time with the
 * venues that report it (`16:00 SGT (Binance, Bybit)`), on the reader's clock. A venue that reports no next time is not given one.
 */
function paysText(rows: readonly Funded[], now: number): string | null {
  const venuesAt = new Map<number, Funded[]>();
  let unknown = false;
  for (const row of rows) {
    const at = row.nextFundingAt ? parseInstant(row.nextFundingAt) : Number.NaN;
    if (!Number.isFinite(at) || at < now) unknown = true;
    else venuesAt.set(at, [...venuesAt.get(at) ?? [], row]);
  }
  const times = [...venuesAt].sort(([a], [b]) => a - b);
  if (!times.length) return null;
  if (times.length === 1 && !unknown) return `${payTime(times[0]![0], now)} ${readerZoneLabel(times[0]![0])}`;
  return times.map(([at, group]) => `${payTime(at, now)} ${readerZoneLabel(at)} (${venuesOf(group).map(venueName).join(", ")})`).join(", ");
}

/**
 * What a view's funding figures are, so a reader does not take a venue's current estimate for a settled rate:
 * `funding = current estimate, pays 16:00 SGT`. With several bases each names its venues. Null when no row shows funding.
 */
function fundingNote(rows: readonly Funded[], now = Date.now()): string | null {
  const funded = rows.filter((row) => row.fundingRate != null || row.fundingRate8h != null);
  const kinds = KINDS.filter(([kind]) => funded.some((row) => row.fundingKind === kind));
  if (!kinds.length) return null;
  return `funding = ${kinds.map(([kind, text]) => {
    const group = funded.filter((row) => row.fundingKind === kind);
    const pays = kind === "current" ? paysText(group, now) : null;
    return `${text}${kinds.length > 1 ? ` (${venuesOf(group).map(venueName).join(", ")})` : ""}${pays ? `, pays ${pays}` : ""}`;
  }).join("; ")}`;
}

/**
 * What a capture reads of a row: when its figures were read, its open interest's own read when that is older (a
 * streamed mark beside polled open interest), and whether the venue has stopped answering for it.
 */
const perpObservation = (row: Dated) => ({ observedAt: rowReadAt(row), stale: row.stale });

/**
 * How current a view of perpetual markets is: each venue's own newest observation, how old the oldest price shown is,
 * and what the funding figures it shows (`funding`) are. `live` only while every row followed streams from its venue's
 * socket and every figure on it came with the stream: a streamed mark beside the open interest the last poll read
 * (Binance's socket carries none) is not live. Otherwise no feed word, since a row off the stream is the venue's own
 * reading from the last pass (about once a minute), neither streamed nor held back. Stale after an hour without a
 * read, or for a row whose venue stopped answering. The report, the capture and the pane footer all read this, rows
 * and all, so they end with the same line.
 */
export function perpFreshness(rows: readonly Dated[], { funding = [], venue = "all", now = Date.now(), live = false }: {
  funding?: readonly Funded[]; venue?: string; now?: number;
  /** Every row followed moves with its venue's socket. */
  live?: boolean;
} = {}): HeadlessPaneFreshness {
  const sources = venuesOf(rows).map((id) => ({ source: venueName(id), asOf: new Date(Math.max(...rows.filter((row) => row.venue === id)
    .map((row) => Date.parse(rowReadAt(row))))).toISOString() }));
  const source = sources.length ? sources.map((entry) => entry.source).join(", ") : venue !== "all" ? venueName(venue) : null;
  const note = fundingNote(funding, now);
  const streamed = live && rows.every(readAsOne);
  return { ...(source ? { source } : {}), sources, ...(streamed ? { status: "live" as const } : {}), ageOnly: true, maxAgeMinutes: 60,
    observations: rows.map(perpObservation), ...(note ? { note } : {}) };
}
