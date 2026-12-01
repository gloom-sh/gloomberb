/**
 * What a status line too narrow for its row keeps whole: the date and time it states, a delay and a negation, so a cut
 * never drops `30 Nov 2026` from `Mon 30 Nov 2026 close`, `15 min delayed` from a delayed quote's line or turns
 * `not a live feed` into `… feed`. Shared by the pane footer's cut (fitPaneFooterInfo) and a capture's status line
 * (cli-pane-shot-frame).
 */

const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const CLOCK = "\\d{1,2}:\\d{2}(?:[–-]\\d{1,2}:\\d{2})?(?: UTC)?";

/** A negation to the end of its clause, or a delay (`15 min delayed`, `15-20 min delayed`): what a line says its data is not. */
const QUALIFIER = `\\b(?:not|never)\\b[^·()]*[^·()\\s]|(?:\\b\\d+(?:[–-]\\d+)? min )?\\bdelayed\\b`;

/** A date, with its weekday and time where they follow it; a period; a time of day; a negation or a delay (QUALIFIER). */
const KEPT = new RegExp([
  `(?:${WEEKDAY},? )?\\d{1,2} ${MONTH}(?:,? \\d{4})?(?:,? ${CLOCK})?`,
  `${MONTH} \\d{1,2}(?:, \\d{4})?`,
  `\\d{4}-\\d{2}-\\d{2}(?:[ T]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?Z?(?: UTC)?)?`,
  `${MONTH} \\d{4}`,
  `Q[1-4] \\d{4}`,
  `${CLOCK.replace("(?: UTC)?", " UTC")}`,
  QUALIFIER,
].join("|"), "g");
const QUALIFIES = new RegExp(`^(?:${QUALIFIER})$`);

/** Where in `text` a cut may not fall: each date, time, delay and negation, as [start, end). */
function keptSpans(text: string): Array<[number, number]> {
  return [...text.matchAll(KEPT)].map((match) => [match.index!, match.index! + match[0].length]);
}

/** Whether keeping `text` up to `index` (and cutting the rest) would cut a kept span in two. */
export function cutsKeptSpan(text: string, index: number): boolean {
  return keptSpans(text).some(([start, end]) => index > start && index < end);
}

const SEPARATOR = " · ";

/** The first date or time in `segment`, not a negation or a delay, as [start, end). */
function dateSpan(segment: string): [number, number] | undefined {
  return keptSpans(segment).find(([start, end]) => !QUALIFIES.test(segment.slice(start, end)));
}

/** Whether `segment` says what its data is not: `not a live feed`, `15 min delayed`. */
const qualifies = (segment: string) => keptSpans(segment).some(([start, end]) => QUALIFIES.test(segment.slice(start, end)));

/**
 * Words before a date that only name whose date it is: a market or a list of them (`HKEX`, `ASX, BSE and FTSE INDEX`),
 * with `trading day`. Words that say what the date is (`Retrieved`, `Newest filing`, `last print`) are no such label.
 */
const DATE_LABEL = /^(?:(?:[A-Z0-9][A-Z0-9&./-]*(?:,| and)? )+(?:trading day )?|[A-Za-z ]*trading day )$/;

/** A segment without the label before its first date (DATE_LABEL): `Mon 30 Nov 2026 close` for `HKEX trading day Mon 30 Nov 2026 close`. */
function withoutDateLabel(segment: string): string {
  const first = dateSpan(segment);
  return first && first[0] > 0 && DATE_LABEL.test(segment.slice(0, first[0])) ? segment.slice(first[0]) : segment;
}

const withoutWeekday = (segment: string) => segment.replace(new RegExp(`\\b${WEEKDAY},? (?=\\d{1,2} ${MONTH})`, "g"), "");
const withoutClock = (segment: string) => segment.replace(new RegExp(`(\\d{4}),? ${CLOCK}`, "g"), "$1");
const withoutAside = (segment: string) => segment.replace(/\s*\([^()]*\)/g, "");

/**
 * Shorter forms of a status line that does not fit, longest first, none cutting a date, a time, a delay or a negation:
 * what names a date (`HKEX trading day`, a list of markets) and a negation's aside (`(reference data)`) go first, then
 * the segments that state none of them, whole, from the end, then a date's weekday and then its time, then the other
 * dated segments. The last is the date with the delay or negation that qualifies it (`30 Nov 2026 · 15 min delayed`),
 * never the date alone while one is there. Empty for a line with nothing to give up.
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
  // Removes the last segment `drops` picks, one at a time, while another segment is left.
  const dropFromEnd = (drops: (segment: string, index: number) => boolean) => {
    for (let index = segments.findLastIndex(drops); segments.length > 1 && index >= 0; index = segments.findLastIndex(drops)) {
      segments = segments.filter((_, at) => at !== index);
      add();
    }
  };
  shorten(withoutDateLabel);
  shorten(withoutAside);
  // Segments that state no date, time, delay or negation (`markets closed`), from the end.
  dropFromEnd((segment) => keptSpans(segment).length === 0);
  shorten(withoutWeekday);
  shorten(withoutClock);
  // Then every dated segment but the first (`regular session opens Tue 01:30 UTC`): a delay and a negation stay.
  const dated = () => segments.findIndex((segment) => dateSpan(segment) && !qualifies(segment));
  dropFromEnd((segment, index) => index !== dated() && !qualifies(segment));
  // Last, the date alone in its segment (`30 Nov 2026` of `30 Nov 2026 close`), beside what qualifies it.
  const first = dated();
  const span = first >= 0 ? dateSpan(segments[first]!) : undefined;
  if (span) {
    segments = segments.map((segment, index) => index === first ? segment.slice(span[0], span[1]) : segment);
    add();
  }
  return out;
}
