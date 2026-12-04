/** A scrolling box as the page measures it. */
export interface ScrollBoxMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  /**
   * The box draws a scrollbar on that axis, which says it overflows even when the measures cannot:
   * a table's body, which draws only the rows near the viewport. A plain scroll box draws one by
   * default and holds all its content, so its measures say it.
   */
  scrollbarY: boolean;
  scrollbarX: boolean;
}

/**
 * What a capture leaves out of a scrolling box, naming the side: a chain
 * centred on the money is cut above and below, a list at its top only below.
 * Self-contained so the screenshot runner can evaluate it in the browser.
 */
export function scrollTruncationReasons(box: ScrollBoxMetrics, rowsAnnounced = false): string[] {
  const reasons: string[] = [];
  const cut = (offset: number, content: number, viewport: number, flagged: boolean, noun: string, sides: readonly [string, string, string, string]) => {
    if (!flagged && !(content > viewport + 1)) return;
    // One pixel either way is subpixel layout, not a hidden row.
    const before = offset > 1;
    const after = offset + viewport < content - 1;
    // A drawn scrollbar over content that measures as fitting (a list that loads more) cannot say which side.
    reasons.push(before || after
      ? `${noun} ${before && after ? sides[2] : before ? sides[0] : sides[1]} the rendered viewport are cut`
      : `${noun} ${sides[3]} the rendered viewport may be cut`);
  };
  if (!rowsAnnounced) cut(box.scrollTop, box.scrollHeight, box.clientHeight, box.scrollbarY, "rows", ["above", "below", "above and below", "above or below"]);
  cut(box.scrollLeft, box.scrollWidth, box.clientWidth, box.scrollbarX, "columns", ["left of", "right of", "left and right of", "left or right of"]);
  return reasons;
}

export function rowViewportVisibility(top: number, bottom: number, viewportTop: number, viewportBottom: number): "outside" | "partial" | "whole" {
  if (bottom <= viewportTop + 1 || top >= viewportBottom - 1) return "outside";
  return top >= viewportTop - 1 && bottom <= viewportBottom + 1 ? "whole" : "partial";
}

/** An element the bottom edge of a scrolling box cuts in a capture. */
export interface BottomEdgeCut {
  element: HTMLElement;
  /** How far past the edge it runs, in px. */
  over: number;
  /** How much of it, from its top, a capture draws, in px: the lines it shows whole. 0 draws none of it. */
  keep: number;
}

/**
 * What the bottom edge of each scrolling box under `root` cuts, for a capture,
 * which has no scrolling to bring the rest into view: a text box keeps the
 * lines it shows whole, and a chart, a picture, a bar or a table row is drawn
 * whole or not at all, so a capture never ends on half a line or on the top
 * slice of a chart. A box whose content fits cuts nothing, and an element that
 * starts above its box or is as tall as it, which no scroll shows whole, keeps
 * what shows. A box with no box of its own (`display: contents`, a column
 * grid's row) is read through to its cells. A table's own scrolling body is
 * left to its rows' rule (hideCutRows). Self-contained so the screenshot
 * runner can evaluate it in the browser.
 */
export function bottomEdgeCuts(root: Element): BottomEdgeCut[] {
  const drawnWhole = [
    '[data-gloom-role="composite-chart"]', '[data-gloom-role="data-table-row"]', '[data-gloom-role="data-table-section-header"]',
    '[data-gloom-role="desktop-list-row"]', '[data-gloom-row="true"]', "canvas", "svg", "img", "video",
  ].join(", ");
  const cuts: BottomEdgeCut[] = [];
  const seen = new Set<Element>();
  for (const box of Array.from(root.querySelectorAll("[data-gloom-scrollbar-y]"))) {
    if (!(box instanceof HTMLElement) || box.getAttribute("data-gloom-role") === "data-table-body-scroll") continue;
    if (box.scrollHeight <= box.clientHeight + 1) continue;
    const area = box.getBoundingClientRect();
    const top = area.top + box.clientTop;
    const bottom = top + box.clientHeight;
    const visit = (element: Element): void => {
      if (!(element instanceof HTMLElement) || seen.has(element)) return;
      // A box that draws none of its own (a column grid's row, `display: contents`) measures as nothing: its cells
      // are what the edge cuts. DES's fundamentals rows were sliced in half above a notice at --scale 1.5.
      if (getComputedStyle(element).display === "contents") {
        Array.from(element.children).forEach(visit);
        return;
      }
      const rect = element.getBoundingClientRect();
      // Wholly above or below the edge: the edge cuts nothing of it.
      if (rect.height <= 0 || rect.bottom <= bottom + 1 || rect.top >= bottom - 1) return;
      const children = Array.from(element.children);
      const whole = element.matches(drawnWhole);
      // A text box: its words are inline runs, so it is cut by its lines.
      const text = !whole && children.every((child) => getComputedStyle(child).display === "inline");
      if (!whole && !text) {
        children.forEach(visit);
        return;
      }
      seen.add(element);
      // No scroll shows it whole: it keeps what shows.
      if (rect.top < top - 1 || (whole && rect.height >= box.clientHeight - 1)) return;
      const line = text ? Number.parseFloat(getComputedStyle(element).lineHeight) || rect.height : rect.height;
      const lines = Math.floor((bottom - rect.top + 1) / line);
      cuts.push({ element, over: rect.bottom - bottom, keep: Math.min(rect.height, Math.max(0, lines * line)) });
    };
    Array.from(box.children).forEach(visit);
  }
  return cuts;
}

/** The fewest rows a chart reads in: its legend, four plot rows and its time axis. */
export const MIN_CAPTURE_CHART_ROWS = 6;

/**
 * The rows a chart the bottom edge cuts is drawn in instead, in a capture that
 * cannot grow to show it whole (a set `--height`): the whole rows of it above
 * the edge. `shot DES MSFT --width 900 --height 540 --scale 1.5` lays out 20
 * rows, the overview's 10-row chart ran 13px past them, and the capture left
 * it out with everything under it; in 9 rows it shows. Null when fewer rows
 * are left than a chart reads in (`minRows`), and it stays out as before.
 * Self-contained so the screenshot runner can evaluate it in the browser.
 */
export function chartRowsAboveEdge(heightPx: number, overPx: number, rowPx: number, minRows: number): number | null {
  if (!(rowPx > 0) || !(overPx > 1) || !(heightPx > 0)) return null;
  // One pixel either way is subpixel layout, not a row.
  const rows = Math.floor((heightPx - overPx + 1) / rowPx);
  return rows >= minRows && rows * rowPx < heightPx - 1 ? rows : null;
}
