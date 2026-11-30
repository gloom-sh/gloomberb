import { formatDetailDate, formatShortDate, parseDisplayDate } from "../../../../utils/datetime-format";
import type { PaneFooterSegment } from "./model";

/** `as of 27 Nov 2026, 21:59 UTC` for data from before today; null for today's, which a footer does not date. */
export function observationFooterSegment(at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  return timestampFooterSegment("as-of", "as of", at, now);
}

/**
 * `<label> <date and time>` for data from before today (`snapshot 27 Nov
 * 2026, 21:59 UTC`). Null for today's and for no time: a footer dates its data
 * only when it is not today's (docs/pane-conventions.md, "What a footer says").
 * Today is the UTC day, as it is for a report's footer line
 * (`paneFooterLineVariants`), and the time is given in UTC so the date shown
 * is the day that was compared. A narrow row drops the time, then the label,
 * whole: never `as of 28 Nov 2026, 23:`.
 */
export function timestampFooterSegment(id: string, label: string, at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  if (at == null) return null;
  const parsed = parseDisplayDate(at);
  if (parsed && parsed.toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)) return null;
  const date = formatDetailDate(at, "", "UTC");
  if (!date) return null;
  const day = formatShortDate(at, { utc: true });
  return { id, parts: [{ text: `${label} ${date}`, tone: "muted" }],
    variants: [[{ text: `${label} ${day}`, tone: "muted" }], [{ text: day, tone: "muted" }]] };
}
