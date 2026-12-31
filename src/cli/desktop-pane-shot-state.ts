import type { RemoteUiNodeSnapshot } from "../remote/types";
import type { PaneAccessGate } from "./pane-functions/access-gate";
import { countContentFigures } from "./content-figures";
import { readVisibleKeyValues } from "./visible-key-values";
import { readReaderLines } from "./reader-lines";
import { readRenderedTableRows, semanticTableFor } from "./rendered-table-rows";
import { scrollTruncationReasons } from "./scroll-truncation";
import { type CdpPage } from "./desktop-pane-shot-browser";
import { shotStateText } from "./desktop-pane-shot-capture";

interface DesktopPaneShotRenderedCell {
  /**
   * The cell can be blank with nothing missing: its whole column can (DataTableColumn.mayBeBlank), or
   * its row owes no value here (DataTableCell.mayBeBlank).
   */
  mayBeBlank?: true;
  columnId?: string;
  columnLabel: string;
  text: string;
  /** The ISO instant behind a cell whose text shortens a time ("Wed 11:27"), from the table cell's export value. */
  instant?: string;
  /** A source day or timestamp without a zone, kept verbatim for export. */
  rawDate?: string;
  /** The full-precision number behind a cell whose text rounds it (a trade of -9.4596), from the same export value. */
  value?: number | null;
  unit?: string;
  /** A column only the JSON and CSV carry (DataTable `reportColumns`): the text report leaves it out. Only in `reportRows`. */
  reportOnly?: true;
}

export interface DesktopPaneShotRenderedRow {
  tableIndex: number;
  rowIndex: number;
  key?: string;
  selected: boolean;
  /** A section header the table reports among its rows (FUT's sector); only in `reportRows`. */
  section?: true;
  cells: DesktopPaneShotRenderedCell[];
}

interface DesktopPaneShotSurface {
  renderer: string;
  state: string;
}

export interface DesktopPaneShotRenderResult {
  visibleText: string;
  /**
   * What the visible text fields hold (OVME's Underlying, a search box), which `visibleText` leaves out:
   * an input's value is not its text.
   */
  fieldValues?: string[];
  /**
   * The visible text a line per block of the page, as the browser lays it out, where `visibleText` has
   * run them together: the words of a pane that is prose and not a table, to be read as paragraphs.
   */
  visibleLines?: string[];
  /**
   * The words a reader takes from the pane, a line each, without its chrome (readReaderLines): a
   * rendered-view report of a pane that is not a table prints these.
   */
  readerLines?: string[];
  /**
   * The rows a report reads, when a table reports every row (an option chain's strike window) rather
   * than those in the viewport.
   */
  reportRows?: DesktopPaneShotRenderedRow[];
  /**
   * The rows each visible table holds, by `tableIndex`, drawn or not (the table's `rowCount`); null for
   * a table that does not say.
   */
  tableRowTotals?: Array<number | null>;
  /** `truncationReasons` without the cuts of tables whose every row is in `reportRows`. */
  reportTruncationReasons?: string[];
  /** Text of the pane footers, where a pane says whether its data is live, delayed or stale. */
  footerText?: string;
  /** How each 3D surface in the view was drawn: `webgl`, `software` (a CPU raster) or `grid` (the 2D stand-in), and its last frame's state. */
  surfaces?: DesktopPaneShotSurface[];
  visibleKeyValues?: Array<{ label: string; text: string; value?: string; detail?: string }>;
  rows: DesktopPaneShotRenderedRow[];
  truncated: boolean;
  truncationReasons: string[];
  loadingStateDetected: boolean;
  errorStateDetected: boolean;
  errorStateMarkers: string[];
  emptyStateDetected: boolean;
  emptyStateMarkers: string[];
  /**
   * The words of the one empty or failed state a pane body shows with nothing else but its chrome (query
   * bar, tabs, a table's header): its title, message and hint, a line each, without its buttons.
   */
  emptyStateText?: string[];
  /**
   * What each visible error and empty state says, its title and message without its buttons, a line
   * each: the words a `--strict` Reason quotes.
   */
  stateText?: { error?: string[]; empty?: string[] };
  /**
   * The headers of the table columns the capture cut: drawn past the edge of their table's viewport (a
   * table too wide for the pane scrolls sideways), whole or in part.
   */
  cutColumns?: string[];
  /** A wall that needs an account, or a Pro lock on part of the pane. */
  accessGate?: PaneAccessGate | null;
  /**
   * A Pro lock that is a partner's own plan (TheBuildout Pro), one Gloom Pro does not include: the plan
   * every visible lock names, and what each says.
   */
  partnerLock?: { plan: string; text: string[] };
  signInGate?: "verify-email" | "pro" | "free";
  /** What the sign-in wall itself says, its buttons included, without the title and tabs drawn above it. */
  signInWallText?: string;
  /**
   * The blocks of text with a figure in them that the pane's body shows outside its controls, chrome,
   * notices, charts and labels (`countContentFigures`): what a pane that marks no rows (DIAG's prose, CORR's matrix) is read by.
   */
  contentFigures?: number;
  semanticUi: RemoteUiNodeSnapshot[];
  /** The status line drawn in the capture's footer, as it fit the width. */
  statusLine?: string | null;
  statusLineClipped?: boolean;
}

const LOADING_STATE_PATTERNS = [
  /\bLoading(?: [^.]{0,80})?\.{3}/gi,
  /\bRendering pane\.{3}/gi,
];

const SIGN_IN_WALL_PATTERNS = [
  /\bSign in to\b/gi,
  /\bVerify your email\b/gi,
  /\brequires signup and email verification\b/gi,
];

const PRO_WALL_PATTERNS = [
  /\bpart of Gloom Cloud Pro\b/gi,
];

const ERROR_STATE_PATTERNS = [
  /\b[^.]{1,100} unavailable\./gi,
  /\bFailed to fetch\b/gi,
  /\bCould not load\b/gi,
  ...SIGN_IN_WALL_PATTERNS,
  ...PRO_WALL_PATTERNS,
  /\bCloud API request failed\b/gi,
];

const EMPTY_STATE_PATTERNS = [
  /\bAdd a series to start the chart\b/gi,
  /\bNo observations in this range\b/gi,
  /\bNo chart data\b/gi,
  /\bNo graph data\b/gi,
  /\bNo historical prices\b/gi,
  /\bNo financial statement rows\b/gi,
  /\bNo comparison tickers configured\b/gi,
  /\bNo relationship tickers configured\b/gi,
  /\bNo overlapping price history\b/gi,
  /\bNo tickers? selected\b/gi,
  /\bNo data(?: available)?\b/gi,
  /\bNothing to show yet\b/gi,
  /\bNo transcribed calls(?: for [^.]+)? yet\b/gi,
  /\bNo short interest (?:data|found)\b/gi,
  /\bNo (?:House PTR |insider )?(?:members|transactions|filings)\b/gi,
  // Not the quote's NO TRADES state (a fund counter priced at its nominal close), which heads a full pane.
  /\b[Nn]o (?:House PTR |[Ii]nsider )?[Tt]rades\b/g,
  // OMON on an expiry the chain does not list, with the dates nearest it.
  /\bNo (?:option contracts returned for )?expiry \d{4}-\d{2}-\d{2}(?:; (?:available|nearest others): \d{4}-\d{2}-\d{2}(?:, \d{4}-\d{2}-\d{2})*(?: \(\+\d+ more\))?|; the chain lists no expiries)?/gi,
];

/**
 * The text a capture reads the pane's state from: what it shows, less its
 * footer's note line. A note says what the data shown leaves out ("Grossing
 * and genre ranks are unavailable."), never that the pane failed: a full
 * table under it is a usable pane, and an empty state under it is that state.
 * Both texts come whitespace-collapsed, as the page reads them.
 */
function paneStateText(visibleText: string, footerNotes: readonly string[]): string {
  return footerNotes.reduce((text, note) => {
    const at = note ? text.lastIndexOf(note) : -1;
    return at < 0 ? text : `${text.slice(0, at)} ${text.slice(at + note.length)}`;
  }, visibleText).replace(/\s+/g, " ").trim();
}

/** The words that mark a capture's loading, error, empty and gated states, read from its text less its note line (paneStateText). */
export function paneStateMarkers(visibleText: string, footerNotes: readonly string[] = []) {
  const text = paneStateText(visibleText, footerNotes);
  return {
    loading: stateMarkers(text, LOADING_STATE_PATTERNS),
    error: stateMarkers(text, ERROR_STATE_PATTERNS),
    empty: stateMarkers(text, EMPTY_STATE_PATTERNS),
    signIn: stateMarkers(text, SIGN_IN_WALL_PATTERNS).length > 0,
    pro: stateMarkers(text, PRO_WALL_PATTERNS).length > 0,
  };
}

function stateMarkers(text: string, patterns: RegExp[]): string[] {
  return [...new Set(patterns.flatMap((pattern) => (
    [...text.matchAll(pattern)].map((match) => match[0])
  )))];
}

/** Omit decorative placeholders from text extraction without changing the screenshot or layout. */
function withoutReportDecorations<T>(root: HTMLElement, read: (root: HTMLElement) => T): T {
  const selector = '[data-gloom-report-ignore="true"]';
  if (!root.querySelector(selector)) return read(root);
  const style = root.ownerDocument.createElement("style");
  style.textContent = `${selector}, ${selector} * { visibility: hidden !important; }`;
  root.ownerDocument.head.appendChild(style);
  try {
    return read(root);
  } finally {
    style.remove();
  }
}

export async function readRenderedPaneState(session: CdpPage, captureStatus?: string | null): Promise<DesktopPaneShotRenderResult> {
  const result = await session.send("Runtime.evaluate", {
    expression: `(${withoutReportDecorations.toString()})(document.getElementById("root") || document.body, (root) => {
      const semanticUi = window.__GLOOM_CLI_SHOT_SEMANTIC_UI__ || [];
      const normalize = (value) => String(value || "").replace(/\\s+/g, " ").trim();
      const isVisible = (element) => {
        if (!(element instanceof HTMLElement)) return false;
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0
          && rect.right > 0 && rect.bottom > 0
          && rect.left < window.innerWidth && rect.top < window.innerHeight;
      };
      const semanticTables = semanticUi.filter((node) => node && node.role === "table");
      const clippedFigures = [...root.querySelectorAll('[data-gloom-essential="true"]')].flatMap((cell) => {
        const bounds = cell.getBoundingClientRect();
        const parts = [...cell.querySelectorAll('[data-gloom-role="stat-grid-label"], [data-gloom-role="stat-grid-value"]')];
        const clipped = !isVisible(cell) || parts.some((part) => {
          const rect = part.getBoundingClientRect();
          return !isVisible(part) || part.scrollWidth > part.clientWidth + 1
            || rect.left < bounds.left - 1 || rect.right > bounds.right + 1
            || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1;
        });
        return clipped ? [cell.querySelector('[data-gloom-role="stat-grid-label"]')?.textContent?.trim()].filter(Boolean) : [];
      });
      for (const node of semanticUi.filter((node) => node.role === "figure-layout" && node.metadata)) {
        node.metadata.omitted = [...(node.metadata.omitted ?? []), ...clippedFigures];
      }
      const clippedCards = [...root.querySelectorAll('[data-gloom-role="quote-monitor-card"]')].flatMap((card) => {
        const bounds = card.getBoundingClientRect();
        const symbol = card.getAttribute("data-gloom-symbol") || normalize(card.textContent).split(" ")[0] || "Card";
        const parts = [
          ["price", card.querySelector('[data-gloom-role="quote-monitor-price"]')],
          ["extended", card.querySelector('[data-gloom-role="quote-monitor-extended"]')],
        ];
        return parts.flatMap(([partName, element]) => {
          if (!(element instanceof HTMLElement)) return [];
          const rect = element.getBoundingClientRect();
          const clipped = !isVisible(element)
            || rect.left < bounds.left - 1 || rect.right > bounds.right + 1
            || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1
            || element.scrollWidth > element.clientWidth + 1;
          return clipped ? [symbol + " " + partName] : [];
        });
      });
      if (clippedCards.length > 0) {
        semanticUi.push({
          id: "quote-monitor-card-clip",
          role: "figure-layout",
          label: "Quote Monitor",
          metadata: {
            figures: clippedCards.map((label) => ({ label, value: "" })),
            omitted: clippedCards,
          },
        });
      }
      const rows = [];
      const truncationReasons = new Set();
      const scrollReasons = (${scrollTruncationReasons.toString()});
      const readTableRows = (${readRenderedTableRows.toString()});
      const semanticTableFor = (${semanticTableFor.toString()});
      const visibleTables = [...root.querySelectorAll('[data-gloom-role="data-table"]')].filter(isVisible);
      // Each drawn table's own node: never another table's at the same index.
      const semanticTableOf = (table) => semanticTableFor(table.getAttribute("data-gloom-ui-node"), visibleTables.indexOf(table), semanticTables);
      // A table that publishes every row has nothing cut from a report, whatever the viewport shows.
      const reportedRowsOf = (table) => {
        const node = semanticTableOf(table);
        const metadata = node && node.metadata;
        return metadata && Array.isArray(metadata.rows) ? metadata.rows : null;
      };
      const reportedTables = new Set(visibleTables.filter((table) => reportedRowsOf(table)));
      const reportRows = [];
      const reportTruncationReasons = new Set();
      const inReportedTable = (element) => {
        const table = element.closest('[data-gloom-role="data-table"]');
        return !!table && reportedTables.has(table);
      };
      const managesRows = (element) => element.getAttribute("data-gloom-role") === "data-table-body-scroll";
      const markScrollTruncation = (element) => {
        if (!(element instanceof HTMLElement) || !isVisible(element)) return;
        const metrics = {
          scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
          scrollLeft: element.scrollLeft,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          // A table's vertical spacer includes virtual rows. Its scrollbar
          // attribute allows a bar, but does not prove that a bar is drawn.
          scrollbarY: false,
          scrollbarX: managesRows(element) && element.getAttribute("data-gloom-scrollbar-x") === "visible",
        };
        const table = element.closest('[data-gloom-role="data-table"]');
        const total = table ? semanticTableOf(table)?.metadata?.rowCount : undefined;
        const rowCountAnnouncesCut = typeof total === 'number' && total > [...element.querySelectorAll('[data-gloom-role="data-table-row"]')].filter(isVisible).length;
        const rowsAnnounced = managesRows(element) && (element.hasAttribute('data-gloom-shot-table-overflow') || rowCountAnnouncesCut);
        scrollReasons(metrics, rowsAnnounced).forEach((reason) => truncationReasons.add(reason));
        if (!inReportedTable(element)) scrollReasons(metrics).forEach((reason) => reportTruncationReasons.add(reason));
      };
      [...root.querySelectorAll(
        '[data-gloom-scrollbar-x="visible"], [data-gloom-scrollbar-y="visible"], [data-gloom-role="data-table-body-scroll"]',
      )].forEach(markScrollTruncation);
      const cutColumns = [];
      visibleTables
        .forEach((table, tableIndex) => {
          const tableNode = semanticTableOf(table);
          const tableMetadata = tableNode && tableNode.metadata || {};
          const semanticColumns = Array.isArray(tableMetadata.columns) ? tableMetadata.columns : [];
          const headerCells = [...table.querySelectorAll('[data-gloom-role="data-table-header-cell"]')];
          const headers = headerCells.map((cell) => normalize(cell.innerText));
          // A column drawn past the edge of the table's viewport, whole or in part, is one the picture cut.
          const scroller = table.querySelector('[data-gloom-role="data-table-body-scroll"]');
          if (scroller instanceof HTMLElement) {
            const box = scroller.getBoundingClientRect();
            const left = Math.max(0, box.left);
            const right = Math.min(window.innerWidth, box.left + scroller.clientWidth);
            headerCells.forEach((cell, cellIndex) => {
              const rect = cell.getBoundingClientRect();
              if (rect.width <= 0 || (rect.left >= left - 1 && rect.right <= right + 1)) return;
              // A centred header is padded with spaces (FA's "      FY2024      ").
              const label = normalize((semanticColumns[cellIndex] || {}).label) || headers[cellIndex] || String(cellIndex + 1);
              if (!cutColumns.includes(label)) cutColumns.push(label);
            });
          }
          const drawn = readTableRows(table, tableIndex, semanticColumns, isVisible);
          if (drawn.clipped) {
            truncationReasons.add("one or more cells are visibly clipped");
            if (!reportedTables.has(table)) reportTruncationReasons.add("one or more cells are visibly clipped");
          }
          drawn.rows.forEach((captured) => {
            rows.push(captured);
            if (!reportedTables.has(table)) reportRows.push(captured);
          });
          const reported = reportedRowsOf(table);
          if (!reported) return;
          reported.forEach((row, rowIndex) => {
            const cells = Array.isArray(row && row.cells) ? row.cells.filter((cell) => cell && cell.text) : [];
            if (cells.length === 0) return;
            reportRows.push({
              tableIndex,
              rowIndex,
              ...(typeof row.key === "string" ? { key: row.key } : {}),
              selected: row.selected === true,
              ...(row.section === true ? { section: true } : {}),
              cells,
            });
          });
        });
      // Panes that lay out entries as prose rather than a table, such as the
      // 8-K feed, mark each entry as a row so the capture can count it.
      if (rows.length === 0) {
        [...root.querySelectorAll('[data-gloom-role="desktop-list-row"], [data-gloom-row="true"]')]
          .filter(isVisible)
          .forEach((row, rowIndex) => {
            const text = normalize(row.innerText);
            if (!text) return;
            rows.push({
              tableIndex: 0,
              rowIndex,
              selected: row.getAttribute("data-selected") === "true",
              cells: [{ columnLabel: "Row", text }],
            });
          });
      }
      const isEmptyChart = (el) => el.getAttribute("data-gloom-role") === "composite-chart-empty";
      const hasPopulatedChart = [...root.querySelectorAll('[data-gloom-role="composite-chart-panel"]')].some(isVisible);
      // A secondary empty chart sitting beside populated table rows or another plotted chart does not
      // make a mixed-content pane empty; a standalone empty chart with no rows or plotted panels does.
      const ignoreSecondaryEmptyChart = rows.length > 0 || hasPopulatedChart;
      const secondaryEmptyChartText = ignoreSecondaryEmptyChart
        ? [...root.querySelectorAll('[data-gloom-role="composite-chart-empty"]')].filter(isVisible).map((el) => normalize(el.innerText)).filter(Boolean)
        : [];
      return {
        visibleText: root.innerText || "",
        // What the visible text fields hold, which innerText leaves out: OVME's Underlying is one.
        fieldValues: [...root.querySelectorAll("input, textarea")]
          .filter((field) => isVisible(field) && field.type !== "password" && field.type !== "hidden")
          .map((field) => normalize(field.value))
          .filter(Boolean),
        footerText: [...root.querySelectorAll('[data-gloom-role="pane-footer"]')]
          .map((footer) => normalize(footer.innerText))
          .filter(Boolean)
          .join(" "),
        footerNotes: [...root.querySelectorAll('[data-gloom-role="pane-footer-notes"]')]
          .map((note) => normalize(note.innerText))
          .filter(Boolean),
        secondaryEmptyChartText,
        visibleKeyValues: (${readVisibleKeyValues.toString()})(root),
        readerLines: (${readReaderLines.toString()})(root),
        surfaces: [...root.querySelectorAll('[data-gloom-surface-renderer]')].filter(isVisible).map((element) => ({
          renderer: element.getAttribute("data-gloom-surface-renderer") || "",
          state: element.getAttribute("data-gloom-surface-state") || "",
        })),
        error: window.__GLOOM_CLI_SHOT_ERROR__ || "",
        loadingStateDetected: root.querySelector('[data-gloom-status="loading"]') !== null,
        errorStateDetected: root.querySelector('[data-gloom-status="error"]') !== null,
        // An empty sub-section off screen, such as a ticker's news list below
        // the fold, or a secondary empty chart beside populated rows, does not make the captured view empty.
        emptyStateDetected: [...root.querySelectorAll('[data-gloom-status="empty"]')].some((el) =>
          isVisible(el) && (!ignoreSecondaryEmptyChart || !isEmptyChart(el))),
        // A body that shows one empty or failed state and only its chrome
        // beside it reads as the state's words, not as its filters' labels.
        emptyStateText: (() => {
          const body = root.querySelector('[data-gloom-role="pane-body"]') || root;
          const states = [...body.querySelectorAll('[data-gloom-ui="empty-state"]')].filter(isVisible);
          if (states.length !== 1) return [];
          const chrome = '[data-gloom-role="query-bar"], [data-gloom-role="data-table-header-row"], [data-gloom-role="tab-list"], [data-gloom-role="page-stack-header"], [data-gloom-role="pane-footer"], [data-gloom-role="pane-footer-notes"], [data-gloom-ui="empty-state"]';
          const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const parent = node.parentElement;
            if (!normalize(node.textContent) || !parent || parent.closest(chrome) || !isVisible(parent)) continue;
            return [];
          }
          return [...states[0].children]
            .filter((child) => isVisible(child) && !child.querySelector('button, [role="button"]'))
            .map((child) => normalize(child.innerText))
            .filter(Boolean);
        })(),
        // What each visible error and empty state says, for the Reason a strict capture gives.
        stateText: (() => {
          const said = (status) => [...new Set([...root.querySelectorAll('[data-gloom-status="' + status + '"]')]
            // The innermost: a pane's status body holds the state it draws.
            .filter((state) => isVisible(state)
              && (status !== "empty" || !ignoreSecondaryEmptyChart || !isEmptyChart(state))
              && !state.querySelector('[data-gloom-status="' + status + '"]'))
            .map((state) => {
              const parts = state.children.length > 0 ? [...state.children] : [state];
              return parts
                .filter((part) => isVisible(part) && !part.matches('button, [role="button"]') && !part.querySelector('button, [role="button"]'))
                .map((part) => normalize(part.innerText))
                .filter(Boolean)
                // A title and its message read as two sentences.
                .reduce((text, part) => !text ? part : /[.!?:]$/.test(text) ? text + " " + part : text + ". " + part, "");
            })
            .filter(Boolean))].slice(0, 3);
          const error = said("error");
          const empty = said("empty");
          return { ...(error.length ? { error } : {}), ...(empty.length ? { empty } : {}) };
        })(),
        contentFigures: (${countContentFigures.toString()})(root, isVisible),
        cutColumns,
        // The shared sign-in wall and the Pro lock prompt every gated pane draws.
        accessGate: [...root.querySelectorAll('[data-gloom-ui="sign-in-wall"]')].some(isVisible) ? "sign-in"
          : [...root.querySelectorAll('[data-gloom-ui="pro-lock"]')].some(isVisible) ? "pro" : "",
        // The partner's plan the locks name (data-gloom-lock-plan), when every visible one names the same.
        partnerLock: (() => {
          const locks = [...root.querySelectorAll('[data-gloom-ui="pro-lock"]')].filter(isVisible);
          const plans = [...new Set(locks.map((lock) => lock.getAttribute("data-gloom-lock-plan") || ""))];
          return locks.length > 0 && plans.length === 1 && plans[0] ? { plan: plans[0], text: locks.map((lock) => normalize(lock.innerText)) } : null;
        })(),
        signInGate: [...root.querySelectorAll('[data-gloom-sign-in]')].find(isVisible)?.getAttribute("data-gloom-sign-in"),
        signInWallText: normalize([...root.querySelectorAll('[data-gloom-ui="sign-in-wall"]')].find(isVisible)?.innerText ?? ""),
        rows,
        truncated: truncationReasons.size > 0,
        truncationReasons: [...truncationReasons],
        ...(reportedTables.size > 0 ? { reportRows, reportTruncationReasons: [...reportTruncationReasons] } : {}),
        tableRowTotals: visibleTables.map((table) => {
          const node = semanticTableOf(table);
          const metadata = node && node.metadata;
          return metadata && typeof metadata.rowCount === "number" ? metadata.rowCount : null;
        }),
        semanticUi,
      };
    })`,
    returnByValue: true,
  }) as {
    result?: {
      value?: {
        visibleText?: string;
        fieldValues?: unknown;
        footerText?: string;
        footerNotes?: unknown;
        secondaryEmptyChartText?: unknown;
        visibleKeyValues?: Array<{ label: string; text: string; value?: string; detail?: string }>;
        readerLines?: unknown;
        surfaces?: DesktopPaneShotSurface[];
        error?: string;
        loadingStateDetected?: boolean;
        errorStateDetected?: boolean;
        emptyStateDetected?: boolean;
        emptyStateText?: string[];
        stateText?: { error?: unknown; empty?: unknown };
        contentFigures?: number;
        cutColumns?: unknown;
        accessGate?: string;
        partnerLock?: { plan?: unknown; text?: unknown } | null;
        signInGate?: string;
        signInWallText?: string;
        rows?: DesktopPaneShotRenderedRow[];
        truncated?: boolean;
        truncationReasons?: string[];
        reportRows?: DesktopPaneShotRenderedRow[];
        reportTruncationReasons?: string[];
        tableRowTotals?: Array<number | null>;
        semanticUi?: RemoteUiNodeSnapshot[];
      };
    };
  };
  const value = result.result?.value;
  if (value?.error) throw new Error(value.error);
  const visibleText = (value?.visibleText ?? "").replace(/\s+/g, " ").trim();
  const footerNotes = Array.isArray(value?.footerNotes) ? value.footerNotes.filter((note): note is string => typeof note === "string") : [];
  const secondaryEmptyChartText = Array.isArray(value?.secondaryEmptyChartText)
    ? value.secondaryEmptyChartText.filter((text): text is string => typeof text === "string")
    : [];
  const ignoredMarkerText = [...footerNotes, ...secondaryEmptyChartText, ...(captureStatus ? [captureStatus] : [])];
  const markers = paneStateMarkers(visibleText, ignoredMarkerText);
  const loadingStateMarkers = markers.loading;
  const errorStateMarkers = markers.error;
  const emptyStateMarkers = markers.empty;
  const accessGate: PaneAccessGate | null = value?.accessGate === "sign-in" || value?.accessGate === "pro" ? value.accessGate
    : markers.signIn ? "sign-in" : markers.pro ? "pro" : null;
  // Only the drawn locks, with no Gloom Pro wording beside them, are the partner's.
  const lockedPlan = accessGate === "pro" && value?.accessGate === "pro" && !markers.pro && !markers.signIn ? value.partnerLock : null;
  const partnerLock = typeof lockedPlan?.plan === "string" && lockedPlan.plan && Array.isArray(lockedPlan.text)
    ? { plan: lockedPlan.plan, text: lockedPlan.text.filter((line): line is string => typeof line === "string" && line.length > 0) } : null;
  const signInGate = value?.signInGate;
  const rows = Array.isArray(value?.rows) ? value.rows : [];
  const textShowsEllipsis = rows.some((row) => row.cells.some((cell) => /\u2026|\.\.\./.test(cell.text)));
  const truncationReasons = Array.isArray(value?.truncationReasons)
    ? value.truncationReasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  if (textShowsEllipsis && !truncationReasons.includes("one or more cells are visibly clipped")) {
    truncationReasons.push("one or more cells are visibly clipped");
  }
  const visibleLines = (value?.visibleText ?? "").split("\n")
    .map((line) => line.replace(/\u00a0/g, " ").trimEnd())
    .filter((line) => line.trim().length > 0);
  const fieldValues = Array.isArray(value?.fieldValues) ? value.fieldValues.filter((field): field is string => typeof field === "string") : [];
  return {
    visibleText,
    ...(fieldValues.length > 0 ? { fieldValues } : {}),
    visibleLines,
    ...(Array.isArray(value?.readerLines) ? { readerLines: value.readerLines.filter((line): line is string => typeof line === "string" && line.trim() !== "") } : {}),
    footerText: typeof value?.footerText === "string" ? value.footerText : "",
    visibleKeyValues: Array.isArray(value?.visibleKeyValues) ? value.visibleKeyValues : [],
    ...(Array.isArray(value?.surfaces) && value.surfaces.length > 0 ? { surfaces: value.surfaces } : {}),
    rows,
    truncated: value?.truncated === true || textShowsEllipsis,
    truncationReasons,
    ...(Array.isArray(value?.reportRows) ? {
      reportRows: value.reportRows,
      reportTruncationReasons: (value.reportTruncationReasons ?? []).filter((reason): reason is string => typeof reason === "string"),
    } : {}),
    ...(Array.isArray(value?.tableRowTotals) && value.tableRowTotals.length > 0 ? {
      tableRowTotals: value.tableRowTotals.map((total) => typeof total === "number" && Number.isFinite(total) ? total : null),
    } : {}),
    loadingStateDetected: value?.loadingStateDetected === true || loadingStateMarkers.length > 0,
    errorStateDetected: value?.errorStateDetected === true || errorStateMarkers.length > 0,
    errorStateMarkers,
    emptyStateDetected: value?.emptyStateDetected === true || emptyStateMarkers.length > 0,
    emptyStateMarkers,
    ...(Array.isArray(value?.emptyStateText) && value.emptyStateText.length > 0
      ? { emptyStateText: value.emptyStateText.filter((line): line is string => typeof line === "string" && line.length > 0) } : {}),
    accessGate,
    ...(partnerLock ? { partnerLock } : {}),
    ...(signInGate === "verify-email" || signInGate === "pro" || signInGate === "free" ? { signInGate } : {}),
    ...(typeof value?.signInWallText === "string" && value.signInWallText.trim() ? { signInWallText: value.signInWallText.replace(/\s+/g, " ").trim() } : {}),
    ...shotStateText(value?.stateText),
    ...(typeof value?.contentFigures === "number" ? { contentFigures: value.contentFigures } : {}),
    ...(Array.isArray(value?.cutColumns) && value.cutColumns.length > 0
      ? { cutColumns: value.cutColumns.filter((label): label is string => typeof label === "string" && label.length > 0) } : {}),
    semanticUi: Array.isArray(value?.semanticUi) ? value.semanticUi : [],
  };
}
