import type { ContextMenuItem } from "../../../../types/context-menu";
import { t, tf } from "../../../../i18n";
import { type CompanyFrom, companyFromLabel } from "../../../../types/company-from";
import { displayWidth } from "../../../../utils/format";
import { readerStampParts } from "../../../../utils/datetime-format";
import { readableStatus } from "../../../../utils/reason-codes";
import { statusLineShortenings, wordCuts } from "../../../../utils/status-line-fit";
import { getShortcutHintWidth } from "../../../ui/shortcut-hint";
import { KEY_HINT_GAP_PX, keycapText, keyHintCells, keyHintTitle, keyHintWords } from "../../../ui/key-hint-words";

export interface PaneFooterRegistration {
  order?: number;
  info?: PaneFooterSegment[];
  hints?: PaneHint[];
  /**
   * Extra entries for the pane menu (the "..." button, `.`), for actions that
   * have no footer key of their own: sort a table, change a filter, close a
   * tab. The menu already lists every hint, so do not repeat those here.
   */
  menu?: ContextMenuItem[];
  /**
   * Keys bound while the pane is focused but not drawn in the footer, for an
   * action that already shows its key where it sits (an empty state's button).
   */
  keys?: PaneHint[];
}

export interface PaneFooterSegment {
  id: string;
  parts: PaneFooterPart[];
  /**
   * Desktop affordance; parts retain the terminal representation. `clock` is
   * data a source delivers late: build it with {@link delayedFooterSegment}.
   */
  icon?: "warning" | "clock";
  /**
   * The segment only dates the pane's data (`as of 2026-10-05`). A `gloomberb
   * shot` whose status line already dates that data leaves it out, so the
   * date is not said twice, and gives it up before its status line is cut.
   * A segment that reads `as of <date>` is one without saying so; set it for
   * a segment worded another way (`holdings 2026-06-30`).
   */
  asOf?: boolean;
  /**
   * The segment only says how current the pane's quotes are (`2026-10-09 ·
   * 15m delayed`), which a `gloom shot` status line says too: a shot whose
   * line states its data's date and delay leaves it out.
   */
  quoteStatus?: boolean;
  /**
   * The segment says what the rows leave out (releases a filter hides), or
   * whose they are (a receipt's company data from its home line), which a
   * picture of the rows cannot: a `gloom shot` keeps it, as it keeps a
   * warning.
   */
  capture?: boolean;
  /**
   * The pane's figures cannot be read without the segment: the session OMON's
   * open interest counts are from. A row too narrow shortens it to its last
   * variant and leaves out the segments around it first, as it does beside a
   * warning, so it never goes while those figures show.
   */
  holdsPlace?: boolean;
  /**
   * The notes behind a warning icon (usePaneNoticeFooter), each in full. The
   * icon opens them in the app. A picture of the pane instead wraps the
   * first note in full and says how many more there are.
   */
  notes?: readonly string[];
  /**
   * The segment only says how long ago the pane's data loaded (`5m ago`,
   * `fetched just now`). A footer does not draw it: a date dates the data
   * when it is not today's, and a stale warning says when it is too old
   * (docs/pane-conventions.md, "What a footer says").
   */
  age?: boolean;
  /**
   * The segment only says work is in progress (`loading`, `refreshing`,
   * `loading more`). It shows in a row the rest of the footer keeps and never
   * adds one ({@link hasPaneFooterContent}): on the desktop and the web, where
   * an empty footer takes no row, a refresh would otherwise add the row and
   * take it away again, moving the pane body each time.
   */
  progress?: boolean;
  /**
   * When the copy the pane shows was saved, on the saved-copy segment
   * ({@link savedCopyFooterSegment}). The footer draws that segment first,
   * wherever a pane registers it, and once: the oldest when several parts of
   * the pane show a saved copy.
   */
  savedCopyAt?: number;
  /**
   * Shorter forms of `parts`, longest first. When the row is too narrow for
   * `parts` beside the hints, it shows the first that fits, or the last, and
   * keeps the full text as the segment's title.
   */
  variants?: PaneFooterPart[][];
  label?: string;
  title?: string;
  shortcut?: string;
  onPress?: () => void;
  disabled?: boolean;
}

/** The terminal's mark for data that arrives late, as quote ages carry it (`◷15s`). */
const DELAYED_FOOTER_GLYPH = "◷";

/**
 * The footer's one form for data a source delivers late: a yellow clock with
 * `detail` in its tooltip on the desktop and the web, and the clock with the
 * delay (`◷15m`) in the terminal, which has no tooltip, so it takes a few
 * cells rather than a phrase. The clock alone keeps the delay from repeating
 * in every pane: the status bar's delayed note spells out the account's
 * (`◷ 15m delayed`). `onPress` makes it a button, such as an upgrade.
 */
export function delayedFooterSegment({
  id,
  detail,
  delay,
  onPress,
  quoteStatus,
  showLabel,
}: {
  id: string;
  /** What is late and by how much, in words: the tooltip and the accessible name. */
  detail: string;
  /** How late, when known (`15m`, `12h`); the terminal draws it after the clock. */
  delay?: string;
  onPress?: () => void;
  quoteStatus?: boolean;
  showLabel?: boolean;
}): PaneFooterSegment {
  return {
    id,
    ...(showLabel ? {} : { icon: "clock" }),
    label: detail,
    title: detail,
    parts: [{ text: showLabel ? detail : `${DELAYED_FOOTER_GLYPH}${delay ?? ""}`, tone: "warning" }],
    ...(onPress ? { onPress } : {}),
    ...(quoteStatus ? { quoteStatus } : {}),
  };
}

/**
 * When a copy the footer speaks of was read or saved: `14:37` today, with its
 * day (`20 Nov 14:37`) when on another, and its year when in another. On the
 * reader's clock, the zone they set when they set one (readerStampParts).
 */
export function footerTimeText(at: number, now = Date.now()): string {
  const { day, time } = readerStampParts(at, now);
  return day ? `${day} ${time}` : time;
}

/**
 * The footer's one form for data shown from a copy saved earlier because
 * refreshing it failed (offline, a hung or refused proxy): `saved copy from
 * 14:37`, or with its day when saved on another. It says how current the
 * pane's quotes are, so it is a quote status.
 */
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

/**
 * The saved-copy segment of a pane showing several answers (a list and the
 * report it opens): the oldest of the copies among `savedAts` (ms), or no
 * segment when none of them is one.
 */
export function savedCopyFooterInfo(savedAts: readonly (number | null | undefined)[], id = "saved-copy"): PaneFooterSegment[] {
  const times = savedAts.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  return times.length > 0 ? [savedCopyFooterSegment(id, Math.min(...times))] : [];
}

/**
 * The footer's one form for company data a pane shows from another listing
 * of the company: a receipt or a foreign line (SKHY, HY9H in Frankfurt) reads
 * its home line's news, filings or holders, `company data from 000660 KRX`.
 * Null when the data is the listing's own.
 */
export function companyDataFooterSegment(from: CompanyFrom | null | undefined): PaneFooterSegment | null {
  if (!from) return null;
  const listing = companyFromLabel(from);
  const text = tf("company data from {listing}", { listing });
  return {
    id: "company-data",
    title: from.name ? `${text} (${from.name})` : text,
    // A capture of the rows keeps it: the picture cannot say whose they are.
    capture: true,
    parts: [{ text, tone: "muted" }],
    variants: [[{ text: tf("from {listing}", { listing }), tone: "muted" }]],
  };
}

/** A pane whose market data is all delayed, by no one figure: the clock alone, its tooltip saying so. */
export const DELAYED_SEGMENT: PaneFooterSegment = delayedFooterSegment({ id: "delayed", detail: "Delayed market data" });

/** A status that opens with how late its data is: `15m delayed`, `mixed real-time and delayed`, `delayed`. */
const DELAYED_LEAD = /^(\d+[smhd] delayed|mixed real-time and delayed|delayed)(?: · |$)/;

/**
 * A status segment whose text opens with how late its data is (`15m delayed ·
 * as of 14:47 UTC`) as the footer's clock (see {@link delayedFooterSegment})
 * and the rest of its text; any other segment as it is.
 */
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
  /**
   * What the terminal writes after `[key]`: the rest of the word when a letter
   * key starts it (`"dd"`, `[a]dd`), a space and the words when it does not
   * (`" remove"`, `[x] remove`), and the words after any other key (`"pick"`
   * after `Enter`). The desktop and the web show the key in a keycap before
   * the whole words, read from this (keyHintWords).
   */
  label: string;
  /**
   * The action's full name in the pane menu. Defaults to the hint read as one
   * word (`[a]dd` is "Add"); set it when the key is not the first letter, and
   * when the label is a whole word right after a letter key (`[m]re-arm`), so
   * the desktop reads "re-arm", not "mre-arm". An `id` that names the label
   * (`id: "rearm"`) does the same for the desktop.
   */
  title?: string;
  onPress?: (event?: PaneFooterPressEvent) => void;
  disabled?: boolean;
  /**
   * For a hint a shared component adds to whatever pane hosts it, such as a
   * chart's `p` pin: the pane's own hints and keys come first. While another
   * one in the pane takes the same key, this one leaves the footer and is
   * listed in the pane menu without a key.
   */
  yieldsKey?: boolean;
  /**
   * For a hint a shared component adds to every pane that nests it, such as
   * `{}` for a nested strip's views: drawn only beside the pane's own hints.
   * With none, the pane keeps the footer it had (none, or its status alone);
   * the component's `keys` stay bound.
   */
  besideOthers?: boolean;
  /**
   * The surface the hint answers for, as `metadata.scope` on its semantic UI
   * node, like a kit button inside RemoteUiScope: the footer is drawn outside
   * the pane's own tree, so it cannot inherit one.
   */
  remoteScope?: string;
}

export interface CombinedPaneFooter {
  info: PaneFooterSegment[];
  hints: PaneHint[];
  menu: ContextMenuItem[];
  keys: PaneHint[];
}

export const EMPTY_FOOTER: CombinedPaneFooter = { info: [], hints: [], menu: [], keys: [] };

/**
 * Status the hints leave room for, more when it is a warning: a failure must
 * stay readable. A status no longer than the warning's room is kept whole,
 * with the hints that no longer fit under More, so a status word is never cut
 * against them ("Cloud sync d [a]dd event"); a longer one gives way to the hints.
 */
const INFO_FLOOR_CHARS = 10;
const WARNING_FLOOR_CHARS = 24;
const HINT_GAP = 1;

/**
 * What the footer draws between two info segments, muted, as a status draws
 * between its own parts ("Newest story Mon 14:23 · 12h delayed"): two
 * segments side by side never read as one sentence ("company data from PBR ·
 * as of 2026-06-30"). An icon (`⚠[!]`, `◷15m`) is a mark, not a phrase: a
 * column sets it apart.
 */
export const PANE_FOOTER_SEPARATOR = " · ";
const SEPARATOR_WIDTH = displayWidth(PANE_FOOTER_SEPARATOR);

/** Whether the footer draws {@link PANE_FOOTER_SEPARATOR} between two adjacent segments, else a one-column gap. */
export function separatesPaneFooterSegments(before: Pick<PaneFooterSegment, "icon">, after: Pick<PaneFooterSegment, "icon">): boolean {
  return !before.icon && !after.icon;
}

function segmentGapWidth(before: PaneFooterSegment, after: PaneFooterSegment): number {
  return separatesPaneFooterSegments(before, after) ? SEPARATOR_WIDTH : 1;
}

/** A hint's key as the host shows it (useShortcutLabel): `Ctrl+S` is `⌃S` on a Mac. */
type PaneHintKeyLabel = (key: string) => string;

const KEY_AS_WRITTEN: PaneHintKeyLabel = (key) => key;

/** How much room hints take on a host, in cells: each hint, and the gap between two. */
export interface PaneHintMetrics {
  width(hint: Pick<PaneHint, "key" | "label" | "title" | "id">): number;
  gap: number;
}

/** The terminal's hints: `[s]eries`, a column apart. `keyLabel` writes the key as the host shows it. */
export function terminalHintMetrics(keyLabel: PaneHintKeyLabel = KEY_AS_WRITTEN): PaneHintMetrics {
  return { width: (hint) => getShortcutHintWidth(keyLabel(hint.key), hint.label), gap: HINT_GAP };
}

/**
 * The desktop's and the web's hints: a keycap and the whole words (KeyHint),
 * farther apart, on a grid of `cellPx` cells. The text scales with the cell
 * and the spacing does not, so pass the live cell (useUiCapabilities().cellWidthPx).
 */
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

/** A warning, an icon, a pressable segment or one marked `holdsPlace`, which a row too narrow never cuts or leaves out. */
function holdsItsPlace(segment: PaneFooterSegment): boolean {
  return !!segment.icon || !!segment.onPress || !!segment.holdsPlace || segment.parts.some((part) => part.tone === "warning" || part.tone === "negative");
}

/**
 * A trailing status cut mid-word reads as part of the hints beside it ("quote
 * 12h t[x] put"): the last segment that does not fit ends in an ellipsis (a
 * column short of the hints when it ends the row), or is left out when less
 * than half of it would show, until the row fits or only the first `keep`
 * segments are left to give way. One that states a date or a qualifier takes
 * its shorter form instead (statusCut), at any width the date fits. A warning, an icon or a pressable segment
 * holds its place, clipped by the row if it must be; in the terminal
 * (`pastHeld`) the text before it gives way instead (a delay clock after the
 * count it qualifies), where the desktop stops there.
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
    // A status keeps its date and what qualifies it at any width they fit (statusCut); other text shows half or goes.
    const status = statusCut(segment, room);
    const clipped = status !== undefined ? status : room * 2 >= own ? clipSegment(segment, room) : null;
    if (clipped) return [...fitted.slice(0, index), clipped, ...fitted.slice(index + 1)];
    fitted = [...fitted.slice(0, index), ...fitted.slice(index + 1)];
  }
  return fitted;
}

/** A note line: a pane's notes said in words where nothing can open them (a pane picture), not behind its icon. */
function isNoteLine(segment: PaneFooterSegment): boolean {
  return !segment.icon && !!segment.notes?.length;
}

/**
 * The most of a row a note line takes from the status beside it: the rest is
 * the status's, so a capture's status line still says what its data is as of.
 */
const NOTE_LINE_SHARE = 0.6;

/**
 * `text` cut after its last whole word that fits `width` with an ellipsis,
 * never inside a word; a status (`keepSpans`) never inside a date, a time or a
 * qualifier either (`Sun 22…` would drop the month, `not a…` what is not): the
 * cut goes before it then (wordCuts). Empty when not even its first word fits.
 */
function cutAtWord(text: string, width: number, keepSpans = false): string {
  if (displayWidth(text) <= width) return text;
  return wordCuts(text, keepSpans).find((cut) => displayWidth(cut) <= width) ?? "";
}

/**
 * A pane's notes as one line `width` cells wide: the first note whole, or cut
 * after a whole word with an ellipsis, then how many more there are (`+3
 * more`), which the app opens from the footer's ⚠ (`!`). Where not even a
 * word of it fits, the count of notes alone.
 */
export function noteLineParts(notes: readonly string[], width: number): PaneFooterPart[] {
  const [first = "", ...rest] = notes;
  const more = rest.length ? tf("+{count} more", { count: rest.length }) : "";
  const tail: PaneFooterPart[] = more ? [{ text: more, tone: "label" }] : [];
  const room = width - (more ? displayWidth(more) + 1 : 0);
  const shown = cutAtWord(first, room);
  if (shown) return [{ text: shown, tone: "warning" }, ...tail];
  return [{ text: notes.length === 1 ? t("1 note") : tf("{count} notes", { count: notes.length }), tone: "warning" }];
}

/**
 * Each note line in `info` at the room `width` leaves it: what the status
 * beside it does not take, and at least NOTE_LINE_SHARE of the row while its
 * first note needs that much, so a long status line gives way to its shorter
 * forms before the note is cut.
 */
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
 * The info segments as they fit `width`: an `age` (`5m ago`) is left out
 * first, so the source and the date outlast it; then segments with `variants` step down
 * together, one variant at a time, until the row fits or none is left; beside
 * the hints, the trailing status that still does not fit is then cut or left
 * out (trimTrailing). A status after every segment with shorter forms gives
 * way first, before any of them shortens: a pane puts what goes first last
 * (an update time after a note that explains the row in hand). A note line
 * takes the room the rest leaves it (fitNoteLines).
 *
 * With no hints beside it, a pane picture's footer clips the rest, so a
 * frame that fits its own status line sees it overflow; the terminal's (a
 * pane not focused) cuts or leaves out the trailing status as it does beside
 * the hints, so no segment ends mid-word.
 */
export function fitPaneFooterInfo(
  info: PaneFooterSegment[],
  width: number,
  { besideHints = true, terminal = false }: { besideHints?: boolean; terminal?: boolean } = {},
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
    return fitNoteLines(fitPaneFooterInfo(held, width, { besideHints, terminal })
      .map((segment) => notesOf.has(segment.id) ? { ...segment, notes: notesOf.get(segment.id) } : segment), width);
  }
  const [first, ...rest] = info;
  if (first?.savedCopyAt != null && rest.length && infoTextWidth(info) > width && infoTextWidth([first]) <= width) {
    const room = width - infoTextWidth([first]) - PANE_FOOTER_SEPARATOR.length;
    const remainder = room > 0 ? fitPaneFooterInfo(rest, room, { besideHints, terminal }) : [];
    return infoTextWidth(remainder) <= room ? [first, ...remainder] : [first];
  }
  if (!besideHints && !terminal) return stepDownTogether(info, width);
  const lastWithVariants = info.findLastIndex((segment) => (segment.variants?.length ?? 0) > 0);
  if (lastWithVariants >= 0 && lastWithVariants < info.length - 1 && infoTextWidth(info) > width) {
    const trimmed = trimTrailing(info, width, lastWithVariants + 1, terminal);
    if (infoTextWidth(trimmed) <= width) return trimmed;
  }
  const fitted = shortenKeptStatus(trimTrailing(stepDownTogether(info, width), width, 1, terminal), width);
  return terminal ? endOnWholeWord(fitted, width) : fitted;
}

/**
 * A terminal row still narrower than what holds its place in it ends the text that gives way (the last, as the row
 * draws it) after a whole word behind an ellipsis, its full text kept as its title. The row's own clip ended a
 * warning mid-sentence with nothing to say more followed: `30 Sep holders not` of "30 Sep holders not indexed yet
 * (13Fs due 16 Nov); showing 30 Jun". Left whole when not even its first word fits; the desktop's row draws its own.
 */
function endOnWholeWord(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  if (infoTextWidth(info) <= width) return info;
  const index = info.findLastIndex((segment) => !segment.icon);
  if (index < 0) return info;
  const segment = info[index]!;
  const cut = clipSegment(segment, width - (infoTextWidth(info) - infoTextWidth([segment])));
  return cut ? [...info.slice(0, index), cut, ...info.slice(index + 1)] : info;
}

/**
 * A row still too wide once the rest gave way, its first text segment kept: a status there takes its shorter form
 * (statusCut), so the row never clips it mid-date (`IMF PortWatch · Sun 2`).
 */
function shortenKeptStatus(info: PaneFooterSegment[], width: number): PaneFooterSegment[] {
  if (infoTextWidth(info) <= width) return info;
  const index = info.findIndex((segment) => !holdsItsPlace(segment));
  if (index < 0) return info;
  const segment = info[index]!;
  const room = width - (infoTextWidth(info) - infoTextWidth([segment])) - (index === info.length - 1 ? 1 : 0);
  const cut = statusCut(segment, room);
  return cut ? [...info.slice(0, index), cut, ...info.slice(index + 1)] : info;
}

/** Whether two parts are drawn alike. */
const sameStyle = (a: PaneFooterPart, b: PaneFooterPart) => a.tone === b.tone && a.color === b.color && a.bold === b.bold;

/**
 * The parts of `segment` that draw `text`, a shorter form of its text: one part where all are drawn alike, else the
 * parts under `text` where it is a stretch of the segment's text. Null where neither holds.
 */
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
 * A status cut to `width` (statusLineShortenings): its date and what qualifies it stay whole, and what names the date
 * goes before them, never the date (`Sun 22 Nov` for `IMF PortWatch · Sun 22 Nov`, not `IMF PortWatch…`). Undefined
 * for a segment with no such shorter form (one that states no date, time or qualifier, or a hint like `3 not shown`
 * whose only cut would leave a stub, `3…`) or whose parts cannot draw it, which is cut as other text is (clipSegment):
 * half of it or none. Null for a status none of whose forms fit.
 */
function statusCut(segment: PaneFooterSegment, width: number): PaneFooterSegment | null | undefined {
  const full = segment.parts.map((part) => part.text).join(" ");
  const forms = statusLineShortenings(full);
  // A hint whose only kept words leave no shorter form (`3 not shown`) is cut as any text is: half of it, or none.
  if (forms.length === 0) return undefined;
  const form = forms.find((text) => displayWidth(text) <= width);
  if (!form) return null;
  const parts = partsDrawing(segment, form);
  return parts ? { ...segment, title: segment.title ?? full, parts } : undefined;
}

/**
 * A segment cut after its last whole word that fits `width`, behind an
 * ellipsis, each part keeping its tone; the full text stays as its title.
 * Null when not even its first word fits: a word is never cut.
 */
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
  /** The terminal's row (layoutPaneFooterHintRow); the desktop's leaves it out. */
  terminal?: boolean;
  /** What the terminal draws besides the status's own text (`[!]` after an icon). */
  keysWidth?: number;
}

/**
 * Hints that fit this footer row, and the rest, which a More control owns.
 * The status gives way to the hints down to its floor (INFO_FLOOR_CHARS,
 * WARNING_FLOOR_CHARS, or `iconReserve`, the cells its icons take). In the
 * terminal the status is kept whole while the first hint and More still fit
 * beside it, hints going under More from the right first, and the status and
 * the hints keep a column between them, so they never read as one
 * ("777 matchesU◷1[m]etric").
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
 * Whether the footer has anything to draw a row for: a segment that is not
 * only progress (`loading`, {@link PaneFooterSegment.progress}), or a hint.
 * Progress shows in a row something else keeps, so loading or refreshing data
 * already on screen never adds or removes the row.
 */
export function hasPaneFooterContent(footer?: CombinedPaneFooter | null): boolean {
  if (!footer) return false;
  return footer.info.some((segment) => !segment.progress) || footer.hints.some((hint) => !hint.disabled);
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
  const kept = yielded.length > 0 ? hints.filter((hint) => !yielded.includes(hint)) : hints;
  const shown = kept.some((hint) => !hint.besideOthers && !hint.disabled) ? kept : kept.filter((hint) => !hint.besideOthers);

  if (info.length === 0 && shown.length === 0 && menu.length === 0 && keys.length === 0) return EMPTY_FOOTER;
  return { info: savedCopyFirst(info.map(readableFailure)), hints: shown, menu, keys };
}

/**
 * Whether the footer draws a segment: not one with nothing to say (the source
 * line of today's Gloom Cloud data), so no separator stands alone, and not how
 * long ago the data loaded (`age`).
 */
function drawn(segment: PaneFooterSegment): boolean {
  return !segment.age && (!!segment.icon || segment.parts.some((part) => part.text.trim() !== ""));
}

const failureTone = (part: PaneFooterPart) => part.tone === "warning" || part.tone === "negative";

/**
 * A failure a pane put in its footer itself, in words: a bare reason code
 * (UPSTREAM_ERROR) reads as what happened, as `loadingErrorFooterInfo` says
 * it. Only warning and negative parts, so a symbol shown as data stays.
 */
function readableFailure(segment: PaneFooterSegment): PaneFooterSegment {
  const read = (parts: PaneFooterPart[]) => {
    let changed = false;
    const next = parts.map((part) => {
      const text = failureTone(part) ? readableStatus(part.text) : part.text;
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

/**
 * The saved-copy segment in its one place: first, so it reads the same in
 * every pane and is the last a narrow row cuts, and once, the oldest copy,
 * when a list and the report it opens each register one.
 */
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
    && sameMenuItems(left.menu ?? [], right.menu ?? [])
    && leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key.id === rightKeys[index]!.id && key.key === rightKeys[index]!.key && key.disabled === rightKeys[index]!.disabled)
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
        && hint.label === other.label
        && hint.title === other.title
        && !!hint.onPress === !!other.onPress
        && hint.disabled === other.disabled;
    });
}
