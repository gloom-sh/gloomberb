import { formatDetailDate, formatShortDate, parseDisplayDate } from "../../../../utils/datetime-format";
import type { PaneFooterSegment } from "./model";

/** A date alone (`2026-11-27`): a calendar day, which has no time to give. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A day or a stamp as every footer and notice writes it, never the raw ISO
 * string: `27 Nov 2026` for a date alone (`2026-11-27`), and for an instant
 * the day and the UTC time (`27 Nov 2026, 21:59 UTC`), so the date shown is
 * the UTC day a footer compares. Use it for a date whatever its day (`since`,
 * `to`, `last read`); `footerStamp` leaves out today's.
 */
export function footerDate(at: number | string | Date | null | undefined): { full: string; day: string } | null {
  if (at == null || at === "") return null;
  const parsed = parseDisplayDate(at);
  if (!parsed) return null;
  const day = formatShortDate(parsed, { utc: true });
  return { full: typeof at === "string" && DATE_ONLY.test(at) ? day : formatDetailDate(parsed, day, "UTC"), day };
}

/**
 * `footerDate` for data from before today; null for today's and for no time.
 * A footer dates its data only when it is not today's (docs/pane-conventions.md,
 * "What a footer says"), and today is the UTC day, as it is for a report's
 * footer line (`paneFooterLineVariants`).
 */
export function footerStamp(at: number | string | Date | null | undefined, now = Date.now()): { full: string; day: string } | null {
  const parsed = at == null || at === "" ? null : parseDisplayDate(at);
  if (!parsed || parsed.toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)) return null;
  return footerDate(at);
}

/** `as of 27 Nov 2026, 21:59 UTC` for data from before today; null for today's, which a footer does not date. */
export function observationFooterSegment(at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  return timestampFooterSegment("as-of", "as of", at, now);
}

/**
 * `<label> <date and time>` for data from before today (`snapshot 27 Nov
 * 2026, 21:59 UTC`, or `as of 27 Nov 2026` for a date alone). Null for
 * today's and for no time (`footerStamp`). A narrow row drops the time, then
 * the label, whole: never `as of 28 Nov 2026, 23:`.
 */
export function timestampFooterSegment(id: string, label: string, at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  const stamp = footerStamp(at, now);
  if (!stamp) return null;
  const labelled = label ? `${label} ` : "";
  return { id, parts: [{ text: `${labelled}${stamp.full}`, tone: "muted" }],
    variants: [...stamp.full === stamp.day ? [] : [[{ text: `${labelled}${stamp.day}`, tone: "muted" as const }]],
      ...labelled ? [[{ text: stamp.day, tone: "muted" as const }]] : []] };
}
