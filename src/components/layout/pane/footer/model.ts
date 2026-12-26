import type { ContextMenuItem } from "../../../../types/context-menu";
import type { NavigationAction } from "../../../../app/keybindings/navigation";
import { t, tf } from "../../../../i18n";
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
}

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

/** Warning segment for offline/fallback cached data (`saved copy from 14:37 SGT`). */
export function savedCopyFooterSegment(id: string, savedAt: number, now = Date.now(), refreshing = false): PaneFooterSegment {
  const text = `${t("saved copy from")} ${footerTimeText(savedAt, now)}`;
  return {
    id,
    quoteStatus: true,
    savedCopyAt: savedAt,
    title: refreshing ? text : `${t("Couldn't refresh")}: ${text}`,
    parts: [{ text, tone: "warning" }],
    variants: [[{ text: t("saved copy"), tone: "warning" }]],
  };
}

/** Returns a single saved-copy segment for the oldest valid timestamp in `savedAts`. */
export function savedCopyFooterInfo(savedAts: readonly (number | null | undefined)[], id = "saved-copy"): PaneFooterSegment[] {
  const times = savedAts.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  return times.length > 0 ? [savedCopyFooterSegment(id, Math.min(...times))] : [];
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
  literal?: boolean;
  text: string;
  tone?: "label" | "value" | "muted" | "positive" | "negative" | "warning";
  color?: string;
  bold?: boolean;
}

export interface PaneHint {
  id: string;
  key: string;
  /** Localized keycap text. Keyboard matching and remote actions use the original key. */
  displayKey?: string;
  /** Existing action label used by the semantic tree when the visible words differ. */
  remoteLabel?: string;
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
  info: PaneFooterSegment[];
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
  width(hint: Pick<PaneHint, "key" | "displayKey" | "label" | "title" | "id">): number;
  gap: number;
}

export function terminalHintMetrics(keyLabel: PaneHintKeyLabel = KEY_AS_WRITTEN): PaneHintMetrics {
  return { width: (hint) => getShortcutHintWidth(hint.displayKey ?? keyLabel(hint.key), hint.label), gap: HINT_GAP };
}

/** Desktop/web hint metrics for the current cell width (text scales with `cellPx`, gap does not). */
export function desktopHintMetrics(cellPx: number): PaneHintMetrics {
  return {
    width: (hint) => keyHintCells(hint.displayKey ?? keycapText(hint.key), keyHintWords(hint), cellPx),
    gap: KEY_HINT_GAP_PX / cellPx,
  };
}

const TERMINAL_HINT_METRICS = terminalHintMetrics();

/** Cells `hints` take side by side, rounded up to a whole cell. */
export function totalHintsWidth(hints: readonly Pick<PaneHint, "key" | "displayKey" | "label" | "title" | "id">[], metrics: PaneHintMetrics = TERMINAL_HINT_METRICS): number {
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
  const warning = footer.info.some((segment) => segment.icon === "warning"
    || segment.parts.some((part) => part.tone === "warning" || part.tone === "negative"));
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
  const infoFloor = Math.min(width, wholeStatus ? status : Math.max(iconReserve, textFloor));
  const hintBudget = Math.max(0, width - infoFloor - (infoFloor > 0 && hints.length > 0 ? HINT_GAP : 0));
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

/** A warning in fewer cells than this says less than its icon does. */
const WARNING_WORDS_MIN = 14;

/**
 * A warning with nothing written beside it is read out in the row, in the room its hints leave: a lone ⚠
 * only says that something is off. Its press still opens every warning whole. Beside other words it comes
 * after them: before them it read as their mark, a plain date as something wrong.
 */
export function withWarningWords(info: PaneFooterSegment[], width = Number.POSITIVE_INFINITY): PaneFooterSegment[] {
  const warning = info.find((segment) => segment.icon === "warning" && segment.notes?.length);
  if (!warning) return info;
  if (info.some((segment) => !segment.icon)) return [...info.filter((segment) => segment !== warning), warning];
  const room = width - infoTextWidth(info) - 1;
  const [notice] = warning.notes!;
  const text = displayWidth(notice!) <= room ? notice! : cutAtWord(notice!, room);
  if (!text || room < WARNING_WORDS_MIN) return info;
  const at = info.indexOf(warning) + 1;
  return [...info.slice(0, at), { id: `${warning.id}:words`, title: warning.title, parts: [{ text, tone: "muted" }] }, ...info.slice(at)];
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
    if (said.has(statusWords(segment.parts.map((part) => part.text).join(" ")))) return [];
    const notes = segment.notes?.filter((note) => !said.has(statusWords(note)));
    if (!notes || notes.length === segment.notes!.length) return [segment];
    return notes.length ? [{ ...segment, notes }] : [];
  }) : info;
  const kept = yielded.length > 0 ? hints.filter((hint) => !yielded.includes(hint)) : hints;
  const shown = kept.some((hint) => !hint.besideOthers && !hint.disabled) ? kept : kept.filter((hint) => !hint.besideOthers);

  if (told.length === 0 && shown.length === 0 && menu.length === 0 && keys.length === 0) return EMPTY_FOOTER;
  return { info: distinctSegments(savedCopyFirst(told.map(readableFailure))), hints: shown, menu, keys };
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

const failureTone = (part: PaneFooterPart) => part.tone === "warning" || part.tone === "negative";

/** Expands raw error reason codes in warning/negative parts only, and writes any ISO day day first, as every date in a pane. */
function readableFailure(segment: PaneFooterSegment): PaneFooterSegment {
  const read = (parts: PaneFooterPart[]) => {
    let changed = false;
    const next = parts.map((part) => {
      if (part.literal) return part;
      const readable = failureTone(part) ? readableStatus(part.text) : part.text;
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

/** Deduplicates saved-copy segments to the oldest timestamp and places it first. */
function savedCopyFirst(info: PaneFooterSegment[]): PaneFooterSegment[] {
  let oldest: PaneFooterSegment | undefined;
  for (const segment of info) {
    if (segment.savedCopyAt != null && (oldest?.savedCopyAt == null || segment.savedCopyAt < oldest.savedCopyAt)) oldest = segment;
  }
  return oldest ? [oldest, ...info.filter((segment) => segment.savedCopyAt == null)] : info;
}

function sameFooterParts(left: PaneFooterPart[], right: PaneFooterPart[]): boolean {
  return left.length === right.length && left.every((part, index) => {
    const other = right[index];
    return !!other
      && part.text === other.text
      && part.literal === other.literal
      && part.tone === other.tone
      && part.color === other.color
      && part.bold === other.bold;
  });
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
        && segment.age === other.age
        && !!segment.capture === !!other.capture && !!segment.holdsPlace === !!other.holdsPlace
        // The icon reads the same whatever its notes say; a picture of the pane prints them.
        && (segment.notes ?? []).length === (other.notes ?? []).length
        && (segment.notes ?? []).every((note, noteIndex) => note === other.notes![noteIndex])
        && sameFooterParts(segment.parts, other.parts)
        && (segment.variants?.length ?? 0) === (other.variants?.length ?? 0)
        && (segment.variants ?? []).every((variant, variantIndex) => sameFooterParts(variant, other.variants![variantIndex]!));
    })
    && leftHints.every((hint, index) => {
      const other = rightHints[index];
      return !!other
        && hint.id === other.id
        && hint.key === other.key
        && hint.displayKey === other.displayKey
        && hint.remoteLabel === other.remoteLabel
        && hint.navigationAction === other.navigationAction
        && hint.label === other.label
        && hint.title === other.title
        && hint.words === other.words
        && !!hint.onPress === !!other.onPress
        && hint.disabled === other.disabled;
    });
}
