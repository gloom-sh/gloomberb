import { formatDetailDate, parseDisplayDate } from "../../../../utils/datetime-format";
import type { PaneFooterSegment } from "./model";

/** `as of 27 Nov 2026, 21:59 UTC` for data from before today; null for today's, which a footer does not date. */
export function observationFooterSegment(at: number | string | null | undefined): PaneFooterSegment | null {
  return timestampFooterSegment("as-of", "as of", at);
}

/**
 * `<label> <date and time>` for data from before today (`snapshot 27 Nov
 * 2026, 21:59 UTC`). Null for today's and for no time: a footer dates its data
 * only when it is not today's (docs/pane-conventions.md, "What a footer says").
 */
export function timestampFooterSegment(id: string, label: string, at: number | string | null | undefined, now = Date.now()): PaneFooterSegment | null {
  if (at == null) return null;
  const parsed = parseDisplayDate(at);
  if (parsed && parsed.toDateString() === new Date(now).toDateString()) return null;
  const date = formatDetailDate(at, "");
  return date ? { id, parts: [{ text: `${label} ${date}`, tone: "muted" }] } : null;
}
