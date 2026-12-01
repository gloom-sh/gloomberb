/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { FloatingPaneWrapper } from "../../../components/layout/floating-pane";
import { CaptureDatesDataContext, PaneCaptureContext } from "../../../components/layout/pane/capture-status";
import { PaneFooterProvider, datesPaneData, hasPaneFooterContent, type PaneFooterSegment } from "../../../components/layout/pane/footer";
import { noteLineParts } from "../../../components/layout/pane/footer/model";
import { resolvePaneBodyFrame } from "../../../components/layout/pane/sizing";
import { Prose } from "../../../components/ui/prose";
import { bottomEdgeCuts } from "../../../cli/scroll-truncation";
import { statusLineCuts } from "../../../utils/status-line-fit";
import { wrapTextLines } from "../../../utils/text-wrap";
import { useThemeColors } from "../../../theme/theme-context";

/**
 * The most lines a capture's notes take above its status line: a long one (an EV bridge) must not crowd the body out.
 * The second gives way when that shows the body's last line or chart whole (fitShotNotes).
 */
const CAPTURE_NOTE_LINES = 2;

/**
 * A capture's notes in at most `lines` lines of `width` cells: the first note whole where it fits them, else cut
 * after a whole word, then how many more there are (`+2 more`), as the footer's note line says them.
 */
function captureNoteText(notes: readonly string[], width: number, lines: number): string {
  const text = (room: number) => noteLineParts(notes, room).map((part) => part.text).join(" ");
  const fits = (line: string) => wrapTextLines(line, width).length <= lines;
  const whole = text(Number.POSITIVE_INFINITY);
  if (fits(whole)) return whole;
  for (let room = width * lines; room > 0; room -= 1) {
    const cut = text(room);
    if (fits(cut)) return cut;
  }
  return text(0);
}

/**
 * Gives the body the notes' second line when that line is all that cuts the body's last line or chart (a research
 * tab's last line under a two-line EV note): those then show whole. Kept at two lines when one more row would not
 * make them whole, or when nothing is cut. `setLines` draws the notes in that many lines and resolves once drawn.
 */
async function fitShotNotes(wraps: boolean, setLines: (lines: number) => Promise<void>): Promise<void> {
  if (!wraps) return;
  const root = document.getElementById("root") ?? document.body;
  const cut = bottomEdgeCuts(root).map((entry) => entry.element);
  if (cut.length === 0) return;
  await setLines(1);
  const still = new Set(bottomEdgeCuts(root).map((entry) => entry.element));
  if (cut.some((element) => still.has(element))) await setLines(CAPTURE_NOTE_LINES);
}

/** What a capture's status line dates (`CaptureStatusLine`): the pane's own data, the quotes on screen, or neither. */
type ShotLineDates = "data" | "quotes" | null;

declare global {
  interface Window {
    /**
     * Set by a capture that carries a status line: shows the first of the
     * variants (longest first) that fits the footer, cut in the middle when
     * none does, and resolves to the text shown. `dates` says what the line
     * dates, so the pane's own text that says the same goes. `ownStatus`: the
     * view dates its data in its own footer (a DES research tab), which stays
     * whole beside the line. With no variants the pane has nothing to date:
     * the footer row is given back to the body and the text shown is empty.
     */
    __GLOOM_CLI_SHOT_FIT_STATUS__?: (variants: string[], options?: { dates?: ShotLineDates; ownStatus?: boolean }) => Promise<string>;
  }
}

/**
 * Holds the footer row from the first frame, while the status line is still
 * being worked out from what the pane loaded, so the body never resizes.
 */
const PENDING_STATUS = "\u00a0";

function nextFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)));
    step(count);
  });
}

/**
 * The first variant that fits; else, when the footer can make room (the
 * pane's own `as of` gives way), the first that fits then; else the first of
 * the last variant's shorter forms that fits (statusLineCuts): what names the
 * date and the segments that state no date go first, and a date, a time, a
 * delay or a negation (`not a live feed`) is never cut, so the line never
 * reads `Mon … close` or `… feed`; its shortest is the date with its delay or
 * negation. The shortest of them is shown where none fits. A note
 * line keeps its share of the row (fitPaneFooterInfo): its first words say
 * more than the rest of a status line. `show` puts a text on screen and
 * resolves once it is drawn.
 */
async function fitStatusLine(
  variants: readonly string[],
  show: (text: string) => Promise<void>,
  overflows: () => boolean,
  makeRoom: () => Promise<boolean> = async () => false,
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
  const cuts = statusLineCuts(last);
  const cut = await firstFit(cuts);
  if (cut != null) return cut;
  const shortest = cuts.at(-1) ?? last;
  await show(shortest);
  return shortest;
}

function footerOverflows(): boolean {
  const footer = document.querySelector('[data-gloom-role="pane-footer"]');
  if (!footer) return false;
  return [footer, ...footer.querySelectorAll("*")].some((element) => (
    element instanceof HTMLElement && element.scrollWidth > element.clientWidth + 1
  ));
}

interface ShotStatusLineState {
  /** Null once the capture has no line to show: the footer row is gone. */
  text: string | null;
  dates: ShotLineDates;
  /** No variant fit beside the pane's own `as of`, so it gave way. */
  crowded: boolean;
  /** The view dates its data in its own footer, which the capture keeps. */
  ownStatus: boolean;
}

function useShotStatusLine(enabled: boolean, hasAsOf: () => boolean, fitNotes: () => Promise<void>): ShotStatusLineState {
  const [text, setText] = useState<string | null>(PENDING_STATUS);
  const [dates, setDates] = useState<ShotLineDates>(null);
  const [crowded, setCrowded] = useState(false);
  const [ownStatus, setOwnStatus] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    // What the line says goes before it is fitted, so the line gets its room.
    window.__GLOOM_CLI_SHOT_FIT_STATUS__ = async (variants, options) => {
      setDates(options?.dates ?? null);
      setOwnStatus(options?.ownStatus === true);
      setCrowded(false);
      if (variants.length === 0) {
        setText(null);
        await nextFrames(2);
        await fitNotes();
        return "";
      }
      const show = async (next: string) => {
        setText(next);
        await nextFrames(2);
      };
      const shown = await fitStatusLine(variants, show, footerOverflows, async () => {
        if (!hasAsOf()) return false;
        setCrowded(true);
        await nextFrames(2);
        return true;
      });
      // The body's height is settled once the footer row is: the notes give way last.
      await fitNotes();
      return shown;
    };
    return () => {
      delete window.__GLOOM_CLI_SHOT_FIT_STATUS__;
    };
  }, [enabled, fitNotes, hasAsOf]);
  return { text, dates, crowded, ownStatus };
}

/**
 * Static captures retain the first warning in full and say how many more there
 * are. The warning wraps independently of the status line. Captures also retain what a filter leaves out (`capture`) and
 * optional source status without action shortcuts. With `statusLine` the footer also carries the capture's dated
 * status line (`Fri 9 Oct close · 15 min delayed · markets closed · regular session opens Mon 13:30 UTC, 09:30 ET`),
 * inside the requested size: the body gives up the footer row for it. The
 * pane's own text that says the same goes, so the date is said once: its `as
 * of` (a footer segment or a query bar's) when the line dates the pane's data,
 * and its quote date and delay when the line states them. A pane's `as of`
 * also gives way before the line would be cut. A view that dates its data in
 * its own footer (the line's `ownStatus`) keeps that footer's status, as
 * `preserveStatus` does for a whole pane.
 */
export function PaneShotFrame({ paneId, title, width, height, preserveStatus = false, statusLine = false, children }: {
  paneId: string;
  title: string;
  width: number;
  height: number;
  preserveStatus?: boolean;
  statusLine?: boolean;
  children: (frame: ReturnType<typeof resolvePaneBodyFrame>) => ReactNode;
}) {
  const shownAsOf = useRef(false);
  const hasAsOf = useCallback(() => shownAsOf.current, []);
  const [noteLines, setNoteLines] = useState(CAPTURE_NOTE_LINES);
  // Whether the notes drawn now take more than one line, so one can give way.
  const notesWrap = useRef(false);
  const fitNotes = useCallback(() => fitShotNotes(notesWrap.current, async (lines) => {
    setNoteLines(lines);
    // The note box is measured after it draws, and the body resized after that.
    await nextFrames(4);
  }), []);
  const { text: statusText, dates, crowded, ownStatus } = useShotStatusLine(statusLine, hasAsOf, fitNotes);
  const datesData = statusLine && dates === "data";
  const palette = useThemeColors();
  const [noteHeight, setNoteHeight] = useState(0);
  const noteObserver = useRef<ResizeObserver | null>(null);
  const measureNotes = useCallback((element: HTMLDivElement | null) => {
    noteObserver.current?.disconnect();
    noteObserver.current = null;
    const measure = () => setNoteHeight(element?.getBoundingClientRect().height ?? 0);
    measure();
    if (!element || typeof ResizeObserver === "undefined") return;
    noteObserver.current = new ResizeObserver(measure);
    noteObserver.current.observe(element);
  }, []);
  return <PaneFooterProvider>{(registeredFooter) => {
    const status: PaneFooterSegment[] = statusLine && statusText !== null ? [{ id: "shot-status", parts: [{ text: statusText, tone: "label" }] }] : [];
    const warnings = registeredFooter.info.filter((segment) => segment.icon === "warning" && segment.notes?.length !== 0);
    const info = registeredFooter.info.filter((segment) => segment.icon !== "warning"
      && (preserveStatus || ownStatus || segment.capture)
      && !(datesPaneData(segment) && (datesData || crowded))
      && !(segment.quoteStatus && statusLine && dates !== null));
    shownAsOf.current = info.some(datesPaneData);
    // The note box's inset takes a cell each side.
    const noteWidth = Math.max(8, width - 2);
    const noteTexts = warnings.map((segment) => captureNoteText(
      segment.notes ?? [segment.label ?? segment.title ?? segment.parts.map((part) => part.text).join(" ")], noteWidth, noteLines));
    notesWrap.current = noteLines > 1 && noteTexts.some((text) => wrapTextLines(text, noteWidth).length > 1);
    const footer = { info: [...info, ...status], hints: [], menu: [], keys: [] };
    const bodyFrame = resolvePaneBodyFrame({
      width,
      height,
      nativePaneChrome: true,
      footerVisible: hasPaneFooterContent(footer),
      reserveFooter: false,
      chromeSupplementPx: warnings.length ? noteHeight : 0,
    });
    return <FloatingPaneWrapper
      paneId={paneId}
      title={title}
      x={0}
      y={0}
      width={width}
      height={height}
      zIndex={1}
      focused
      showActions={false}
      footer={footer}
      footerSupplement={warnings.length > 0 ? <div ref={measureNotes} style={{ flexShrink: 0, padding: "var(--gloom-space-xs) var(--gloom-space-sm)" }}>
        {warnings.map((segment, index) => <div key={segment.id} data-gloom-role="pane-footer-notes">
          <Prose text={noteTexts[index]!} width={width} color={palette.warning} figures={false} />
        </div>)}
      </div> : null}
    >
      <PaneCaptureContext.Provider value>
        <CaptureDatesDataContext.Provider value={datesData}>{children(bodyFrame)}</CaptureDatesDataContext.Provider>
      </PaneCaptureContext.Provider>
    </FloatingPaneWrapper>;
  }}</PaneFooterProvider>;
}
