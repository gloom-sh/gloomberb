import { displayWidth } from "./format";
import { getLanguage, type AppLanguage } from "../i18n";

/**
 * What a status line too narrow for its row keeps whole: the date and time it states, and what
 * qualifies its data (a delay, a negation, stale rows, a saved copy), so a cut never drops `30 Nov 2026` from `Mon 30 Nov 2026 close`, `15 min delayed` from a delayed quote's line or `2 stale` from a board's, or turns `not a live feed` into `… feed`.
 */

const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const CLOCK = "\\d{1,2}:\\d{2}(?:[–-]\\d{1,2}:\\d{2})?(?: UTC)?";
/** Simplified Chinese calendar shapes written by `datetime-format.ts`: `周五 2026年12月18日`, `12月18日`, and an optional `, 20:00`. */
const ZH_WEEKDAY = "周[日一二三四五六]";
const ZH_TIME = "\\d{1,2}:\\d{2}";
const ZH_DATE = `(?:${ZH_WEEKDAY}\\s*)?(?:\\d{4}年)?\\d{1,2}月\\d{1,2}日(?:,?\\s+${ZH_TIME})?`;
const ZH_MONTH_YEAR = "\\d{4}年\\d{1,2}月";
/** How many rows a qualifier counts: `2 ` of `2 stale`, `1 of 22 ` of `1 of 22 stale`. */
const COUNT = "\\b\\d+(?: of \\d+)? ";
/** The rest of a clause, up to the next segment or aside: `21:49 UTC` of `saved copy from 21:49 UTC`. */
const CLAUSE = "[^·()]*[^·()\\s]";

/**
 * What a line says its data is not, or what is wrong with it: a negation to the end of its clause
 * (`not a live feed`), a delay (`15 min delayed`, `15-20 min delayed`, `up to 2 h delayed`, `live and 15 min delayed`, a dataset's `lag 2 days`), stale rows (`stale`, `2 of 16 stale`, `2 stale`, `SMH stale`), nominal prices (`1 of 3 nominal`) and a saved copy shown in place of a refresh (`couldn't refresh; saved copy from 21:49 UTC`, `saved copy`).
 */
const QUALIFIER = [
  `\\b(?:not|never)\\b${CLAUSE}`,
  `(?:\\blive and )?(?:\\b(?:up to )?\\d+(?:[–-]\\d+)? (?:min|h|days?) )?\\bdelayed\\b`,
  // How far a dataset's newest observation lags the reading (`lag 2 days`, `lag 6d`): a delay too.
  `\\blag \\d+(?:d\\b| days?\\b)`,
  `(?:${COUNT}|\\b[A-Z0-9][A-Z0-9.:=^/-]* )?\\bstale\\b`,
  // Only at a clause's end: `nominal` that names a series (`nominal GDP`, `(nominal)`) qualifies nothing.
  `(?:${COUNT})?\\bnominal\\b(?=$|\\s*[·,;])`,
  `\\bcouldn't refresh\\b(?:; saved copy(?: from ${CLAUSE})?)?`,
  `\\bsaved copy(?: from ${CLAUSE})?`,
].join("|");

/** A date, with its weekday and time where they follow it; a period; a time of day; a qualifier (QUALIFIER). */
const KEPT_PATTERNS = [
  `(?:${WEEKDAY},? )?\\d{1,2} ${MONTH}(?:,? \\d{4})?(?:,? ${CLOCK})?`,
  `${MONTH} \\d{1,2}(?:, \\d{4})?`,
  `\\d{4}-\\d{2}-\\d{2}(?:[ T]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?Z?(?: UTC)?)?`,
  `${MONTH} \\d{4}`,
  `Q[1-4] \\d{4}`,
  `${CLOCK.replace("(?: UTC)?", " UTC")}`,
  QUALIFIER,
];
const KEPT = new RegExp(KEPT_PATTERNS.join("|"), "g");
const KEPT_ZH_CN = new RegExp([ZH_DATE, ZH_MONTH_YEAR, ...KEPT_PATTERNS].join("|"), "g");
const QUALIFIES = new RegExp(`^(?:${QUALIFIER})$`);

/** Where in `text` a cut may not fall: each date, time and qualifier, as [start, end). */
function keptSpans(text: string, language: AppLanguage): Array<[number, number]> {
  return [...text.matchAll(language === "zh-CN" ? KEPT_ZH_CN : KEPT)]
    .map((match) => [match.index!, match.index! + match[0].length]);
}

/** Whether keeping `text` up to `index` (and cutting the rest) would cut a kept span in two. */
function cutsKeptSpan(text: string, index: number, language: AppLanguage): boolean {
  return keptSpans(text, language).some(([start, end]) => index > start && index < end);
}

/** Whether `text` states a date, a time or a qualifier: a status, which shortens by statusLineShortenings. */
function statesStatus(text: string, language: AppLanguage): boolean {
  return keptSpans(text, language).length > 0;
}

const SEPARATOR = " · ";

/** The first date or time in `segment`, not a qualifier, as [start, end). */
function dateSpan(segment: string, language: AppLanguage): [number, number] | undefined {
  return keptSpans(segment, language).find(([start, end]) => !QUALIFIES.test(segment.slice(start, end)));
}

/** Whether `segment` says what its data is not or what is wrong with it: `not a live feed`, `15 min delayed`, `2 stale`. */
const qualifies = (segment: string, language: AppLanguage) => keptSpans(segment, language)
  .some(([start, end]) => QUALIFIES.test(segment.slice(start, end)));

/**
 * Words before a date that only name whose date it is: a market or a list of them (`HKEX`, `ASX, BSE and FTSE INDEX`),
 * with `trading day`. Words that say what the date is (`Retrieved`, `Newest filing`, `last print`) are no such label.
 */
const DATE_LABEL = /^(?:(?:[A-Z0-9][A-Z0-9&./-]*(?:,| and)? )+(?:trading day )?|[A-Za-z ]*trading day )$/;

/** A segment without the label before its first date (DATE_LABEL): `Mon 30 Nov 2026 close` for `HKEX trading day Mon 30 Nov 2026 close`. */
function withoutDateLabel(segment: string, language: AppLanguage): string {
  const first = dateSpan(segment, language);
  return first && first[0] > 0 && DATE_LABEL.test(segment.slice(0, first[0])) ? segment.slice(first[0]) : segment;
}

function withoutWeekday(segment: string, language: AppLanguage): string {
  const withoutEnglish = segment.replace(new RegExp(`\\b${WEEKDAY},? (?=\\d{1,2} ${MONTH})`, "g"), "");
  if (language !== "zh-CN") return withoutEnglish;
  return withoutEnglish.replace(new RegExp(`(?:${ZH_WEEKDAY})\\s*(?=(?:\\d{4}年)?\\d{1,2}月\\d{1,2}日)`, "g"), "");
}

function withoutClock(segment: string, language: AppLanguage): string {
  const withoutEnglish = segment.replace(new RegExp(`(\\d{4}),? ${CLOCK}`, "g"), "$1");
  if (language !== "zh-CN") return withoutEnglish;
  return withoutEnglish.replace(new RegExp(`(\\d{1,2}月\\d{1,2}日),?\\s+${ZH_TIME}`, "g"), "$1");
}

/** A segment without its asides that only say what the data is (`(daily data)`); one that qualifies it (`(15 min delayed)`) stays. */
const withoutAside = (segment: string, language: AppLanguage) => segment
  .replace(/\s*\(([^()]*)\)/g, (aside, inner: string) => qualifies(inner, language) ? aside : "");

/**
 * Shorter forms of a status line that does not fit, longest first, none cutting a date, a time or a qualifier: what
 * names a date (`HKEX trading day`, a list of markets) and an aside that only says what the data is (`(reference
 * data)`) go first, then the segments that state none of them, whole, from the end, then a date's weekday and then its
 * time, then the other dated segments. The last is the date with what qualifies it (`30 Nov 2026 · 15 min delayed`,
 * `30 Nov 2026 · 2 stale`), never the date alone while a qualifier is there. Empty for a line with nothing to give up.
 */
export function statusLineCuts(text: string, language: AppLanguage = getLanguage()): string[] {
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
  shorten((segment) => withoutDateLabel(segment, language));
  shorten((segment) => withoutAside(segment, language));
  // Segments that state no date, time or qualifier (`markets closed`), from the end.
  dropFromEnd((segment) => keptSpans(segment, language).length === 0);
  shorten((segment) => withoutWeekday(segment, language));
  shorten((segment) => withoutClock(segment, language));
  // Then every dated segment but the first (`regular session opens Tue 01:30 UTC`): what qualifies the data stays.
  const dated = () => segments.findIndex((segment) => dateSpan(segment, language) && !qualifies(segment, language));
  dropFromEnd((segment, index) => index !== dated() && !qualifies(segment, language));
  // Last, the date alone in its segment (`30 Nov 2026` of `30 Nov 2026 close`), beside what qualifies it.
  const first = dated();
  const span = first >= 0 ? dateSpan(segments[first]!, language) : undefined;
  if (span) {
    segments = segments.map((segment, index) => index === first ? segment.slice(span[0], span[1]) : segment);
    add();
  }
  return out;
}

const ELLIPSIS = "…";
/** Punctuation a cut does not end on before its ellipsis: "unreconciled,…" reads "unreconciled…", "30 Nov 2026 ·…" "30 Nov 2026…". */
const TRAILING_PUNCTUATION = /[\s,.;:·\-–—(]+$/u;

/**
 * `text` cut after each of its whole words, behind an ellipsis, longest first: never inside a word, and with
 * `keepSpans` never inside a date, a time or a qualifier either (`Sun 22…` would drop the month, `not a…` what is not).
 */
export function wordCuts(text: string, keepSpans = false, language: AppLanguage = getLanguage()): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/\s+/g)) {
    if (keepSpans && cutsKeptSpan(text, match.index!, language)) continue;
    const head = text.slice(0, match.index).replace(TRAILING_PUNCTUATION, "");
    if (head && head !== out.at(-1)) out.push(head);
  }
  return out.reverse().map((head) => `${head}${ELLIPSIS}`);
}

/**
 * Every shorter form of a status line, longest first: its cuts (statusLineCuts), then the shortest of them cut after a
 * whole word (`30 Nov 2026…`), so even a row too narrow for the date beside its qualifier still shows the date, not
 * the words before it (`Source: IMF PortWatch…`). Each still states a date, a time or a qualifier: a cut before the
 * only one (`3…` of `3 not shown`) is no shorter form of a status, and a line with none has no shorter forms.
 */
export function statusLineShortenings(text: string, language: AppLanguage = getLanguage()): string[] {
  const cuts = statusLineCuts(text, language);
  return [...cuts, ...wordCuts(cuts.at(-1) ?? text, true, language)]
    .filter((line) => statesStatus(line, language));
}

/**
 * The first of a status line's `variants` (longest first) that fits `width` cells, else the first of the last one's
 * shorter forms that does (statusLineShortenings), else the shortest of them, which the row then clips. Undefined
 * with no variant.
 */
export function statusLineWithin(variants: readonly string[], width: number, language: AppLanguage = getLanguage()): string | undefined {
  const last = variants.at(-1);
  if (last == null) return undefined;
  const fits = (line: string) => displayWidth(line) <= width;
  const shorter = () => statusLineShortenings(last, language);
  return variants.find(fits) ?? shorter().find(fits) ?? shorter().at(-1) ?? last;
}

/**
 * A status line drawn where only drawing it says whether it fits (a capture's footer): the first variant that fits;
 * else, when the row can make room (`makeRoom`: a pane's own `as of` gives way), the first that fits then; else the
 * first of the last variant's shorter forms that fits (statusLineShortenings): what names the date and the segments
 * that state no date go first, and a date, a time or a qualifier (`not a live feed`) is never cut, so the line never
 * reads `Mon … close` or `… feed`. Where not even the date with its qualifier fits, the date is cut after a whole word
 * (`30 Nov 2026…`), and where nothing fits the shortest form is shown for the row to clip. `show` puts a text on
 * screen and resolves once it is drawn; `overflows` says whether what is drawn is cut. Resolves to the text shown.
 */
export async function fitStatusLine(
  variants: readonly string[],
  show: (text: string) => Promise<void>,
  overflows: () => boolean,
  makeRoom: () => Promise<boolean> = async () => false,
  language: AppLanguage = getLanguage(),
): Promise<string> {
  const firstFit = async (lines: readonly string[]) => {
    for (const line of lines) {
      await show(line);
      if (!overflows()) return line;
    }
    return null;
  };
  const fit = await firstFit(variants) ?? (await makeRoom() ? await firstFit(variants) : null);
  if (fit != null) return fit;
  const last = variants.at(-1) ?? "";
  const shorter = statusLineShortenings(last, language);
  const cut = await firstFit(shorter);
  if (cut != null) return cut;
  const shortest = shorter.at(-1) ?? last;
  await show(shortest);
  return shortest;
}
