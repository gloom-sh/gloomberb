import type { ContextMenuItem } from "../../../../types/context-menu";
import type { NavigationAction } from "../../../../app/keybindings/navigation";
import { t, tc, tf } from "../../../../i18n";
import { type CompanyFrom, companyFromLabel } from "../../../../types/company-from";
import { displayWidth } from "../../../../utils/format";
import { readerStampParts } from "../../../../utils/datetime-format";
import { readerZoneLabel } from "../../../../utils/utc-time";
import { readableStatus } from "../../../../utils/reason-codes";
import { statusLineShortenings, wordCuts } from "../../../../utils/status-line-fit";
import { localizedUiError } from "../../../../utils/ui-error-text";
import { getShortcutHintWidth } from "../../../ui/shortcut-hint";
import { KEY_HINT_GAP_PX, keycapText, keyHintCells, keyHintTitle, keyHintWords } from "../../../ui/key-hint-words";
import { formatDaysInText, withoutPaddedDays, withoutPlainYears } from "../../../../utils/day-format";
import { sentenceStart } from "../../../ui/header-case";
import { planPrompt, planRequired, type PlanPrompt } from "./plan-prompt";

export interface PaneFooterRegistration {
  order?: number;
  info?: PaneFooterSegment[];
  hints?: PaneHint[];
  /** Extra pane menu entries (`.`) for actions without a footer key; do not repeat hints here. */
  menu?: ContextMenuItem[];
  /** Keys bound while focused but omitted from the footer (e.g. shown on an empty-state button). */
  keys?: PaneHint[];
  /** What the pane's body already says of a failure or of why it is empty: the footer does not say it again. */
  said?: string[];
  /** What the pane is showing: its listing, else the kind of pane it is. Its warnings are read for that. */
  about?: string;
}

/** One warning behind the ⚠, as it is read or unread (`pane-notice-seen`). */
export interface PaneWarning {
  text: string;
  /** The listing, else the kind of pane, it is said of. */
  about?: string;
  /** What is wrong with that one's data now. Another's says the same words, so it is read for this one alone. */
  state?: boolean;
}

/**
 * The only reasons for words in the warning or negative tone in a footer's row:
 * - `act-now`: the reader must act. A broker or an account disconnected or signed out, the live connection lost,
 *   orders that cannot be read or sent, their own work not saved.
 * - `plan`: an upgrade prompt, a Pro lock or a delay clock.
 * - `answer`: the reply to what was just typed or pressed (`AAPL not found`).
 * - `state`: a state the reader chose or is waited for in (`paused`, `Waiting for approval`).
 * - `figure`: no warning at all, a figure colored by its size.
 */
type PaneFooterWordsReason = "act-now" | "plan" | "answer" | "state" | "figure";

export interface PaneFooterSegment {
  id: string;
  parts: PaneFooterPart[];
  /** Desktop/web icon; `parts` keeps the terminal form. Build `clock` via {@link delayedFooterSegment}. */
  icon?: "warning" | "clock";
  /** Marks a date-only segment (`as of ...` is auto-detected) so `gloom shot` avoids repeating it. */
  asOf?: boolean;
  /** Marks a quote-currency/delay segment so `gloom shot` omits it when already in its status line. */
  quoteStatus?: boolean;
  /** Keep in `gloom shot` captures (e.g. hidden filter counts or cross-listing provenance). */
  capture?: boolean;
  /** Essential qualifier (e.g. OMON open-interest session); narrow rows drop surrounding segments first. */
  holdsPlace?: boolean;
  /** Full warning notes opened by the icon in-app, or printed inline in pane captures. */
  notes?: readonly string[];
  /** The notes a picture of the pane prints instead of `notes`. */
  captureNotes?: readonly string[];
  /** Those of `notes` that say how to read the pane rather than what is wrong with it: they never turn the ⚠ yellow. */
  explains?: readonly string[];
  /** Those of `notes` that say what is wrong with this listing's data now: read for each listing on its own. */
  states?: readonly string[];
  /** On the folded ⚠ alone: its warnings, with what each is said of. */
  warnings?: readonly PaneWarning[];
  /**
   * What the footer's ⚠ says of this warning: one plain sentence that stands alone and names what is affected
   * (`Price history is out of date.`). Words in the warning or negative tone never reach the row (see
   * {@link foldPaneWarnings}); without a `notice` the ⚠ reads the segment's `title`, else those words. Beside words in
   * a plain tone it is a note on how to read the pane, which the ⚠ holds without turning yellow.
   */
  notice?: string;
  /** The `notice` is a warning though its words are in a plain tone: a source line's `2 of 16 stale`. */
  warns?: boolean;
  /** The listing the `notice` is about (`listingSubject`), where that is not the one the pane is on. */
  about?: string;
  /** The `notice` is a limit that holds for every listing alike, so reading it once is enough. */
  standing?: boolean;
  /**
   * What stays in the row beside the `notice`: a source line's date without its `2 of 16 stale`; for `notes`, the short
   * prompt of the one that asks the reader to sign in or upgrade. A picture prints `parts`.
   */
  row?: Pick<PaneFooterSegment, "parts" | "variants">;
  /** Why a warning keeps its words in the row; without a reason it is folded into the ⚠. */
  inWords?: PaneFooterWordsReason;
  /** Load-age segment (`5m ago`); hidden from footers per pane conventions. */
  age?: boolean;
  /** In-progress status (`loading`, `refreshing`); shown in an existing footer row, never creates one alone. */
  progress?: boolean;
  /** Timestamp (ms) for a saved-copy fallback; deduplicated to the oldest copy and placed first. */
  savedCopyAt?: number;
  /** Shorter forms of `parts` (longest first) for narrow rows; full text stays in `title`. */
  variants?: PaneFooterPart[][];
  label?: string;
  title?: string;
  shortcut?: string;
  onPress?: () => void;
  /** Desktop and web: the tooltip of an icon segment, saying `title`, stayed up long enough to be read. */
  onTitleRead?: (title: string) => void;
  disabled?: boolean;
}

const DELAYED_FOOTER_GLYPH = "◷";

/** Delayed-data segment: a yellow clock with a tooltip beside the pane's title on desktop/web (paneDelayClock), `◷<delay> delayed` in the terminal's footer. */
export function delayedFooterSegment({
  id,
  detail,
  delay,
  onPress,
  quoteStatus,
  showLabel,
}: {
  id: string;
  /** Full delay description for tooltip and accessible name. */
  detail: string;
  /** Short delay suffix for terminal (`15m`, `12h`). */
  delay?: string;
  onPress?: () => void;
  quoteStatus?: boolean;
  showLabel?: boolean;
}): PaneFooterSegment {
  const shortDelay = delay ? tf("{delay} delayed", { delay }) : t("delayed");
  return {
    id,
    ...(showLabel ? {} : { icon: "clock" }),
    label: detail,
    title: detail,
    inWords: "plan",
    parts: [{ text: showLabel ? detail : `${DELAYED_FOOTER_GLYPH}${delay ? "" : " "}${shortDelay}`, tone: "warning" }],
    ...(onPress ? { onPress } : {}),
    ...(quoteStatus ? { quoteStatus } : {}),
  };
}

/** A footer timestamp on the reader's clock, its zone named (`14:37 SGT` today, `20 Nov 14:37 SGT` other days). */
export function footerTimeText(at: number, now = Date.now()): string {
  const { day, time } = readerStampParts(at, now);
  return `${day ? `${day} ${time}` : time} ${readerZoneLabel(at)}`;
}

/** What the ⚠ says of data shown from a saved copy; `time` names its zone. */
export function savedCopyNotice(time: string, refreshing = false): string {
  return refreshing
    ? tf("This pane shows a saved copy from {time} until it has refreshed.", { time })
    : tf("This pane could not refresh, so it shows a saved copy from {time}.", { time });
}

/**
 * Offline/fallback cached data (`saved copy from 14:37 SGT`): a warning once its refresh has failed, a note while the
 * refresh is still running (`refreshing`).
 */
export function savedCopyFooterSegment(id: string, savedAt: number, now = Date.now(), refreshing = false): PaneFooterSegment {
  const time = footerTimeText(savedAt, now);
  const text = `${t("saved copy from")} ${time}`;
  const tone = refreshing ? "muted" as const : "warning" as const;
  return {
    id,
    notice: savedCopyNotice(time, refreshing),
    quoteStatus: true,
    savedCopyAt: savedAt,
    title: refreshing ? text : `${t("Couldn't refresh")}: ${text}`,
    parts: [{ text, tone }],
    variants: [[{ text: t("saved copy"), tone }]],
  };
}

/** One saved-copy segment for the oldest valid time in `savedAts`; `refreshing` while what replaces the copies is on its way. */
export function savedCopyFooterInfo(savedAts: readonly (number | null | undefined)[], refreshing: boolean): PaneFooterSegment[] {
  const times = savedAts.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  return times.length > 0 ? [savedCopyFooterSegment("saved-copy", Math.min(...times), Date.now(), refreshing)] : [];
}

/** Provenance segment when company data comes from a home/primary listing rather than this listing. */
export function companyDataFooterSegment(from: CompanyFrom | null | undefined): PaneFooterSegment | null {
  if (!from) return null;
  const listing = companyFromLabel(from);
  const text = tf("company data from {listing}", { listing });
  return {
    id: "company-data",
    title: from.name ? `${text} (${from.name})` : text,
    capture: true,
    parts: [{ text, tone: "muted" }],
    variants: [[{ text: tf("from {listing}", { listing }), tone: "muted" }]],
  };
}

export const DELAYED_SEGMENT: PaneFooterSegment = delayedFooterSegment({ id: "delayed", detail: "Delayed market data" });

const DELAYED_LEAD = /^(\d+[smhd] delayed|mixed real-time and delayed|delayed)(?: · |$)/;

/** Splits a leading delay prefix (`15m delayed · ...`) into a clock segment plus the remaining text. */
export function splitDelayedStatus(segment: PaneFooterSegment): PaneFooterSegment[] {
  const [first, ...more] = segment.parts;
  const match = first ? DELAYED_LEAD.exec(first.text) : null;
  if (!first || !match) return [segment];
  const lead = match[1]!;
  const clock = delayedFooterSegment({
    id: `${segment.id}-delay`,
    detail: lead,
    delay: /^\d/.test(lead) ? lead.slice(0, lead.indexOf(" ")) : undefined,
    quoteStatus: segment.quoteStatus,
  });
  const rest = first.text.slice(match[0].length);
  const parts = rest ? [{ ...first, text: rest }, ...more] : more;
  return parts.length ? [clock, { ...segment, parts }] : [clock];
}

/** Whether the segment only dates the pane's data: marked `asOf`, or reading `as of <date>`. */
export function datesPaneData(segment: Pick<PaneFooterSegment, "asOf" | "parts">): boolean {
  return segment.asOf ?? /^as of\b/i.test(segment.parts[0]?.text ?? "");
}

export interface PaneFooterPressEvent {
  pixelX?: number;
  pixelY?: number;
  stopPropagation?: () => void;
  preventDefault?: () => void;
}

export interface PaneFooterPart {
  text: string;
  tone?: "label" | "value" | "muted" | "positive" | "negative" | "warning";
  color?: string;
  bold?: boolean;
}

export interface PaneHint {
  id: string;
  key: string;
  navigationAction?: NavigationAction;
  /** Terminal suffix after `[key]`: `"dd"` (`[a]dd`), `" remove"` (`[x] remove`), or `"pick"` after `Enter`. */
  label: string;
  /** Full menu name when it cannot be derived from `key` + `label` (e.g. `[m]re-arm`). */
  title?: string;
  /** Desktop and web words where the terminal's `[d]es` spells a function code. */
  words?: string;
  onPress?: (event?: PaneFooterPressEvent) => void;
  disabled?: boolean;
  /** Shared component hint that yields its key to pane-owned hints/keys and moves to the menu keyless. */
  yieldsKey?: boolean;
  /** Shown only alongside other non-disabled hints; never creates a footer row on its own. */
  besideOthers?: boolean;
  /** Semantic UI `metadata.scope` for footer hints rendered outside the pane tree. */
  remoteScope?: string;
}

export interface CombinedPaneFooter {
  /** The row's status, its warnings folded into one ⚠ at the end. */
  info: PaneFooterSegment[];
  /** The same status with each warning in its own words: what a picture of the pane prints, having no pointer. */
  pictureInfo?: PaneFooterSegment[];
  hints: PaneHint[];
  menu: ContextMenuItem[];
  keys: PaneHint[];
}

export const EMPTY_FOOTER: CombinedPaneFooter = { info: [], hints: [], menu: [], keys: [] };

/** Minimum width reserved for status text (wider for warnings or short statuses kept whole). */
const INFO_FLOOR_CHARS = 10;
const WARNING_FLOOR_CHARS = 24;
const HINT_GAP = 1;

/** Separator between text info segments; icon segments use a single-column gap instead. */
export const PANE_FOOTER_SEPARATOR = " · ";
const SEPARATOR_WIDTH = displayWidth(PANE_FOOTER_SEPARATOR);

export function separatesPaneFooterSegments(before: Pick<PaneFooterSegment, "icon">, after: Pick<PaneFooterSegment, "icon">): boolean {
  return !before.icon && !after.icon;
}

function segmentGapWidth(before: PaneFooterSegment, after: PaneFooterSegment): number {
  return separatesPaneFooterSegments(before, after) ? SEPARATOR_WIDTH : 1;
}

type PaneHintKeyLabel = (key: string) => string;

const KEY_AS_WRITTEN: PaneHintKeyLabel = (key) => key;

export interface PaneHintMetrics {
  width(hint: Pick<PaneHint, "key" | "label" | "title" | "id">): number;
  gap: number;
}

export function terminalHintMetrics(keyLabel: PaneHintKeyLabel = KEY_AS_WRITTEN): PaneHintMetrics {
  return { width: (hint) => getShortcutHintWidth(keyLabel(hint.key), hint.label), gap: HINT_GAP };
}

/** Desktop/web hint metrics for the current cell width (text scales with `cellPx`, gap does not). */
export function desktopHintMetrics(cellPx: number): PaneHintMetrics {
  return {
    width: (hint) => keyHintCells(keycapText(hint.key), keyHintWords(hint), cellPx),
    gap: KEY_HINT_GAP_PX / cellPx,
  };
}

const TERMINAL_HINT_METRICS = terminalHintMetrics();

/** Cells `hints` take side by side, rounded up to a whole cell. */
export function totalHintsWidth(hints: readonly Pick<PaneHint, "key" | "label" | "title" | "id">[], metrics: PaneHintMetrics = TERMINAL_HINT_METRICS): number {
  return Math.ceil(hints.reduce((total, hint, index) => total + (index > 0 ? metrics.gap : 0) + metrics.width(hint), 0) - 1e-9);
}

/** Cells `segments` take side by side, separators and gaps included, the terminal's keys aside. */
export function paneFooterInfoWidth(segments: readonly PaneFooterSegment[]): number {
  return infoTextWidth(segments);
}

/** Cells a segment's parts take, a column between two as the footer draws them. */
function partsWidth(parts: readonly PaneFooterPart[]): number {
  return parts.reduce((sum, part, partIndex) => sum + (partIndex > 0 ? 1 : 0) + displayWidth(part.text), 0);
}

function infoTextWidth(segments: readonly PaneFooterSegment[]): number {
  if (segments.length === 0) return 0;
  return segments.reduce((total, segment, index) => (
    total + (index > 0 ? segmentGapWidth(segments[index - 1]!, segment) : 0) + partsWidth(segment.parts)
  ), 0);
}

/** Segments with `variants` step down together, one variant at a time, until they fit or none is left. */
function stepDownTogether(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  const stages = Math.max(0, ...info.map((segment) => segment.variants?.length ?? 0));
  let fitted = info;
  for (let stage = 0; stage < stages && infoTextWidth(fitted) > width; stage += 1) {
    fitted = info.map((segment) => {
      const variants = segment.variants ?? [];
      return variants.length ? {
        ...segment,
        title: segment.title ?? segment.parts.map((part) => part.text).join(" "),
        parts: variants[Math.min(stage, variants.length - 1)]!,
      } : segment;
    });
  }
  return fitted;
}

/** Warnings, icons, pressables, and `holdsPlace` segments are never trimmed or dropped. */
function holdsItsPlace(segment: PaneFooterSegment): boolean {
  return !!segment.icon || !!segment.onPress || !!segment.holdsPlace || segment.parts.some((part) => part.tone === "warning" || part.tone === "negative");
}

/**
 * Trims or drops trailing segments down to index `keep` until total width fits.
 * Statuses shorten via `statusCut`; other segments clip at word boundaries (>=50% visible) or drop.
 * `pastHeld` (terminal) skips over held segments to trim earlier text; desktop stops at a held tail.
 */
function trimTrailing(info: PaneFooterSegment[], width: number, keep: number, pastHeld: boolean): PaneFooterSegment[] {
  let fitted = info;
  while (infoTextWidth(fitted) > width) {
    const index = pastHeld
      ? fitted.findLastIndex((segment) => !holdsItsPlace(segment))
      : holdsItsPlace(fitted.at(-1)!) ? -1 : fitted.length - 1;
    if (index < keep) break;
    const segment = fitted[index]!;
    const own = infoTextWidth([segment]);
    const room = width - (infoTextWidth(fitted) - own) - (index === fitted.length - 1 ? 1 : 0);
    const status = statusCut(segment, room);
    const clipped = status !== undefined ? status : clipSegment(segment, room);
    if (clipped && (status || infoTextWidth([clipped]) * 2 >= own)) return [...fitted.slice(0, index), clipped, ...fitted.slice(index + 1)];
    fitted = [...fitted.slice(0, index), ...fitted.slice(index + 1)];
  }
  return fitted;
}

/** Inline notes segment used in non-interactive pane captures instead of a warning icon. */
function isNoteLine(segment: PaneFooterSegment): boolean {
  return !segment.icon && !!segment.notes?.length;
}

const NOTE_LINE_SHARE = 0.6;

/** Cuts `text` at a whole word (or date/qualifier boundary when `keepSpans` is true) with an ellipsis. */
function cutAtWord(text: string, width: number, keepSpans = false): string {
  if (displayWidth(text) <= width) return text;
  return wordCuts(text, keepSpans).find((cut) => displayWidth(cut) <= width) ?? "";
}

/** Formats warning notes into one line (`first note… +N more`), falling back to `N notes`. */
export function noteLineParts(notes: readonly string[], width: number): PaneFooterPart[] {
  const [first = "", ...rest] = notes;
  const more = rest.length ? tf("+{count} more", { count: rest.length }) : "";
  const tail: PaneFooterPart[] = more ? [{ text: more, tone: "label" }] : [];
  const room = width - (more ? displayWidth(more) + 1 : 0);
  const shown = cutAtWord(first, room);
  if (shown) return [{ text: shown, tone: "warning" }, ...tail];
  return [{ text: notes.length === 1 ? t("1 note") : tf("{count} notes", { count: notes.length }), tone: "warning" }];
}

/** Sizes inline note lines to remaining room, reserving at least `NOTE_LINE_SHARE` of row width. */
function fitNoteLines(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  if (!info.some(isNoteLine)) return info;
  return info.map((segment, index) => {
    if (!isNoteLine(segment)) return segment;
    const notes = segment.notes!;
    const others = infoTextWidth(info.map((other, at) => (at === index ? { ...other, parts: [] } : other)));
    const room = Math.max(width - others, Math.floor(width * NOTE_LINE_SHARE));
    return { ...segment, title: segment.title ?? notes.join("\n"), parts: noteLineParts(notes, room) };
  });
}

/**
 * Fits info segments into `width`: trims trailing text past variant segments, steps `variants`
 * down together, trims/shortens remaining status text, and fits inline note lines last.
 */
export function fitPaneFooterInfo(
  info: PaneFooterSegment[],
  width: number,
  { terminal = false }: { terminal?: boolean } = {},
): PaneFooterSegment[] {
  if (info.some(isNoteLine)) {
    // The rest fits beside the share a note line keeps; the note line then takes what they leave.
    const held = info.map((segment): PaneFooterSegment => isNoteLine(segment) ? {
      ...segment,
      notes: undefined,
      parts: [{ text: " ".repeat(Math.min(partsWidth(noteLineParts(segment.notes!, Number.POSITIVE_INFINITY)), Math.floor(width * NOTE_LINE_SHARE))),
        tone: "warning" }],
    } : segment);
    const notesOf = new Map(info.filter(isNoteLine).map((segment) => [segment.id, segment.notes!]));
    return fitNoteLines(fitPaneFooterInfo(held, width, { terminal })
      .map((segment) => notesOf.has(segment.id) ? { ...segment, notes: notesOf.get(segment.id) } : segment), width);
  }
  const [first, ...rest] = info;
  if (first?.savedCopyAt != null && rest.length && infoTextWidth(info) > width && infoTextWidth([first]) <= width) {
    const room = width - infoTextWidth([first]) - PANE_FOOTER_SEPARATOR.length;
    const remainder = room > 0 ? fitPaneFooterInfo(rest, room, { terminal }) : [];
    return infoTextWidth(remainder) <= room ? [first, ...remainder] : [first];
  }
  const lastWithVariants = info.findLastIndex((segment) => (segment.variants?.length ?? 0) > 0);
  if (lastWithVariants >= 0 && lastWithVariants < info.length - 1 && infoTextWidth(info) > width) {
    const trimmed = trimTrailing(info, width, lastWithVariants + 1, terminal);
    if (infoTextWidth(trimmed) <= width) return trimmed;
  }
  const fitted = shortenKeptStatus(trimTrailing(stepDownTogether(info, width), width, 1, terminal), width);
  return endOnWholeWord(fitted, width);
}

/** A status of the desktop's row with fewer cells than this left for its words is only its separator and a letter or two. */
const SHORTEST_CUT_STATUS = 4;

/** The desktop clips a row that is too narrow at its end: a status that would show no more than its separator is left out. */
export function withoutBareSeparator(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  let shown = info;
  while (shown.length > 1 && !shown.at(-1)!.icon) {
    const before = infoTextWidth(shown.slice(0, -1)) + segmentGapWidth(shown.at(-2)!, shown.at(-1)!);
    const words = partsWidth(shown.at(-1)!.parts);
    if (width - before >= Math.min(words, SHORTEST_CUT_STATUS)) break;
    shown = shown.slice(0, -1);
  }
  return shown;
}

/** Clips the last non-icon segment on a word boundary in narrow terminal rows so warnings show an ellipsis. */
function endOnWholeWord(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  if (infoTextWidth(info) <= width) return info;
  const index = info.findLastIndex((segment) => !segment.icon);
  if (index < 0) return info;
  const segment = info[index]!;
  const cut = clipSegment(segment, width - (infoTextWidth(info) - infoTextWidth([segment])));
  return cut ? [...info.slice(0, index), cut, ...info.slice(index + 1)] : info;
}

/** Applies `statusCut` to the first kept non-held segment if the row still overflows (prevents mid-date clips). */
function shortenKeptStatus(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  if (infoTextWidth(info) <= width) return info;
  const index = info.findIndex((segment) => !holdsItsPlace(segment));
  if (index < 0) return info;
  const segment = info[index]!;
  const room = width - (infoTextWidth(info) - infoTextWidth([segment])) - (index === info.length - 1 ? 1 : 0);
  const cut = statusCut(segment, room);
  return cut ? [...info.slice(0, index), cut, ...info.slice(index + 1)] : info;
}

const sameStyle = (a: PaneFooterPart, b: PaneFooterPart) => a.tone === b.tone && a.color === b.color && a.bold === b.bold;

/** Maps shortened `text` back onto styled `segment.parts`, or null if styles differ and it is not a substring. */
function partsDrawing(segment: PaneFooterSegment, text: string): PaneFooterPart[] | null {
  const [first] = segment.parts;
  if (!first) return null;
  if (segment.parts.every((part) => sameStyle(part, first))) return [{ ...first, text }];
  const full = segment.parts.map((part) => part.text).join(" ");
  const start = full.indexOf(text);
  if (start < 0) return null;
  const end = start + text.length;
  const parts: PaneFooterPart[] = [];
  let offset = 0;
  for (const part of segment.parts) {
    const from = Math.max(start, offset), to = Math.min(end, offset + part.text.length);
    if (from < to) parts.push({ ...part, text: full.slice(from, to) });
    offset += part.text.length + 1;
  }
  return parts;
}

/**
 * Shortens a date/qualifier status via `statusLineShortenings` so dates survive before labels.
 * Returns `undefined` when not applicable (fall back to `clipSegment`), or `null` when no form fits.
 */
function statusCut(segment: PaneFooterSegment, width: number): PaneFooterSegment | null | undefined {
  const full = segment.parts.map((part) => part.text).join(" ");
  const forms = statusLineShortenings(full);
  if (forms.length === 0) return undefined;
  const form = forms.find((text) => displayWidth(text) <= width);
  if (!form) return null;
  const parts = partsDrawing(segment, form);
  return parts ? { ...segment, title: segment.title ?? full, parts } : undefined;
}

/** Clips `segment` at a whole-word boundary with an ellipsis, preserving part tones and full `title`. */
function clipSegment(segment: PaneFooterSegment, width: number): PaneFooterSegment | null {
  const full = segment.parts.map((part) => part.text).join(" ");
  const clipped = cutAtWord(full, width, true);
  if (!clipped) return null;
  if (clipped === full) return segment;
  const body = clipped.slice(0, -1);
  const parts: PaneFooterPart[] = [];
  let offset = 0;
  for (const part of segment.parts) {
    if (offset >= body.length) break;
    parts.push({ ...part, text: body.slice(offset, offset + part.text.length) });
    offset += part.text.length + 1;
  }
  const last = parts.at(-1);
  if (!last) return { ...segment, title: segment.title ?? full, parts: [{ ...segment.parts[0]!, text: clipped }] };
  parts[parts.length - 1] = { ...last, text: `${last.text}…` };
  return { ...segment, title: segment.title ?? full, parts };
}

function moreControl(budget: number): { label: string; width: number } {
  const label = t("More");
  const width = displayWidth(label) + 2;
  if (budget >= width) return { label, width };
  const short = "…";
  return { label: short, width: Math.min(Math.max(0, budget), displayWidth(short) + 2) };
}

export interface PaneFooterHintRow {
  hints: PaneHint[];
  overflow: PaneHint[];
  moreLabel: string;
  moreWidth: number;
  hintsWidth: number;
  infoWidth: number;
}

export interface PaneFooterHintRowOptions {
  terminal?: boolean;
  /** Extra cells the terminal draws beside status text (e.g. `[!]` after a warning icon). */
  keysWidth?: number;
}

/**
 * Splits footer hints into visible + More overflow while preserving the status floor
 * (or the full status in terminal while at least the first hint + More fit alongside it).
 */
export function layoutPaneFooterHintRow(
  footer: CombinedPaneFooter,
  contentWidth: number,
  iconReserve = 0,
  metrics: PaneHintMetrics = TERMINAL_HINT_METRICS,
  { terminal = false, keysWidth = 0 }: PaneFooterHintRowOptions = {},
): PaneFooterHintRow {
  const width = Math.max(0, Math.floor(contentWidth));
  const hints = footer.hints.filter((hint) => !hint.disabled);
  // A warning icon keeps its room after it has been read and turned muted.
  const warns = (segment: PaneFooterSegment) => segment.icon === "warning"
    || segment.parts.some((part) => part.tone === "warning" || part.tone === "negative");
  const warning = footer.info.some(warns);
  const infoChars = infoTextWidth(footer.info);
  const textFloor = footer.info.length === 0 ? 0
    : warning || infoChars <= WARNING_FLOOR_CHARS ? Math.min(WARNING_FLOOR_CHARS, infoChars)
    : INFO_FLOOR_CHARS;
  const status = footer.info.length === 0 ? 0 : infoChars + keysWidth;
  const leastHints = hints.length === 0 ? 0 : Math.min(
    totalHintsWidth(hints, metrics),
    Math.ceil(metrics.width(hints[0]!) + metrics.gap + moreControl(Number.POSITIVE_INFINITY).width),
  );
  const wholeStatus = terminal && status > 0 && status + (leastHints > 0 ? HINT_GAP + leastHints : 0) <= width;
  const budgetFor = (floor: number) => {
    const infoFloor = Math.min(width, wholeStatus ? status : Math.max(iconReserve, floor));
    return Math.max(0, width - infoFloor - (infoFloor > 0 && hints.length > 0 ? HINT_GAP : 0));
  };
  let hintBudget = budgetFor(textFloor);
  // Quiet notes behind a ⚠ take no more of a phone's row from its first key than their own words did. The desktop's clock is in the title bar.
  if (hintBudget < leastHints && warning && footer.pictureInfo && !footer.pictureInfo.some((segment) => warns(segment) && (terminal || segment.icon !== "clock"))) {
    const icons = infoTextWidth(footer.info.filter((segment) => segment.icon === "warning"));
    hintBudget = Math.min(leastHints, budgetFor(Math.min(textFloor, INFO_FLOOR_CHARS + icons + 1)));
  }
  const more = moreControl(hintBudget);
  let visible = hints;
  let overflow: PaneHint[] = [];
  if (totalHintsWidth(hints, metrics) > hintBudget) {
    const room = Math.max(0, hintBudget - more.width - (more.width > 0 ? metrics.gap : 0));
    visible = [];
    let used = 0;
    for (const hint of hints) {
      const next = used + (visible.length > 0 ? metrics.gap : 0) + metrics.width(hint);
      if (next > room) break;
      visible.push(hint);
      used = next;
    }
    overflow = hints.slice(visible.length);
  }
  const hintsWidth = overflow.length > 0
    ? Math.ceil(totalHintsWidth(visible, metrics) + (visible.length > 0 ? metrics.gap : 0) + more.width)
    : totalHintsWidth(visible, metrics);
  return {
    hints: visible,
    overflow,
    moreLabel: more.label,
    moreWidth: more.width,
    hintsWidth,
    infoWidth: Math.max(0, width - hintsWidth - (terminal && footer.info.length > 0 && hintsWidth > 0 ? HINT_GAP : 0)),
  };
}

/** The name a hint goes by in the pane menu: `[a]dd` is "Add", `[r]efresh` is "Refresh". */
export function paneHintTitle(hint: Pick<PaneHint, "key" | "label" | "title" | "id">): string {
  return keyHintTitle(hint);
}

/**
 * The footer as its row draws it. On the desktop and the web the delay clock sits in the pane's title bar
 * (`paneDelayClock`), so the row holds what is left; the terminal, whose title bar has no icons, keeps it.
 */
export function paneFooterRow<T extends CombinedPaneFooter>(footer: T, nativePaneChrome: boolean | undefined): T {
  if (!nativePaneChrome || !footer.info.some((segment) => segment.icon === "clock")) return footer;
  return { ...footer, info: footer.info.filter((segment) => segment.icon !== "clock") };
}

/**
 * The status as a reader takes it in: it opens with a capital, whatever its pane wrote, and its days carry a
 * year only when that is news. What a pane prints elsewhere (a capture, the CLI) keeps its own words.
 */
export function readFooterStatus(info: PaneFooterSegment[]): PaneFooterSegment[] {
  const first = info.findIndex((segment) => !segment.icon);
  return info.map((segment, at) => {
    const read = (parts: PaneFooterPart[]) => parts.map((part, index) => {
      const text = withoutPaddedDays(withoutPlainYears(part.text));
      return { ...part, text: at === first && index === 0 ? sentenceStart(text) : text };
    });
    return segment.icon ? segment : { ...segment, parts: read(segment.parts), variants: segment.variants?.map(read) };
  });
}

/** The id of the footer's one ⚠. */
export const PANE_WARNINGS_ID = "data-warnings";
const PANE_WARNINGS_TITLE = "Data warnings";

/** Words of plugins released before `inWords`: Pro locks, a sign-in and an order being changed. */
const RELEASED_PLUGIN_WORDS = /^(?:Pro preview|partial list|login required|modifying order \S+)$/;

/** What a pane's bare word means, as the sentence the ⚠ says for it. */
const BARE_WARNINGS: Readonly<Record<string, string>> = {
  stale: "This pane's data is out of date.",
  "stale history": "Price history is out of date.",
  "stale fundamentals": "Fundamentals are out of date.",
  cached: "This pane shows a saved copy of its data.",
  partial: "Some of this pane's data is missing.",
  error: "This pane could not load its data.",
  "load failed": "This pane could not load its data.",
  "refresh failed": "This pane could not refresh its data.",
};

/** Says no more than a failed refresh or a saved copy beside it already does. */
const BARE_STALE = BARE_WARNINGS.stale!;

const isToned = (part: PaneFooterPart) => part.tone === "warning" || part.tone === "negative";
const partsText = (parts: readonly PaneFooterPart[]) => parts.map((part) => part.text).join(" ").trim();
/** Without the code a refused request's message ends on: `This needs Gloom Pro. pro_required`. */
const withoutCode = (text: string) => text.replace(/(?<=[.!?]) [a-z]+(?:_[a-z0-9]+)+\.?$/, "");

/** Warning text as a sentence of its own: a capital to open it, a full stop to close it, never a raw reason code. */
function warningSentence(text: string): string {
  const words = formatDaysInText(localizedUiError(readableStatus(withoutCode(text.trim()))));
  const bare = BARE_WARNINGS[words.toLowerCase()];
  if (bare) return t(bare);
  const opened = sentenceStart(words);
  if (/[.!?…。！？]["”’)）]?$/.test(opened)) return opened;
  return `${opened}${/\p{Script=Han}$/u.test(opened) ? "。" : "."}`;
}

function keepsWords(segment: PaneFooterSegment): boolean {
  return !!segment.inWords || RELEASED_PLUGIN_WORDS.test(partsText(segment.parts.filter(isToned)));
}

/** What a folded warning leaves in the row: its `row`, its date in a plain tone, or its parts that are no warning. */
function wordsLeftInRow(segment: PaneFooterSegment): PaneFooterSegment | null {
  const { notice: _notice, row, variants, ...rest } = segment;
  const left = row ?? (datesPaneData(segment)
    ? { parts: segment.parts.map(plainPart), variants: variants?.map((parts) => parts.map(plainPart)) }
    // A plain-toned note with a notice moves whole; beside a toned word its other parts stay.
    : !segment.parts.some(isToned) ? { parts: [] }
    : { parts: segment.parts.filter((part) => !isToned(part)), variants: variants?.map((parts) => parts.filter((part) => !isToned(part))) });
  if (!partsText(left.parts)) return null;
  const shorter = left.variants?.filter((parts) => partsText(parts));
  return { ...rest, parts: left.parts, ...(shorter?.length ? { variants: shorter } : {}) };
}

const plainPart = (part: PaneFooterPart): PaneFooterPart => (isToned(part) ? { ...part, tone: "muted" } : part);

/**
 * Folds a footer's warnings into its one ⚠, after everything else in the row, whatever registered them: every
 * segment with words in the warning or negative tone or with a `notice`, and the notes of every
 * `usePaneNoticeFooter`. The row is for where the data stands and what the keys do; the ⚠ opens what is wrong with it.
 * Words stay only for an `inWords` reason, for the delay clock, and for the part of a sentence that asks the reader to
 * sign in or upgrade (`planPrompt`). What says how to read the pane, a segment without a toned word, comes after the
 * warnings and leaves the ⚠ muted.
 */
function foldPaneWarnings(info: PaneFooterSegment[], paneAbout?: string): PaneFooterSegment[] {
  const row: PaneFooterSegment[] = [];
  const folded: FoldedNote[] = [];
  const titles = new Set<string>();
  // One failure can reach the footer as a status and as a notice: it is said once, in the fuller sentence of the two.
  // Two sentences that only share their short words (`stale`) are two warnings.
  const sentenceAt = new Map<string, number>();
  const wordsAt = new Map<string, number>();
  const add = (text: string, words: string, { warns, about = paneAbout, state = false, dates = false }: FoldedAs) => {
    if (!text.trim()) return;
    const sentence = statusWords(text);
    const short = statusWords(words || text);
    const place = sentenceAt.get(sentence) ?? wordsAt.get(sentence) ?? sentenceAt.get(short) ?? folded.length;
    sentenceAt.set(sentence, place);
    wordsAt.set(short, place);
    const known = folded[place];
    folded[place] = {
      text: known && known.text.length >= text.length ? known.text : text,
      warns: warns || !!known?.warns,
      state: state || !!known?.state,
      dates: dates || !!known?.dates,
      about: new Set([...known?.about ?? [], about]),
    };
  };
  // A question is asked in the row once, by the pane's own segment where there is one. What the row does not say in
  // full stays behind the icon, so none is lost.
  const asked = new Set<PlanPrompt["reason"]>();
  const saidInRow = new Set<string>();
  const say = (segment: PaneFooterSegment) => {
    row.push(segment);
    saidInRow.add(statusWords(partsText(segment.parts)));
  };
  for (const segment of info) {
    if (segment.icon) continue;
    const words = partsText(keepsWords(segment) ? segment.parts : segment.parts.filter(isToned));
    const prompt = planPrompt(withoutCode(words));
    if (prompt || (keepsWords(segment) && planRequired(words))) asked.add(prompt?.reason ?? "plan");
    if (prompt || keepsWords(segment)) saidInRow.add(statusWords(keepsWords(segment) ? words : prompt!.text));
  }
  const ask = ({ reason }: PlanPrompt, segment: PaneFooterSegment) => {
    if (asked.has(reason)) return;
    asked.add(reason);
    say({ ...segment, inWords: reason });
  };
  for (const segment of info) {
    if (segment.icon === "warning") {
      titles.add(!segment.label || segment.label === t(PANE_WARNINGS_TITLE) ? "" : segment.label);
      for (const note of segment.notes ?? [segment.title ?? segment.label ?? partsText(segment.parts)]) {
        const text = warningSentence(note);
        const prompt = planPrompt(text);
        if (prompt) {
          const short = prompt.reason === "plan" && segment.row || { parts: [{ text: prompt.text, tone: "warning" as const }] };
          ask(prompt, { id: `${segment.id}:prompt`, ...short });
          if (saidInRow.has(statusWords(text))) continue;
        }
        add(text, note, {
          warns: prompt ? prompt.reason === "act-now" : segment.parts.some(isToned) && !segment.explains?.includes(note),
          about: segment.about,
          state: segment.states?.includes(note),
        });
      }
      continue;
    }
    const { notice } = segment;
    const toned = segment.parts.filter(isToned);
    if (keepsWords(segment) || (!notice && (segment.icon || toned.length === 0))) {
      row.push(segment);
      continue;
    }
    const words = withoutCode(partsText(notice && toned.length === 0 ? segment.parts : toned));
    const own = planPrompt(words);
    const prompt = own ?? (notice ? planPrompt(notice) : null);
    const left = wordsLeftInRow(segment);
    if (own) {
      // A segment's own prompt always stays: whole when it is all the segment says, else its asking part.
      const { notice: _notice, row: _row, variants, ...rest } = segment;
      const whole = own.text === words;
      say({ ...rest, ...(whole && variants ? { variants } : {}), inWords: own.reason,
        parts: [...(left?.parts ?? []), { text: own.text, tone: (toned[0] ?? segment.parts[0])?.tone }] });
      if (whole && !(notice && !statusWords(warningSentence(notice)).includes(statusWords(words)))) continue;
    } else if (prompt) ask(prompt, { id: segment.id, parts: [...(left?.parts ?? []), { text: prompt.text, tone: "warning" }] });
    titles.add("");
    add(notice ? warningSentence(notice) : (datesPaneData(segment)
      ? tf("This pane's data is out of date: {date}.", { date: words })
      : warningSentence(segment.title ?? words)), words, {
      warns: prompt ? prompt.reason === "act-now" : !!segment.warns || toned.length > 0,
      about: segment.about,
      state: !segment.standing,
      dates: segment.savedCopyAt != null || segment.id === "error",
    });
    if (left && !row.some(({ id }) => id === segment.id)) row.push(left);
  }
  if (folded.length === 0) return row.length === info.length && row.every((segment, index) => segment === info[index]) ? info : row;
  // A failed refresh says that the data is old; a copy still being refreshed is no warning, so it does not stand in for one.
  const bare = folded.findIndex(({ text }) => text === t(BARE_STALE));
  if (bare >= 0 && folded.some(({ dates, warns }, index) => index !== bare && dates && warns)) folded.splice(bare, 1);
  // A row that ended on a warning with a shorter form took its short words before it dropped any: it still does.
  const last = row.at(-1);
  const shortens = info.findLast((segment) => segment.variants?.length);
  if (last && !last.variants?.length && shortens && !row.some((segment) => segment.id === shortens.id)) {
    row[row.length - 1] = { ...last, variants: [last.parts] };
  }
  const warnings = folded.filter(({ warns }) => warns);
  const explains = folded.filter(({ warns }) => !warns).map(({ text }) => text);
  const [title] = titles;
  return [...row, {
    id: PANE_WARNINGS_ID,
    icon: "warning",
    notes: [...warnings.map(({ text }) => text), ...explains],
    ...(explains.length ? { explains } : {}),
    warnings: warnings.flatMap(({ text, about, state }) => [...about].map((of): PaneWarning => ({
      text, ...(of ? { about: of } : {}), ...(state ? { state } : {}) }))),
    label: titles.size === 1 && title ? title : warnings.length ? t(PANE_WARNINGS_TITLE) : tc("footer:", "Notes"),
    shortcut: "!",
    parts: [{ text: "⚠", tone: warnings.length ? "warning" : "muted" }],
  }];
}

interface FoldedAs {
  warns: boolean;
  about?: string;
  state?: boolean;
  /** Says that the data is old because a refresh failed, or that it did not load. */
  dates?: boolean;
}

interface FoldedNote extends Required<Omit<FoldedAs, "about">> {
  text: string;
  about: ReadonlySet<string | undefined>;
}

/** What is wrong with the pane, of all its ⚠ holds: the part that is read or unread, and lights the icon. */
export function paneWarnings(segment: Pick<PaneFooterSegment, "notes" | "explains" | "warnings"> | null | undefined): readonly PaneWarning[] {
  return segment?.warnings ?? (segment?.notes ?? []).filter((note) => !segment?.explains?.includes(note)).map((text) => ({ text }));
}

/** Desktop and web: the delay clock of a pane's title bar, the one a press upgrades where a pane has several. */
export function paneDelayClock(footer: CombinedPaneFooter | null | undefined): PaneFooterSegment | null {
  const clocks = footer?.info.filter((segment) => segment.icon === "clock") ?? [];
  return clocks.find((segment) => segment.onPress && !segment.disabled) ?? clocks[0] ?? null;
}

/** True when the footer's row has an enabled hint or non-progress info segment (progress alone never adds a row). */
export function hasPaneFooterContent(footer: CombinedPaneFooter | null | undefined, nativePaneChrome: boolean | undefined): boolean {
  if (!footer) return false;
  return paneFooterRow(footer, nativePaneChrome).info.some((segment) => !segment.progress) || footer.hints.some((hint) => !hint.disabled);
}

export function combinePaneFooterRegistrations(registrations: Map<string, PaneFooterRegistration>): CombinedPaneFooter {
  if (registrations.size === 0) return EMPTY_FOOTER;

  const ordered = Array.from(registrations.entries()).sort(([idA, a], [idB, b]) => {
    const orderDelta = (a.order ?? 0) - (b.order ?? 0);
    return orderDelta || idA.localeCompare(idB);
  });

  const info: PaneFooterSegment[] = [];
  const hints: PaneHint[] = [];
  const menu: ContextMenuItem[] = [];
  const keys: PaneHint[] = [];
  for (const [id, registration] of ordered) {
    if (registration.info) info.push(...registration.info.filter(drawn));
    if (registration.hints) hints.push(...registration.hints);
    if (registration.keys) keys.push(...registration.keys);
    if (registration.menu?.length) {
      if (menu.length > 0) menu.push({ type: "divider", id: `${id}:divider` });
      menu.push(...registration.menu);
    }
  }

  // A key a pane holds but has turned off does nothing, so it takes nothing.
  const taken = new Set([...hints, ...keys].flatMap((hint) => hint.yieldsKey || hint.disabled ? [] : [hint.key]));
  const yielded = hints.filter((hint) => hint.yieldsKey && taken.has(hint.key));
  if (yielded.length > 0) {
    if (menu.length > 0) menu.push({ type: "divider", id: "yielded-hints:divider" });
    for (const hint of yielded) {
      const onPress = hint.onPress;
      if (!hint.disabled && onPress) menu.push({ id: `pane-hint:${hint.id}`, label: paneHintTitle(hint), onSelect: () => onPress() });
    }
  }
  const said = new Set(ordered.flatMap(([, registration]) => (registration.said ?? []).map(statusWords)));
  const told = said.size > 0 ? info.flatMap((segment): PaneFooterSegment[] => {
    if (said.has(statusWords(partsText(segment.parts))) || (segment.notice && said.has(statusWords(segment.notice)))) return [];
    const notes = segment.notes?.filter((note) => !said.has(statusWords(note)));
    if (!notes || notes.length === segment.notes!.length) return [segment];
    return notes.length ? [{ ...segment, notes }] : [];
  }) : info;
  const kept = yielded.length > 0 ? hints.filter((hint) => !yielded.includes(hint)) : hints;
  const shown = kept.some((hint) => !hint.besideOthers && !hint.disabled) ? kept : kept.filter((hint) => !hint.besideOthers);

  if (told.length === 0 && shown.length === 0 && menu.length === 0 && keys.length === 0) return EMPTY_FOOTER;
  const pictureInfo = distinctSegments(savedCopyFirst(told.map(readableFailure)));
  const folded = foldPaneWarnings(pictureInfo, ordered.find(([, registration]) => registration.about)?.[1].about);
  return { info: folded, ...(folded === pictureInfo ? {} : { pictureInfo }), hints: shown, menu, keys };
}

/**
 * Two parts of a pane can say the same thing under the same id. The row is keyed by id, and a repeated key leaves
 * the second `loading` on screen after both have loaded: progress is said once, anything else keeps an id of its own.
 */
function distinctSegments(info: PaneFooterSegment[]): PaneFooterSegment[] {
  const seen = new Map<string, number>();
  const next = info.flatMap((segment) => {
    const count = seen.get(segment.id) ?? 0;
    seen.set(segment.id, count + 1);
    if (!count) return [segment];
    return segment.progress ? [] : [{ ...segment, id: `${segment.id}:${count + 1}` }];
  });
  return seen.size === info.length ? info : next;
}

/** A failure's words alone, so a body's sentence and a footer's clause of the same one read as equal, whichever of them is already in Chinese. */
const statusWords = (text: string) => localizedUiError(readableStatus(text).trim()).replace(/[.。]$/, "").toLowerCase();

/** Skips `age` segments and blank text-only segments so empty separators are never drawn. */
function drawn(segment: PaneFooterSegment): boolean {
  return !segment.age && (!!segment.icon || segment.parts.some((part) => part.text.trim() !== ""));
}

/** Expands raw error reason codes in warning/negative parts only, and writes any ISO day day first, as every date in a pane. */
function readableFailure(segment: PaneFooterSegment): PaneFooterSegment {
  const read = (parts: PaneFooterPart[]) => {
    let changed = false;
    const next = parts.map((part) => {
      const readable = isToned(part) ? readableStatus(part.text) : part.text;
      const text = formatDaysInText(segment.id === "error" || segment.progress ? t(readable) : readable);
      if (text === part.text) return part;
      changed = true;
      return { ...part, text };
    });
    return changed ? next : parts;
  };
  const parts = read(segment.parts);
  const variants = segment.variants?.map(read);
  const same = parts === segment.parts && (variants ?? []).every((variant, index) => variant === segment.variants![index]);
  return same ? segment : { ...segment, parts, ...(variants ? { variants } : {}) };
}

/** Deduplicates saved-copy segments to the oldest one and places it first: a copy whose refresh failed before one still refreshing. */
function savedCopyFirst(info: PaneFooterSegment[]): PaneFooterSegment[] {
  const copies = info.filter((segment) => segment.savedCopyAt != null);
  if (copies.length === 0) return info;
  const failed = copies.filter((segment) => segment.parts.some(isToned));
  const oldest = (failed.length ? failed : copies).reduce((first, segment) => segment.savedCopyAt! < first.savedCopyAt! ? segment : first);
  return [oldest, ...info.filter((segment) => segment.savedCopyAt == null)];
}

function sameFooterParts(left: PaneFooterPart[], right: PaneFooterPart[]): boolean {
  return left.length === right.length && left.every((part, index) => {
    const other = right[index];
    return !!other
      && part.text === other.text
      && part.tone === other.tone
      && part.color === other.color
      && part.bold === other.bold;
  });
}

const sameTexts = (left: readonly string[] = [], right: readonly string[] = []) => (
  left.length === right.length && left.every((text, index) => text === right[index])
);

function sameWording(left: PaneFooterSegment["row"], right: PaneFooterSegment["row"]): boolean {
  if (!left || !right) return left === right;
  return sameFooterParts(left.parts, right.parts)
    && (left.variants?.length ?? 0) === (right.variants?.length ?? 0)
    && (left.variants ?? []).every((variant, index) => sameFooterParts(variant, right.variants![index]!));
}

function sameMenuItems(left: ContextMenuItem[], right: ContextMenuItem[]): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index]!;
    if (item.type === "divider" || other.type === "divider") return item.type === other.type;
    return item.id === other.id
      && item.label === other.label
      && item.checked === other.checked
      && item.enabled === other.enabled
      && item.hidden === other.hidden
      && item.accelerator === other.accelerator
      && !!item.submenu === !!other.submenu
      && (!item.submenu || sameMenuItems(item.submenu, other.submenu ?? []));
  });
}

export function samePaneFooterRegistration(
  left: PaneFooterRegistration | null,
  right: PaneFooterRegistration | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftInfo = left.info ?? [];
  const rightInfo = right.info ?? [];
  const leftHints = left.hints ?? [];
  const rightHints = right.hints ?? [];
  const leftKeys = left.keys ?? [];
  const rightKeys = right.keys ?? [];
  return (left.order ?? 0) === (right.order ?? 0)
    && (left.said ?? []).join("\n") === (right.said ?? []).join("\n")
    && left.about === right.about
    && sameMenuItems(left.menu ?? [], right.menu ?? [])
    && leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key.id === rightKeys[index]!.id && key.key === rightKeys[index]!.key && key.disabled === rightKeys[index]!.disabled && key.navigationAction === rightKeys[index]!.navigationAction)
    && leftInfo.length === rightInfo.length
    && leftHints.length === rightHints.length
    && leftInfo.every((segment, index) => {
      const other = rightInfo[index];
      return !!other
        && segment.id === other.id
        && segment.icon === other.icon
        && segment.label === other.label
        && segment.title === other.title
        && segment.shortcut === other.shortcut
        && !!segment.onPress === !!other.onPress
        && segment.disabled === other.disabled
        && segment.savedCopyAt === other.savedCopyAt
        && segment.notice === other.notice
        && !!segment.warns === !!other.warns
        && segment.about === other.about
        && !!segment.standing === !!other.standing
        && segment.inWords === other.inWords
        && segment.age === other.age
        && !!segment.capture === !!other.capture && !!segment.holdsPlace === !!other.holdsPlace
        && sameTexts(segment.notes, other.notes)
        && sameTexts(segment.captureNotes, other.captureNotes)
        && sameTexts(segment.explains, other.explains)
        && sameTexts(segment.states, other.states)
        && sameWording(segment, other)
        && sameWording(segment.row, other.row);
    })
    && leftHints.every((hint, index) => {
      const other = rightHints[index];
      return !!other
        && hint.id === other.id
        && hint.key === other.key
        && hint.navigationAction === other.navigationAction
        && hint.label === other.label
        && hint.title === other.title
        && hint.words === other.words
        && !!hint.onPress === !!other.onPress
        && hint.disabled === other.disabled;
    });
}
