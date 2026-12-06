import { formatDetailDate, formatShortDate, parseDisplayDate } from "../../../../utils/datetime-format";
import { readerClockZone, readerDate } from "../../../../utils/utc-time";
import type { PaneFooterSegment } from "./model";

/** A date alone (`2026-11-27`): a calendar day, which has no time to give. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A day or a stamp as every footer and notice writes it, never the raw ISO string: `27 Nov 2026` for a
 * date alone (`2026-11-27`), and for an instant its day and time on the reader's clock, its zone named
 * (`28 Nov 2026, 05:59 SGT`), so the date shown is the reader's day a footer compares.
 */
export function footerDate(at: number | string | Date | null | undefined): { full: string; day: string } | null {
  if (at == null || at === "") return null;
  const parsed = parseDisplayDate(at);
  if (!parsed) return null;
  if (typeof at === "string" && DATE_ONLY.test(at)) {
    const day = formatShortDate(parsed, { utc: true });
    return { full: day, day };
  }
  const zone = readerClockZone();
  const day = formatShortDate(Date.parse(`${readerDate(parsed.getTime())}T00:00:00Z`), { utc: true });
  return { full: formatDetailDate(parsed, day, zone), day };
}

/** `footerDate` for data from before the reader's today; null for today's and for no time. */
export function footerStamp(at: number | string | Date | null | undefined, now = Date.now()): { full: string; day: string } | null {
  const parsed = at == null || at === "" ? null : parseDisplayDate(at);
  if (!parsed) return null;
  const day = typeof at === "string" && DATE_ONLY.test(at) ? at : readerDate(parsed.getTime());
  return day === readerDate(now) ? null : footerDate(at);
}

/** `as of 27 Nov 2026, 21:59 UTC` (on the reader's clock) for data from before today; null for today's, which a footer does not date. */
export function observationFooterSegment(at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  return timestampFooterSegment("as-of", "as of", at, now);
}

/**
 * `<label> <date and time>` for data from before today (`snapshot 28 Nov 2026, 05:59 SGT`, or `as of
 * 27 Nov 2026` for a date alone).
 */
export function timestampFooterSegment(id: string, label: string, at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  const stamp = footerStamp(at, now);
  if (!stamp) return null;
  const labelled = label ? `${label} ` : "";
  return { id, parts: [{ text: `${labelled}${stamp.full}`, tone: "muted" }],
    variants: [...stamp.full === stamp.day ? [] : [[{ text: `${labelled}${stamp.day}`, tone: "muted" as const }]],
      ...labelled ? [[{ text: stamp.day, tone: "muted" as const }]] : []] };
}
