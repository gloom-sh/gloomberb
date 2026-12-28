import { bottomEdgeCuts, chartRowsAboveEdge, MIN_CAPTURE_CHART_ROWS, rowViewportVisibility } from "./scroll-truncation";
import { errorMessage } from "../utils/errors";
import { type CdpPage, type ShotBrowser } from "./desktop-pane-shot-browser";
import { type DesktopPaneShotRenderResult, readRenderedPaneState } from "./desktop-pane-shot-state";

/** The status line variants for a capture, longest first, worked out from what the pane rendered. */
interface ShotStatusLineVariants {
  variants: readonly string[];
  dates?: "data" | "quotes" | null;
  dateEvidence?: readonly (readonly string[])[];
  delay?: { detail: string; delay?: string } | null;
  /** The view dates its data in its own footer, which the capture keeps beside the line. */
  ownStatus?: boolean;
}

export type ShotStatusLine = (rendered: DesktopPaneShotRenderResult) => ShotStatusLineVariants | null | Promise<ShotStatusLineVariants | null>;

function shotStatusDateClipped(line: ShotStatusLineVariants | null, statusText: string | null): boolean {
  if (line?.dates == null || line.variants.includes(statusText ?? "")) return false;
  const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  const shown = normalize(statusText ?? "");
  return !line.dateEvidence?.some((parts) => parts.length > 0 && parts.every((part) => shown.includes(normalize(part))));
}

const SHOT_READY_TIMEOUT_MS = 45_000;

export async function capturePageScreenshot(browser: ShotBrowser, {
  url,
  widthPx,
  heightPx,
  deviceScaleFactor,
  captureImage,
  readTickerReport = false,
  statusLine,
  heightCells,
  fitRows,
  fitCharts,
}: {
  url: string;
  widthPx: number;
  heightPx: number;
  /** The rows `heightPx` lays out. */
  heightCells: number;
  deviceScaleFactor: number;
  captureImage: boolean;
  readTickerReport?: boolean;
  statusLine?: ShotStatusLine;
  fitRows?: { heightCells: number; maxHeightCells: number; roles: readonly string[] };
  fitCharts?: { heightCells: number; maxHeightCells: number };
}): Promise<DesktopPaneShotRenderResult & { image?: Uint8Array }> {
  const session = browser.page;
  try {
    await session.send("Runtime.enable");
    await session.send("Emulation.setDeviceMetricsOverride", {
      width: widthPx,
      height: heightPx,
      deviceScaleFactor,
      mobile: false,
    });
    await session.send("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });
    await browser.open(url);
    await waitForShotReady(session, readTickerReport ? 20 : 100);
    const grownCells = fitRows ? await growToFitRows(session, { widthPx, heightPx, deviceScaleFactor, ...fitRows }) : undefined;
    if (captureImage && fitCharts) {
      // From the rows a growth to fit the tables left.
      await growToShowCutCharts(session, {
        widthPx, deviceScaleFactor, cellPx: heightPx / fitCharts.heightCells,
        heightCells: grownCells ?? fitCharts.heightCells, maxHeightCells: fitCharts.maxHeightCells,
      });
    }
    if (captureImage) {
      await fitCutCharts(session, heightPx / heightCells);
      await hideCutRows(session);
    }
    let rendered = await readRenderedPaneState(session);
    if (captureImage && statusLine) {
      const line = await statusLine(rendered);
      const statusText = (await fitShotStatusLine(session, line ?? { variants: [] })) || null;
      await hideCutRows(session);
      rendered = await readRenderedPaneState(session, statusText);
      rendered.statusLine = statusText;
      rendered.statusLineClipped = shotStatusDateClipped(line, statusText);
    }
    if (captureImage) {
      const screenshot = await session.send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false,
      }) as { data?: string };
      if (!screenshot.data) throw new Error("Chrome did not return screenshot data.");
      return { ...rendered, image: Buffer.from(screenshot.data, "base64") };
    }
    return rendered;
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(message);
  }
}

/**
 * Grows the viewport and the pane by the rows their tables scroll past, or the
 * text a reader's body scrolls past, up to `maxHeightCells`, then waits for the
 * taller pane to settle: a board a default capture would cut (FUT's last
 * sectors) shows every row, and a docs page its whole text.
 */
async function growToFitRows(session: CdpPage, size: {
  widthPx: number;
  heightPx: number;
  deviceScaleFactor: number;
  heightCells: number;
  maxHeightCells: number;
  roles: readonly string[];
}): Promise<number> {
  const selector = size.roles.map((role) => `[data-gloom-role="${role}"]`).join(", ");
  const result = await session.send("Runtime.evaluate", {
    expression: `Math.max(0, ...[...document.querySelectorAll(${JSON.stringify(selector)})]
      .map((element) => element.scrollHeight - element.clientHeight))`,
    returnByValue: true,
  }) as { result?: { value?: unknown } };
  const overflowPx = Number(result.result?.value);
  // One pixel is subpixel layout, not a hidden row.
  if (!Number.isFinite(overflowPx) || overflowPx <= 1) return size.heightCells;
  const cellPx = size.heightPx / size.heightCells;
  const heightCells = Math.min(size.maxHeightCells, size.heightCells + Math.ceil(overflowPx / cellPx));
  if (heightCells <= size.heightCells) return size.heightCells;
  await resizeCapture(session, size, cellPx, heightCells);
  return heightCells;
}

/**
 * Grows the viewport and the pane by the rows a chart that the bottom edge of
 * a scrolling body cuts needs to show whole, when that stays within
 * `maxHeightCells`. A capture draws a chart whole or not at all
 * (bottomEdgeCuts), so without this a pane whose chart starts near the bottom
 * (DES at a large text scale) showed a blank band where the chart stood.
 */
async function growToShowCutCharts(session: CdpPage, size: {
  widthPx: number;
  deviceScaleFactor: number;
  cellPx: number;
  heightCells: number;
  maxHeightCells: number;
}): Promise<void> {
  const result = await session.send("Runtime.evaluate", {
    expression: `(() => {
      const root = document.getElementById("root") || document.body;
      const cutsOf = (${bottomEdgeCuts.toString()});
      return Math.max(0, ...cutsOf(root)
        .filter(({ element, keep }) => keep === 0 && element.matches('[data-gloom-role="composite-chart"]'))
        .map(({ over }) => over));
    })()`,
    returnByValue: true,
  }) as { result?: { value?: unknown } };
  const overflowPx = Number(result.result?.value);
  if (!Number.isFinite(overflowPx) || overflowPx <= 1) return;
  const heightCells = size.heightCells + Math.ceil(overflowPx / size.cellPx);
  // Short of the rows it needs the chart stays cut, so the capture keeps its height.
  if (heightCells > size.maxHeightCells) return;
  await resizeCapture(session, size, size.cellPx, heightCells);
}

/**
 * Draws a chart that the bottom edge of a scrolling body still cuts in the
 * rows above the edge, when those are enough for a chart to read in
 * (chartRowsAboveEdge), then waits for it to settle. A capture of a set
 * height cannot grow to show the chart whole (growToShowCutCharts) and draws
 * no top slice of one, so before this DES at `--scale 1.5` ended after its
 * header: the overview's chart ran 13px past the edge and went, with the
 * whole body under it.
 */
async function fitCutCharts(session: CdpPage, cellPx: number): Promise<void> {
  const result = await session.send("Runtime.evaluate", {
    expression: `(() => {
      const root = document.getElementById("root") || document.body;
      const fit = window.__GLOOM_CLI_SHOT_FIT_CHARTS__;
      if (!fit) return 0;
      const cutsOf = (${bottomEdgeCuts.toString()});
      const rowsAbove = (${chartRowsAboveEdge.toString()});
      const rowsByChart = {};
      for (const { element, over, keep } of cutsOf(root)) {
        const id = element.getAttribute("data-gloom-capture-chart");
        const rows = id && keep === 0 ? rowsAbove(element.getBoundingClientRect().height, over, ${cellPx}, ${MIN_CAPTURE_CHART_ROWS}) : null;
        if (rows !== null) rowsByChart[id] = rows;
      }
      const fitted = Object.keys(rowsByChart).length;
      if (fitted > 0) fit(rowsByChart);
      return fitted;
    })()`,
    returnByValue: true,
  }) as { result?: { value?: unknown } };
  if (Number(result.result?.value) > 0) await waitForShotReady(session);
}

/** Sets the capture's viewport and its pane to `heightCells` rows and waits for the pane to settle. */
async function resizeCapture(
  session: CdpPage,
  size: { widthPx: number; deviceScaleFactor: number },
  cellPx: number,
  heightCells: number,
): Promise<void> {
  await session.send("Emulation.setDeviceMetricsOverride", {
    width: size.widthPx,
    height: Math.round(heightCells * cellPx),
    deviceScaleFactor: size.deviceScaleFactor,
    mobile: false,
  });
  await session.send("Runtime.evaluate", {
    expression: `window.__GLOOM_CLI_SHOT_RESIZE__ && window.__GLOOM_CLI_SHOT_RESIZE__(${heightCells})`,
    returnByValue: true,
  });
  await waitForShotReady(session);
}

/**
 * A capture draws whole rows beneath the sticky header and above the bottom
 * edge. It also draws the table's vertical scrollbar when rows scroll past
 * those edges. The live table keeps smooth scrolling and its partial rows.
 * A scrolling body's bottom edge cuts no line of text in two and no chart
 * (bottomEdgeCuts): a capture cannot scroll to the rest.
 */
async function hideCutRows(session: CdpPage): Promise<void> {
  await session.send("Runtime.evaluate", {
    expression: `(() => {
      const root = document.getElementById("root") || document.body;
      // A body the frame resized since the last pass cuts elsewhere: what that pass hid shows again first.
      for (const element of root.querySelectorAll('[data-gloom-shot-cut-block]')) {
        element.style.removeProperty('clip-path');
        element.removeAttribute('data-gloom-shot-cut-block');
      }
      const visibilityOf = (${rowViewportVisibility.toString()});
      const bodyRole = 'data-table-body-scroll';
      for (const body of root.querySelectorAll('[data-gloom-role="' + bodyRole + '"]')) {
        const showsOverflow = body.clientHeight > 0 && body.scrollHeight > body.clientHeight + 1
          && body.getAttribute('data-gloom-scrollbar-y') === 'visible'
          && /auto|scroll/.test(getComputedStyle(body).overflowY);
        if (showsOverflow) {
          body.style.scrollbarWidth = 'auto';
          body.style.scrollbarColor = 'auto';
          body.setAttribute('data-gloom-scrollbar-active', 'true');
        }
        body.toggleAttribute('data-gloom-shot-table-overflow', showsOverflow);
      }
      const rows = [...root.querySelectorAll(
        '[data-gloom-role="data-table-row"], [data-gloom-role="data-table-section-header"], [data-gloom-role="desktop-list-row"], [data-gloom-row="true"]',
      )];
      const clips = (element) => {
        const style = getComputedStyle(element);
        return /(auto|scroll|hidden|clip)/.test(style.overflowY) && element.clientHeight > 0;
      };
      const viewports = new Map();
      const wholeRows = new Set();
      const cut = [];
      for (const row of rows) {
        if (row.hasAttribute('data-gloom-shot-cut-row')) {
          row.style.removeProperty('visibility');
          row.removeAttribute('data-gloom-shot-cut-row');
        }
        let box = row.parentElement;
        while (box && box !== root && !clips(box)) box = box.parentElement;
        if (!box || box === root) continue;
        if (!viewports.has(box)) {
          const area = box.getBoundingClientRect();
          const top = area.top + box.clientTop;
          const header = box.getAttribute('data-gloom-role') === bodyRole
            ? box.querySelector('[data-gloom-role="data-table-header-row"]') : null;
          viewports.set(box, { top: Math.max(top, header?.getBoundingClientRect().bottom ?? top), bottom: top + box.clientHeight });
        }
        const viewport = viewports.get(box);
        const rect = row.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const visibility = visibilityOf(rect.top, rect.bottom, viewport.top, viewport.bottom);
        if (visibility === 'whole') wholeRows.add(box);
        else cut.push({ row, box, visibility });
      }
      for (const { row, box, visibility } of cut) {
        if (visibility === 'outside' || wholeRows.has(box)) {
          row.style.visibility = 'hidden';
          row.setAttribute('data-gloom-shot-cut-row', '');
        }
      }
      // What the bottom edge of a scrolling body cuts: a text box keeps its whole lines, a chart or a row shows whole or not at all.
      // A clip, not visibility: a chart's watermark sets its own visibility and would show through a hidden chart.
      const cutsOf = (${bottomEdgeCuts.toString()});
      for (const { element, keep } of cutsOf(root)) {
        element.setAttribute('data-gloom-shot-cut-block', '');
        element.style.clipPath = 'inset(0 0 ' + (element.getBoundingClientRect().height - keep) + 'px 0)';
      }
    })()`,
    returnByValue: true,
  });
}

/** The state words a page read, as strings only; nothing when it read none. */
export function shotStateText(value: { error?: unknown; empty?: unknown } | undefined): Pick<DesktopPaneShotRenderResult, "stateText"> {
  const lines = (said: unknown) => Array.isArray(said) ? said.filter((line): line is string => typeof line === "string" && line.length > 0) : [];
  const error = lines(value?.error);
  const empty = lines(value?.empty);
  if (error.length === 0 && empty.length === 0) return {};
  return { stateText: { ...(error.length ? { error } : {}), ...(empty.length ? { empty } : {}) } };
}

/** Draws the first variant that fits the pane footer, and returns what it drew. */
async function fitShotStatusLine(session: CdpPage, { variants, dates, delay, ownStatus }: ShotStatusLineVariants): Promise<string | null> {
  const result = await session.send("Runtime.evaluate", {
    expression: `(() => {
      const fit = window.__GLOOM_CLI_SHOT_FIT_STATUS__;
      return fit ? fit(${JSON.stringify(variants)}, ${JSON.stringify({ dates: dates ?? null, delay, ...(ownStatus ? { ownStatus } : {}) })}) : null;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }) as { result?: { value?: unknown } };
  const value = result.result?.value;
  return typeof value === "string" ? value : null;
}

async function waitForShotReady(session: CdpPage, pollMs = 100): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < SHOT_READY_TIMEOUT_MS) {
    const result = await session.send("Runtime.evaluate", {
      expression: "({ ready: window.__GLOOM_CLI_SHOT_READY__ === true, error: window.__GLOOM_CLI_SHOT_ERROR__ || '' })",
      returnByValue: true,
    }) as { result?: { value?: { ready?: boolean; error?: string } } };
    const value = result.result?.value;
    if (value?.error) throw new Error(value.error);
    if (value?.ready) return;
    await sleep(pollMs);
  }
  throw new Error("Timed out waiting for the desktop pane screenshot renderer.");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
