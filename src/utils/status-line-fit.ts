/**
 * What a status line too narrow for its row keeps whole: the date and time it states and a negation, so a cut never
 * drops `30 Nov 2026` from `Mon 30 Nov 2026 close` or turns `not a live feed` into `… feed`. Shared by the pane footer's
 * cut (fitPaneFooterInfo) and a capture's status line (cli-pane-shot-frame).
 */

const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const CLOCK = "\\d{1,2}:\\d{2}(?:[–-]\\d{1,2}:\\d{2})?(?: UTC)?";

/** A date, with its weekday and time where they follow it; a period; a time of day; a negation to the end of its clause. */
const KEPT = new RegExp([
  `(?:${WEEKDAY},? )?\\d{1,2} ${MONTH}(?:,? \\d{4})?(?:,? ${CLOCK})?`,
  `${MONTH} \\d{1,2}(?:, \\d{4})?`,
  `\\d{4}-\\d{2}-\\d{2}(?:[ T]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?Z?(?: UTC)?)?`,
  `${MONTH} \\d{4}`,
  `Q[1-4] \\d{4}`,
  `${CLOCK.replace("(?: UTC)?", " UTC")}`,
  `\\b(?:not|never)\\b[^·()]*[^·()\\s]`,
].join("|"), "g");

/** Where in `text` a cut may not fall: each date, time and negation, as [start, end). */
export function keptSpans(text: string): Array<[number, number]> {
  return [...text.matchAll(KEPT)].map((match) => [match.index!, match.index! + match[0].length]);
}

/** Whether keeping `text` up to `index` (and cutting the rest) would cut a kept span in two. */
export function cutsKeptSpan(text: string, index: number): boolean {
  return keptSpans(text).some(([start, end]) => index > start && index < end);
}

const SEPARATOR = " · ";

/**
 * Words before a date that only name whose date it is: a market or a list of them (`HKEX`, `ASX, BSE and FTSE INDEX`),
 * with `trading day`. Words that say what the date is (`Retrieved`, `Newest filing`, `last print`) are no such label.
 */
const DATE_LABEL = /^(?:(?:[A-Z0-9][A-Z0-9&./-]*(?:,| and)? )+(?:trading day )?|[A-Za-z ]*trading day )$/;

/** A segment without the label before its first date (DATE_LABEL): `Mon 30 Nov 2026 close` for `HKEX trading day Mon 30 Nov 2026 close`. */
function withoutDateLabel(segment: string): string {
  const first = keptSpans(segment).find(([start]) => !/^(?:not|never)\b/.test(segment.slice(start)));
  return first && first[0] > 0 && DATE_LABEL.test(segment.slice(0, first[0])) ? segment.slice(first[0]) : segment;
}

const withoutWeekday = (segment: string) => segment.replace(new RegExp(`\\b${WEEKDAY},? (?=\\d{1,2} ${MONTH})`, "g"), "");
const withoutClock = (segment: string) => segment.replace(new RegExp(`(\\d{4}),? ${CLOCK}`, "g"), "$1");
const withoutAside = (segment: string) => segment.replace(/\s*\([^()]*\)/g, "");

/**
 * Shorter forms of a status line that does not fit, longest first, none cutting a date, a time or a negation: what
 * names a date (`HKEX trading day`, a list of markets) and a negation's aside (`(reference data)`) go first, then the
 * segments that state neither, whole, from the end, then a date's time and weekday, then the negation, and last the
 * date alone. Empty for a line with nothing to give up.
 */
export function statusLineCuts(text: string): string[] {
  const out: string[] = [];
  let segments = text.split(SEPARATOR);
  const add = () => {
    const line = segments.map((segment) => segment.trim()).filter(Boolean).join(SEPARATOR);
    if (line && line !== text && line !== out.at(-1)) out.push(line);
  };
  const shorten = (cut: (segment: string) => string) => {
    segments = segments.map(cut);
    add();
  };
  shorten(withoutDateLabel);
  shorten(withoutAside);
  // Segments that state no date and no negation, from the end.
  const holds = (segment: string) => keptSpans(segment).length > 0;
  for (let index = segments.findLastIndex((segment) => !holds(segment)); segments.length > 1 && index >= 0;
    index = segments.findLastIndex((segment) => !holds(segment))) {
    segments = segments.filter((_, at) => at !== index);
    add();
  }
  shorten(withoutClock);
  shorten(withoutWeekday);
  // Then the segments after the first, from the end: the date stays to the last.
  while (segments.length > 1) {
    segments = segments.slice(0, -1);
    add();
  }
  const [dated] = keptSpans(segments[0] ?? "");
  if (dated && (dated[0] > 0 || dated[1] < segments[0]!.length)) {
    segments = [segments[0]!.slice(dated[0], dated[1])];
    add();
  }
  return out;
}
