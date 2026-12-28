import { SHOT_REQUEST_REFUSED, SHOT_UNAVAILABLE } from "../../api-client/errors";
import { CLI_EXIT_CODES } from "../exit-codes";
import { CHART_COMPOSER_PANE_ID } from "../../types/config";
import { isRecord } from "../../utils/guards";
import { parsePublicTickerKey } from "../../utils/exchanges";
import type { DesktopPaneShotPayload } from "../desktop-pane-shot";
import type { ResolvedPaneFunction } from "./resolver";
import type { RemoteUiNodeSnapshot } from "../../remote/types";
import { accessGateSentence, accessGateStatus } from "./access-gate";
import { isDataPaneForDomFallback } from "./capabilities";
import { paneEvidenceGaps, paneEvidenceMismatches, paneScreenshotEvidenceHook } from "./screenshot-evidence";
import { collectShotSymbols } from "./data";
import { renderedReportNotices } from "./report-notices";
import { financialRatioRenderMismatches, financialRatioShotGap, shotRatioTab } from "./financial-ratio-shot";
import { PERIOD_END_ROW_ID } from "../../utils/financial-statements";
import { paneFitsRows, COLLECTION_PANE_IDS } from "./screenshot-payload";
import { stripDesktopShotCredentials } from "./screenshot-bridge";
import type { PaneScreenshotExpectedSelection, PaneScreenshotReadinessSignals, PaneScreenshotResult } from "./screenshot-types";
import { financialText } from "../../plugins/builtin/equities/ticker-detail/financials/display";
import {
  shotDataEvidenceFor,
  shotUnavailableSymbols,
  shotGraphKind,
  shotSemanticRowCount,
  shotExpectedText,
  shotFinancialText,
} from "./screenshot-data-evidence";
import { shotExpectedChart, chartEvidenceMismatchesFor, intradayChartEvidenceMismatchesFor } from "./screenshot-chart-evidence";
import type { DesktopPaneShotRenderedRow, DesktopPaneShotRenderResult } from "../desktop-pane-shot-state";

/** Escapes `text` for use inside a regular expression. */
function regexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `token` as a whole: not inside a longer word or number ("8058:JPX" in "18058:JPX", "1.2" in "1.25"). */
function showsToken(visible: string, token: string, notBefore = "", notAfter = ""): boolean {
  const before = /^[\p{L}\p{N}]/u.test(token) ? `(?<![\\p{L}\\p{N}${notBefore}]|\\p{N}[.,])` : "";
  const after = /[\p{L}\p{N}]$/u.test(token) ? `(?![\\p{L}\\p{N}${notAfter}]|[.,]\\p{N})` : "";
  return new RegExp(`${before}${regexLiteral(token)}${after}`, "u").test(visible);
}

/**
 * Whether a capture's text shows `value` as a whole token: a listing as
 * written, or by its bare code where a chart legend names it so ("8053 Close ·
 * Sumitomo" for 8053:JPX), never as part of another listing or a price
 * ("8053:TWSE", "¥8,053.00", "8053.5"), and a listing saved under its MIC by
 * its venue's code (9992:XHKG as 9992:HKEX). Five names in a CMP title fold to
 * "+2", and the legend was the only place the other two showed, so a good
 * picture read "not usable".
 */
function shotShowsText(visibleText: string, value: string): boolean {
  const visible = visibleText.toLowerCase();
  if (showsToken(visible, value.toLowerCase())) return true;
  const { symbol, exchange } = parsePublicTickerKey(value);
  if (!exchange || !symbol || !value.includes(":")) return false;
  // A listing saved under its MIC (9992:XHKG) is shown by its venue's code (9992:HKEX).
  return showsToken(visible, `${symbol}:${exchange}`.toLowerCase()) || showsToken(visible, symbol.toLowerCase(), ":.$¥€£", ":");
}

function isPaneScreenshotUsable(signals: PaneScreenshotReadinessSignals): boolean {
  return !signals.refused
    && !signals.blankColumns?.length
    && (signals.interactive || signals.confirmedEmpty || ((signals.rowCount > 0 || signals.contentShown === true) && !signals.emptyStateDetected))
    && !signals.loadingStateDetected
    && !signals.errorStateDetected
    && signals.complete
    && !signals.semanticMismatch
    && (!signals.requiresStructuredDataEvidence || signals.hasStructuredDataEvidence);
}

/**
 * The words after `Status` in a capture's text output: why it is not
 * complete, empty, matching its data or usable, `partial: 2 stale`. Empty when
 * nothing is wrong.
 */
export function shotStatusIssues(
  data: Pick<PaneScreenshotResult, "empty" | "complete" | "gaps" | "semanticMismatch" | "usable"> & {
    render: Pick<PaneScreenshotResult["render"], "accessGate">;
  },
): string[] {
  const gated = data.render.accessGate && (data.empty || !data.usable) ? data.render.accessGate : null;
  return [
    gated ? accessGateStatus(gated) : data.empty ? "empty" : null,
    // A gate already says why a report is not whole.
    data.complete ? null : data.gaps ? `partial: ${data.gaps}` : gated ? null : "partial",
    data.semanticMismatch ? "does not match the data" : null,
    data.usable ? null : "not usable",
  ].filter((issue): issue is string => issue != null);
}

/**
 * For a pane that grows to fit its rows, the rows its table reports (every
 * one, `reportEveryRow`) and how many of them the image shows, by key;
 * section headers count in neither. For any other pane whose tables hold more
 * rows than the image draws, the rows drawn of all they hold ("36 of 76").
 * Null when the image holds every row, or no table says how many it holds.
 */
function shotTableRows(
  resolved: Pick<ResolvedPaneFunction, "pane" | "instance">,
  render: Pick<DesktopPaneShotRenderResult, "rows" | "reportRows" | "tableRowTotals">,
): { shown: number; total: number } | null {
  if (!paneFitsRows(resolved) || !render.reportRows?.length) return cutTableRows(render);
  const reported = render.reportRows.filter((row) => !row.section && row.key);
  if (reported.length === 0) return null;
  const drawn = new Set(render.rows.flatMap((row) => row.key ? [`${row.tableIndex}:${row.key}`] : []));
  return { shown: reported.filter((row) => drawn.has(`${row.tableIndex}:${row.key}`)).length, total: reported.length };
}

/** The rows drawn of all the visible tables hold, for the tables that say how many; null when nothing is left out. */
function cutTableRows(render: Pick<DesktopPaneShotRenderResult, "rows" | "tableRowTotals">): { shown: number; total: number } | null {
  let shown = 0, total = 0;
  for (const [tableIndex, rows] of (render.tableRowTotals ?? []).entries()) {
    if (rows === null) continue;
    total += rows;
    shown += render.rows.filter((row) => row.tableIndex === tableIndex).length;
  }
  return total > shown ? { shown, total } : null;
}

/**
 * CLI exit code for `shot`: strict mode fails any unusable shot; default mode fails empty unusable views
 * (such as an empty chart showing "Add a series to start the chart") while leaving populated views at 0.
 */
export function shotExitCode(
  result: Pick<PaneScreenshotResult, "usable" | "rowCount" | "render">,
  strict: boolean,
): number {
  if (strict && !result.usable) return CLI_EXIT_CODES.unusableShot;
  if (!result.usable && result.render.emptyStateDetected && result.rowCount === 0) return CLI_EXIT_CODES.error;
  return CLI_EXIT_CODES.ok;
}

/** What a rendered capture shows, and whether it is fit to use. */
export function assessPaneScreenshot(
  resolved: ResolvedPaneFunction,
  payload: DesktopPaneShotPayload,
  render: DesktopPaneShotRenderResult,
  rawArg: string,
  outputPath: string,
): PaneScreenshotResult {
  const evidenceHook = paneScreenshotEvidenceHook(resolved);
  // The sizer carries portfolio members to value holdings and the earnings board
  // to mark them, but each shows only what its argument asks for.
  const symbols = evidenceHook?.symbols?.({ resolved, payload })
    ?? (resolved.pane.id === "kelly-sizer" || resolved.pane.id === "earnings-calendar" ? collectShotSymbols(resolved, rawArg)
      : payload.financials.map(([symbol]) => symbol));
  const usesLiveDomEvidence = resolved.capability.screenshotReadiness === "live-dom" && !evidenceHook;
  const rowCount = usesLiveDomEvidence
    ? liveDomRowCount(render)
    : shotSemanticRowCount(resolved, payload, render.semanticUi);
  const unavailableSymbols = usesLiveDomEvidence
    ? []
    : shotUnavailableSymbols(resolved, payload, render.semanticUi);
  const figureGaps = essentialFigureMismatches(render);
  // A view that drew part of its data (OVDV with 4 of 7 expiries ready) says what it left out.
  const gaps = usesLiveDomEvidence ? null : paneEvidenceGaps(resolved, payload, render.semanticUi);
  const complete = unavailableSymbols.length === 0 && figureGaps.length === 0 && !gaps;
  const financial = shotFinancialText(resolved, payload);
  const expectedText = shotExpectedText(resolved, symbols, payload, financial);
  // A text field's value is on screen too (OVME's Underlying SPY), though not in the page's text. It is read
  // for this check alone: what a reader typed in a field never reaches the result, its JSON or its print.
  const { fieldValues, ...shownRender } = render;
  const normalizedVisibleText = [render.visibleText, ...fieldValues ?? []].join(" ").toLowerCase();
  const periodEnd = financial?.periodEnd;
  const periodCell = periodEnd && render.rows.find(({ key }) => key === PERIOD_END_ROW_ID)?.cells.find((cell) => cell.columnId === periodEnd.columnId);
  const missingExpectedText = expectedText.filter((value) => value === periodEnd?.text
    ? periodCell?.text.trim() !== value : !shotShowsText(normalizedVisibleText, value));
  const expectedSelections = shotExpectedSelections(resolved);
  const missingExpectedSelections = missingActiveTabSelections(
    render.semanticUi,
    expectedSelections,
  );
  const expectedChart = shotExpectedChart(resolved, payload);
  const dataEvidence = shotDataEvidenceFor(resolved, payload, render.semanticUi);
  const chartEvidenceMismatches = [
    ...(expectedChart ? chartEvidenceMismatchesFor(render.semanticUi, expectedChart) : []),
    ...intradayChartEvidenceMismatchesFor(resolved, payload, render.semanticUi),
    ...paneEvidenceMismatches(resolved, payload, render),
    ...financialRatioRenderMismatches(resolved, payload, render),
    ...earningsQuarterCellMismatches(resolved, render.rows, render.semanticUi ?? []),
    // The 2D grid that stands in for a sheet too few expiries can make draws every quoted value: no picture of the
    // 3D surface asked for, so not usable, but neither empty nor at odds with the data.
    ...surfaceNotDrawnMismatches(render).filter((gap) => gap !== SURFACE_GRID_STAND_IN),
    ...figureGaps,
  ];
  const standIn = surfaceNotDrawnMismatches(render).includes(SURFACE_GRID_STAND_IN);
  const semanticMismatch = missingExpectedText.length > 0
    || missingExpectedSelections.length > 0
    || chartEvidenceMismatches.length > 0;
  // Layouts and the other panes that are surfaces to operate have no rows to count: a capture of one is not empty for that.
  const interactive = !isDataPaneForDomFallback(resolved.pane);
  // A pane that marks no rows, labeled values or plotted values (DIAG's prose, CORR's matrix over the
  // symbols it chose itself) is read by the figures its body shows; one whose data is checked another way is not,
  // nor one that locks or walls off any of it: what shows beside a Pro lock is not the pane asked for.
  const contentShown = rowCount === 0 && !evidenceHook && !requiresStructuredDataEvidence(resolved) && !render.accessGate
    && (shotShowsContent(render) || (render.semanticUi ?? []).some((node) => node.role === "reader-content"));
  // The capture's refusal of a request (chat, a team's) drawn where the pane's content goes is not the pane.
  const refused = shotShowsRefusal(render);
  // A column with no value in any row is data the pane lost, as Market Movers' VOL and V/AVG did before the open.
  // A statement's period-end row dates every column, one with no figure in it too, so it is not read as a value.
  const blankColumns = interactive ? [] : shotBlankColumns(render.rows.filter((row) => row.key !== PERIOD_END_ROW_ID));
  // A column past the edge of its table is data the picture left out (AUCT's after view at 720px lost +5D, +20D and the CUSIP).
  // It is a warning, not a reason the picture is unusable, while nineteen panes still cut one at 720px.
  const cutColumns = interactive ? [] : cleanColumnLabels(render.cutColumns ?? []);
  const empty = render.loadingStateDetected
    || render.errorStateDetected
    || refused
    || (!interactive && (render.emptyStateDetected || (rowCount === 0 && !contentShown)))
    || semanticMismatch;
  const usable = !standIn && isPaneScreenshotUsable({
    interactive,
    rowCount,
    contentShown,
    confirmedEmpty: rowCount === 0 && render.emptyStateDetected && !render.accessGate
      && (render.semanticUi ?? []).some((node) => node.role === "pane-empty-result"),
    refused,
    loadingStateDetected: render.loadingStateDetected,
    errorStateDetected: render.errorStateDetected,
    emptyStateDetected: render.emptyStateDetected,
    complete,
    semanticMismatch,
    requiresStructuredDataEvidence: requiresStructuredDataEvidence(resolved),
    hasStructuredDataEvidence: dataEvidence !== null,
    blankColumns,
  });
  const unusableReason = usable
    ? null
    : refused ? refusedShotReason(resolved)
    : shotUnusableReasonFor(resolved, payload, render, unavailableSymbols, semanticMismatch, blankColumns, gaps);
  const tableRows = shotTableRows(resolved, render);
  const notices = [
    ...renderedReportNotices(render.semanticUi ?? []).notices,
    ...(render.statusLineClipped ? ["The as-of status line is clipped."] : []),
    ...unquotedHoldingsNotice(resolved, payload),
    ...(render.surfaces?.some((surface) => surface.renderer === "software")
      ? ["The 3D surface was drawn by the software renderer: this browser has no WebGL."] : []),
  ];
  return {
    kind: "pane-screenshot",
    target: resolved.token,
    capability: {
      id: resolved.capability.id,
      botSafe: resolved.capability.botSafe,
      outputKind: resolved.capability.outputKind,
      reportReadiness: resolved.capability.reportReadiness,
      screenshotReadiness: resolved.capability.screenshotReadiness,
    },
    symbols,
    options: stripDesktopShotCredentials(resolved.options),
    rowCount,
    empty,
    complete,
    unavailableSymbols,
    ...(gaps ? { gaps } : {}),
    semanticMismatch,
    usable,
    unusableReason,
    ...(refused ? { refused: true as const } : {}),
    ...(blankColumns.length > 0 ? { blankColumns } : {}),
    ...(cutColumns.length > 0 ? { cutColumns: [...cutColumns] } : {}),
    dataEvidence,
    ...(notices.length > 0 ? { notices } : {}),
    ...(tableRows ? { tableRows } : {}),
    outputPath,
    render: {
      ...stripDesktopShotCredentials(shownRender),
      expectedText,
      missingExpectedText,
      expectedSelections,
      missingExpectedSelections,
      expectedChart,
      chartEvidenceMismatches,
    },
  };
}

/**
 * The holdings of a portfolio or watchlist capture no source quoted (an
 * over-the-counter name none carries), whose rows show no price: "No quote
 * for KISB; its row shows no price."
 */
function unquotedHoldingsNotice(resolved: ResolvedPaneFunction, payload: DesktopPaneShotPayload): string[] {
  if (!COLLECTION_PANE_IDS.has(resolved.pane.id)) return [];
  const unquoted = payload.financials.flatMap(([symbol, financials]) => (
    !financials.quote && financials.priceHistory.length === 0 && financials.annualStatements.length === 0 ? [symbol] : []
  ));
  if (unquoted.length === 0) return [];
  return [`No quote for ${unquoted.join(", ")}; ${unquoted.length === 1 ? "its row shows" : "their rows show"} no price.`];
}

/**
 * Blocks with a figure a pane's body shows outside its controls, chrome,
 * charts and labels (`countContentFigures`) that make it data: a form's hint
 * ("Up to 4 letters"), a page counter or a date beside an empty message is
 * fewer.
 */
const MIN_CONTENT_FIGURES = 4;

/** Whether the body shows figures enough to be data, for a pane that marks no rows. */
function shotShowsContent(render: Pick<DesktopPaneShotRenderResult, "contentFigures">): boolean {
  return (render.contentFigures ?? 0) >= MIN_CONTENT_FIGURES;
}

/**
 * Whether the pane drew the capture's refusal of a request it made (CHAT's
 * channels, TheBuildout's plan): the proxy's answer, or what a pane says in
 * its place. Every capture's shell asks for reads the proxy refuses (a team's,
 * notes), which a pane drawing its own content never shows.
 */
function shotShowsRefusal(render: Pick<DesktopPaneShotRenderResult, "visibleText">): boolean {
  return render.visibleText.includes(SHOT_REQUEST_REFUSED) || render.visibleText.includes(SHOT_UNAVAILABLE);
}

/** Why a capture that drew the refusal is not the pane, and where to see it. */
function refusedShotReason(resolved: Pick<ResolvedPaneFunction, "token">): string {
  return `${resolved.token} is not available in screenshots: the capture does not send the requests it reads its content with. `
    + `Open ${resolved.token} in the app.`;
}

function requiresStructuredDataEvidence(resolved: ResolvedPaneFunction): boolean {
  return paneScreenshotEvidenceHook(resolved) !== null || [
    "price-chart",
    "intraday-price-chart",
    "price-comparison",
    "fundamental-series",
    "financial-statements",
  ].includes(resolved.capability.id);
}

const PLACEHOLDER_VALUE = /^(?:[-\u2013\u2014]+|n\/?a)?$/i;

function earningsQuarterCellMismatches(
  resolved: ResolvedPaneFunction,
  rows: readonly DesktopPaneShotRenderedRow[],
  semanticUi: readonly RemoteUiNodeSnapshot[],
): string[] {
  if (resolved.pane.id !== "corporate-actions" && resolved.pane.id !== "earnings-estimates") return [];
  const surprises = semanticUi.find((node) => node.role === "earnings-quarter-comparisons")?.metadata?.surprises;
  return rows.flatMap((row) => {
    if (row.section || !row.cells.some((cell) => cell.columnId === "period" && cell.columnLabel === "QUARTER")) return [];
    const name = row.key ?? `quarter ${row.rowIndex + 1}`;
    const blank = row.cells.filter((cell) => ["eps", "estimate"].includes(cell.columnId ?? "")
      && !cell.mayBeBlank && PLACEHOLDER_VALUE.test(cell.text.trim()));
    const issues = blank.length ? [`${namedColumns(blank.map((cell) => cell.columnLabel))} missing for ${name}`] : [];
    const expected = row.key && isRecord(surprises) ? surprises[row.key] : undefined;
    const shown = row.cells.find((cell) => cell.columnId === "surprise")?.text.trim();
    if (typeof expected === "string" && shown !== expected) {
      issues.push(PLACEHOLDER_VALUE.test(shown ?? "")
        ? `SURPRISE missing for ${name}` : `SURPRISE for ${name} shows ${shown}, expected ${expected}`);
    }
    return issues;
  });
}

/**
 * Rows a table must draw before a column that is blank in all of them reads
 * as a column the pane lost, rather than a short list's gaps.
 */
const BLANK_COLUMN_MIN_ROWS = 3;

/**
 * The columns of a capture's tables whose every drawn row shows a placeholder
 * for a missing value ("—", "n/a"), by their headers, as Market Movers' VOL
 * and V/AVG did before the open. A column some rows leave empty is a sparse
 * marker (an event column), not a blank one, and neither is a column the pane
 * says can be blank (`mayBeBlank`: a value that comes after an event, such as
 * an upcoming report's move). A row the pane says does not owe the value (a
 * cell's `mayBeBlank`: ECO's ACTUAL before the release) is left out whatever
 * its cell shows, a dash or words of its own: an event's label under PERIOD and
 * a rule change's "Created" under Value are no period and no figure, and
 * neither fills the column for the rows that owe one. The column is blank when
 * every row that owes the value is, and there are at least
 * BLANK_COLUMN_MIN_ROWS of them. Section headers and tables of fewer than
 * BLANK_COLUMN_MIN_ROWS rows are not read.
 */
function shotBlankColumns(rows: readonly Pick<DesktopPaneShotRenderedRow, "tableIndex" | "cells" | "section">[]): string[] {
  const tables = new Map<number, Array<Pick<DesktopPaneShotRenderedRow, "cells">>>();
  for (const row of rows) {
    // A row drawn as one cell is a section header or a prose entry, not a row of the table's columns.
    if (row.section || row.cells.length < 2) continue;
    tables.set(row.tableIndex, [...tables.get(row.tableIndex) ?? [], row]);
  }
  const blank: string[] = [];
  for (const tableRows of tables.values()) {
    if (tableRows.length < BLANK_COLUMN_MIN_ROWS) continue;
    const columns = new Map<string, { label: string; placeholders: number; exempt: number; filled: boolean }>();
    for (const row of tableRows) {
      for (const cell of row.cells) {
        const key = cell.columnId ?? cell.columnLabel;
        const column = columns.get(key) ?? { label: cell.columnLabel, placeholders: 0, exempt: 0, filled: false };
        // A row that does not owe the value is neither a gap nor a value, whether its cell is a dash or says why.
        if (cell.mayBeBlank) column.exempt += 1;
        else if (PLACEHOLDER_VALUE.test(cell.text.trim())) column.placeholders += 1;
        else column.filled = true;
        columns.set(key, column);
      }
    }
    for (const { label, placeholders, exempt, filled } of columns.values()) {
      // Blank in every row that should have the value, and in enough of them to be no short list's gaps.
      const owed = tableRows.length - exempt;
      if (!filled && owed >= BLANK_COLUMN_MIN_ROWS && placeholders === owed && !blank.includes(label)) blank.push(label);
    }
  }
  return blank;
}

const namedColumns = (columns: readonly string[]) => columns.length === 1 ? columns[0]!
  : `${columns.slice(0, -1).join(", ")} and ${columns[columns.length - 1]}`;

/** "The VOL and V/AVG columns are blank in every row." */
function blankColumnsSentence(columns: readonly string[]): string {
  return `The ${namedColumns(columns)} column${columns.length === 1 ? " is" : "s are"} blank in every row.`;
}

/**
 * A column's header as the warning names it: a table that centres its
 * headers pads them with spaces (FA's `      FY2024      `).
 */
function cleanColumnLabels(labels: readonly string[]): string[] {
  return [...new Set(labels.map((label) => label.replace(/\s+/g, " ").trim()).filter(Boolean))];
}

/**
 * The warning a picture that cut columns at its table's edge carries, by
 * their headers: "The +5D BP, +20D BP and CUSIP columns are cut at this width:
 * a wider --width shows them." Null when it cut none.
 */
export function shotCutColumnsWarning(columns: readonly string[] | undefined): string | null {
  const named = cleanColumnLabels(columns ?? []);
  if (named.length === 0) return null;
  const one = named.length === 1;
  return `The ${namedColumns(named)} column${one ? " is" : "s are"} cut at this width: a wider --width shows ${one ? "it" : "them"}.`;
}

/**
 * What the pane's states said, quoted after the sentence that names the
 * state: ` It reads "Market movers temporarily unavailable. Try again in a
 * moment."` Empty when the capture read no words for it.
 */
function stateSaid(lines: readonly string[] | undefined): string {
  if (!lines?.length) return "";
  const quoted = lines.map((line) => `"${line}"`).join(" and ");
  return ` It reads ${quoted}${/[.!?]$/.test(lines[lines.length - 1]!) ? "" : "."}`;
}

/**
 * Count of plotted values or points reported by a `chart-data` evidence node.
 * Recognises `plottedValueCount`, `projectedPointCount`, and `series` /
 * `baseSeries` / `resolvedSeries` point counts (matching `plotsData`).
 */
export function chartNodePlottedCount(node: RemoteUiNodeSnapshot): number {
  if (node.role !== "chart-data" || !isRecord(node.metadata)) return 0;
  const metadata = node.metadata;
  if (typeof metadata.plottedValueCount === "number") return Math.max(0, metadata.plottedValueCount);
  if (typeof metadata.projectedPointCount === "number") return Math.max(0, metadata.projectedPointCount);
  const lists = [metadata.series, metadata.baseSeries, metadata.resolvedSeries].filter(Array.isArray);
  let best = 0;
  for (const list of lists) {
    let total = 0;
    for (const series of list) {
      if (isRecord(series) && typeof series.pointCount === "number") total += Math.max(0, series.pointCount);
    }
    if (total > best) best = total;
  }
  return best;
}

/**
 * What a live pane shows, counted: its table's rows; else the values its
 * chart plotted, as a chart pane counts them (RETURN's chart view, whose
 * figures above the bars are not its rows, and ChartComposer's projected
 * points); else, for a pane without a table such as a ticker overview, its
 * labeled values.
 */
function liveDomRowCount(render: Pick<DesktopPaneShotRenderResult, "rows" | "visibleKeyValues" | "semanticUi">): number {
  const plotted = (render.semanticUi ?? []).reduce((count, node) => count + chartNodePlottedCount(node), 0);
  return render.rows.length || plotted || filledKeyValueCount(render.visibleKeyValues);
}

/** Labeled values that hold data. A grid of labels over "-" placeholders,
 * as for a ticker without fundamentals, is an empty pane. */
function filledKeyValueCount(rows: DesktopPaneShotRenderResult["visibleKeyValues"]): number {
  return (rows ?? []).filter(({ label, text }) => {
    const value = text.startsWith(label) ? text.slice(label.length) : text;
    return !PLACEHOLDER_VALUE.test(value.trim());
  }).length;
}

/**
 * Whether a capture shows nothing that was loaded: a wall that needs an
 * account, or an empty, loading or failed state, with no rows, labeled values
 * or plotted chart beside it. Its footer carries no status line then, as it
 * has no data to date: the quotes the capture loaded for its symbol are not on
 * screen. A pane that only locks or fails part of what it shows keeps it.
 */
export function shotLoadedNothing(
  render: Pick<DesktopPaneShotRenderResult, "accessGate" | "emptyStateDetected" | "loadingStateDetected" | "errorStateDetected" | "rows" | "visibleKeyValues" | "semanticUi">,
): boolean {
  const stated = !!render.accessGate || render.emptyStateDetected || render.loadingStateDetected || render.errorStateDetected;
  return stated
    && render.rows.length === 0
    && filledKeyValueCount(render.visibleKeyValues) === 0
    && !render.semanticUi.some(plotsData);
}

/**
 * A pane's chart evidence node that says it plotted something: a count of
 * plotted values, or series with points. A node that is neither (a shape this
 * does not know) counts as plotted, so its pane keeps its line.
 */
function plotsData(node: RemoteUiNodeSnapshot): boolean {
  if (node.role !== "chart-data") return false;
  const metadata = node.metadata;
  if (!isRecord(metadata)) return true;
  const counts = [metadata.plottedValueCount, metadata.projectedPointCount].filter((count): count is number => typeof count === "number");
  if (counts.length > 0) return counts.some((count) => count > 0);
  const lists = [metadata.series, metadata.baseSeries, metadata.resolvedSeries].filter(Array.isArray);
  if (lists.length === 0) return true;
  return lists.some((list) => list.some((series) => isRecord(series) && typeof series.pointCount === "number" && series.pointCount > 0));
}

function essentialFigureMismatches(render: Pick<DesktopPaneShotRenderResult, "semanticUi" | "visibleText">): string[] {
  return render.semanticUi.filter((node) => node.role === "figure-layout").flatMap((node) => {
    const metadata = node.metadata;
    if (!isRecord(metadata) || !Array.isArray(metadata.figures) || !Array.isArray(metadata.omitted)) return ["Essential figure evidence is unavailable."];
    const omitted = metadata.omitted;
    return metadata.figures.flatMap((figure) => {
      if (!isRecord(figure) || typeof figure.label !== "string" || typeof figure.value !== "string") return ["Essential figure evidence is invalid."];
      return omitted.includes(figure.label) || !shotShowsText(render.visibleText, figure.label) || !shotShowsText(render.visibleText, figure.value)
        ? [`Essential figure is missing or clipped: ${figure.label}.`] : [];
    });
  });
}

/**
 * A 3D surface that is not the real drawing: the frame has no mesh, or the 2D
 * grid stands in for it. Both are fine for a person using the pane and wrong
 * for a capture of it.
 */
function surfaceNotDrawnMismatches(render: Pick<DesktopPaneShotRenderResult, "surfaces">): string[] {
  const surfaces = render.surfaces ?? [];
  return [
    ...(surfaces.some((surface) => surface.state === "blank") ? ["the 3D surface drew no mesh"] : []),
    ...(surfaces.some((surface) => surface.renderer === "grid") ? [SURFACE_GRID_STAND_IN] : []),
  ];
}
const SURFACE_GRID_STAND_IN = "the 3D surface was replaced by a 2D grid";

function shotUnusableReasonFor(
  resolved: ResolvedPaneFunction,
  payload: DesktopPaneShotPayload,
  render: Pick<DesktopPaneShotRenderResult, "loadingStateDetected" | "errorStateDetected" | "emptyStateDetected" | "accessGate" | "partnerLock" | "surfaces" | "stateText" | "errorStateMarkers" | "emptyStateMarkers">,
  unavailableSymbols: string[],
  semanticMismatch: boolean,
  blankColumns: readonly string[] = [],
  /** What a view that drew part of its data left out (`paneEvidenceGaps`). */
  gaps: string | null = null,
): string {
  if (resolved.capability.id === "intraday-price-chart") {
    const intraday = payload.intradayHistories[0];
    if (intraday?.unavailableReason) return intraday.unavailableReason;
    if (intraday && intraday.points.length > 0) {
      return `Intraday bars were loaded for ${intraday.symbol}, but the chart did not render them.`;
    }
    const symbol = payload.financials[0]?.[0] ?? resolved.createOptions?.symbol ?? "the ticker";
    return `No intraday price history is available for ${symbol} for the requested session window.`;
  }
  if (render.loadingStateDetected) return "The pane was still loading when the screenshot was captured.";
  if (render.accessGate) return accessGateSentence(render.accessGate, render.partnerLock?.plan);
  // The first sentence stays as scripts match it; the state's own words follow it.
  if (render.errorStateDetected) return `The pane rendered an error state.${stateSaid(render.stateText?.error ?? render.errorStateMarkers)}`;
  if (render.emptyStateDetected) return `The pane rendered an empty state.${stateSaid(render.stateText?.empty ?? render.emptyStateMarkers)}`;
  const surfaceGap = surfaceNotDrawnMismatches(render)[0];
  if (surfaceGap) return `${surfaceGap[0]!.toUpperCase()}${surfaceGap.slice(1)}.`;
  if (unavailableSymbols.length > 0) return `Data is unavailable for ${unavailableSymbols.join(", ")}.`;
  // The status names every gap; the reason, the first ("4 of 7 expiries ready").
  if (gaps) return `The pane drew part of what was asked (${gaps.split("; ")[0]}).`;
  const ratioGap = financialRatioShotGap(resolved, payload);
  if (ratioGap) return ratioGap;
  if (semanticMismatch) return "The rendered content did not match the requested capability.";
  if (blankColumns.length > 0) return blankColumnsSentence(blankColumns);
  return "The pane did not produce verifiable screenshot evidence.";
}

function shotExpectedSelections(
  resolved: ResolvedPaneFunction,
): PaneScreenshotExpectedSelection[] {
  if (resolved.pane.id === CHART_COMPOSER_PANE_ID) return [];
  if (shotGraphKind(resolved)) {
    return [{
      control: "metric",
      value: String(resolved.options.metric),
    }];
  }
  if (resolved.capability.id !== "financial-statements") return [];
  const ratioTab = shotRatioTab(resolved);
  if (ratioTab) {
    return [
      { control: "ratio", value: ratioTab.key, label: financialText(ratioTab.name) },
      { control: "period", value: String(resolved.options.period) },
    ];
  }
  const labels: Record<string, string> = {
    income: "Income",
    cashflow: "Cash Flow",
    balance: "Balance Sheet",
  };
  return [
    {
      control: "statement",
      label: financialText(labels[String(resolved.options.statement)] ?? String(resolved.options.statement)),
    },
    {
      control: "period",
      value: String(resolved.options.period),
    },
  ];
}

function missingActiveTabSelections(
  semanticUi: RemoteUiNodeSnapshot[],
  expected: PaneScreenshotExpectedSelection[],
): PaneScreenshotExpectedSelection[] {
  const activeTabs = semanticUi.flatMap((node): { value: string | null; label: string | null }[] => {
    if (!node.metadata) return [];
    // Query bars carry the active choice of each inline filter and the view.
    if (node.role === "query-bar") {
      const selections = Array.isArray(node.metadata.selections) ? node.metadata.selections : [];
      return selections.flatMap((selection) => (
        isRecord(selection) ? [{
          value: typeof selection.value === "string" ? selection.value : null,
          label: typeof selection.label === "string" ? selection.label : null,
        }] : []
      ));
    }
    if (node.role !== "tabs") return [];
    const activeValue = typeof node.metadata.activeValue === "string"
      ? node.metadata.activeValue
      : null;
    const tabs = Array.isArray(node.metadata.tabs)
      ? node.metadata.tabs.filter((tab): tab is Record<string, unknown> => (
        !!tab && typeof tab === "object" && !Array.isArray(tab)
      ))
      : [];
    const activeTab = tabs.find((tab) => String(tab.value) === activeValue);
    return [{
      value: activeValue,
      label: typeof activeTab?.label === "string" ? activeTab.label : null,
    }];
  });

  return expected.filter((selection) => !activeTabs.some((active) => (
    (selection.value == null || active.value === selection.value)
    && (selection.label == null || active.label?.toLowerCase() === selection.label.toLowerCase())
  )));
}
