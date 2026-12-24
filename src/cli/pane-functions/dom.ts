import { cliPlainLabel, cliStyles, cliTerminalWidth, renderCliText, renderSection, renderTable, wrapText } from "../../utils/cli-output";
import { withoutControlCharacters } from "../../utils/untrusted-text";
import { formatReaderTime, parseCellInstant, parseReportTime, readerColumnZoneLabel } from "../../utils/utc-time";
import type { MarketContext } from "../types";
import type { PaneFunctionReport } from "./report";
import type { ResolvedPaneFunction } from "./resolver";
import { functionsForQuestion, type PaneFunctionCatalog } from "./catalog";
import { collectShotSymbols } from "./data";
import { lockNoteLines } from "./lock-note";
import { createHeadlessPaneContext } from "./headless";
import type { HeadlessPaneContext } from "../../types/headless";
import { lockNoteReason } from "../../plugins/builtin/shared/pro-lock-note";
import { renderDesktopShot } from "./screenshot-render";
import { resolvePersistedCloudSessionToken } from "./cloud-session";
import type { PaneScreenshotResult } from "./screenshot-types";
import { deriveRenderedFreshness, formatFreshnessLine, type ReportFreshness } from "./freshness";
import { exportRowsTable, exportTextTable, reportFooterLines, type CliReportTables } from "../report-tables";
import { declaredReportFreshness, renderedLoadError, renderedReportFailure, renderedReportFreshness, renderedReportNotices, renderedReportObservations } from "./report-notices";
import { DATA_SERVICE_UNREACHABLE_MESSAGE, DataServiceUnreachableError } from "../../utils/network-failure";
import { windowRows, type RowWindowOptions } from "../row-window";
import type { RemoteUiNodeSnapshot } from "../../remote/types";
import { isRecord } from "../../utils/guards";
import { labelWithUnit, rowAndColumnUnits } from "../../utils/display-number";
import { isPriceHistoryLocked, PERPETUAL_HISTORY_LOCKED } from "../../sources/provider-errors";
import { errorMessage } from "../../utils/errors";
import type { DesktopPaneShotRenderedRow } from "../desktop-pane-shot-state";

const DOM_REPORT_WIDTH = 1280;
const DOM_REPORT_HEIGHT = 720;
/** A pane whose reader has a page open grows to show all of it, up to about 18,000 px: a report saves no image to bound it. */
const DOM_REPORT_MAX_HEIGHT_CELLS = 1000;
const DOM_LIMITATION =
  "Only values visible in the rendered pane are returned; clipped or off-screen data may be omitted.";
const DOM_EVERY_ROW =
  "Every row of the pane's table is returned, including rows scrolled out of view.";
const DOM_WHOLE_PANE =
  "The pane was grown to fit the page it has open, so all of its text is returned.";
const DOM_WINDOWED =
  "Only the requested rows from each rendered table are returned.";

/** The sign-in wall's buttons, which a rendered view reads as words, with the key that presses one: `Sign up free ↩ Log in`. */
const SIGN_IN_WALL_BUTTONS = /\s*\b(?:Log in|Sign up free|Resend Verification Email)(?:\s*[\u21A9\u21B5])?(?=\s|$)/g;

/** Whether the wall asks for the account's email to be verified, not for a sign-in. */
function asksToVerifyEmail(visibleText: string): boolean {
  return /\bVerify your email\b/i.test(visibleText);
}

/**
 * A pane behind the sign-in wall, as a report reads it: the wall's headline
 * without its buttons, and what it needs in place of them.
 */
function signInWallText(visibleText: string, signInGate: "verify-email" | "pro" | "free" | undefined): string {
  const headline = visibleText.replace(SIGN_IN_WALL_BUTTONS, "").trim();
  const needs = signInGate === "verify-email" || (signInGate == null && asksToVerifyEmail(visibleText))
    ? "Requires a verified email on your Gloom account: open the app (gloom) and resend the verification email from the command bar (Ctrl+P, Resend Verification Email)."
    : signInGate === "pro" || (signInGate == null && /\bGloom Cloud Pro:\s*Sign in\b/i.test(headline))
      ? "Sign in from the command bar (Ctrl+P, Log In or Sign Up), then upgrade if your account does not have Gloom Cloud Pro."
      : "Requires a free Gloom sign-in: open the app (gloom) and log in or sign up free from the command bar (Ctrl+P, Log In or Sign Up); this command then reads with that session.";
  return headline ? `${headline} ${needs}` : needs;
}

const LIST_MARKER = /^\s*[\u2022\u25E6\u25AA\u00B7\u2013-]\s*$/;

/** The width a rendered-view report wraps its words at: the terminal's or `--width`, 100 at most and where it has none. */
function proseWidth(): number {
  return Math.min(cliTerminalWidth() ?? 100, 100);
}

/**
 * The tabs a view offers, a line to each tab row, the open one marked: `Tabs: Overview (open), Chart, Financials`.
 * Nodes register inner first, so the outer row (a research pane's tabs) reads before a tab's own (a statement's).
 */
function tabLines(semanticUi: readonly RemoteUiNodeSnapshot[]): string[] {
  return semanticUi.filter((node) => node.role === "tabs").reverse().flatMap((node) => {
    const { activeValue, tabs } = (node.metadata ?? {}) as { activeValue?: unknown; tabs?: unknown };
    const labels = Array.isArray(tabs) ? tabs.flatMap((tab) => isRecord(tab) && typeof tab.label === "string" && tab.label.trim()
      ? [tab.value === activeValue ? `${tab.label.trim()} (open)` : tab.label.trim()] : []) : [];
    return labels.length > 1 ? [`Tabs: ${labels.join(", ")}`] : [];
  });
}

/**
 * The words of a pane that is prose, not a table, a line to each line it draws
 * and wrapped to the terminal's width (100 where it has none). Read as a
 * reader takes them where the capture read them so (readReaderLines): the
 * tabs it offers first, the open one marked, then its words without its
 * chrome. The pane's own title, which the report's heading says already, is
 * left off its top.
 */
function proseLines(render: PaneScreenshotResult["render"], title: string): string[] {
  const reader = render.readerLines?.length ? [...tabLines(render.semanticUi ?? []), ...render.readerLines] : null;
  const lines = reader ?? (render.visibleLines?.length ? render.visibleLines : [render.visibleText]);
  const width = proseWidth();
  const titled = lines[0]?.trim() === title ? lines.slice(1) : lines;
  const body: string[] = [];
  // A stack's detail opens under its Back button, a control and not part of the page.
  for (const line of titled[0] === "Back" ? titled.slice(1) : titled) {
    // A list marker is drawn as a block of its own, ahead of the item's words.
    const marker = body.at(-1);
    if (marker !== undefined && LIST_MARKER.test(marker)) body[body.length - 1] = `${marker.trim()} ${line}`;
    else body.push(line);
  }
  return body.flatMap((line) => wrapText(line, width));
}

/** Tickers a heading names; a view of more (a watchlist, a screen) is named by its title alone. */
const HEADING_SYMBOLS = 3;

/**
 * The labels a node says the view is open on, each with how far in it sits: a tab row's active tab (0), a query bar's
 * nested tab (1), then its heading choices (2). Nodes register inner first, so the depth puts them in reading order.
 */
function openViewLabels(node: RemoteUiNodeSnapshot): Array<{ depth: number; label: unknown }> {
  const metadata = node.metadata;
  if (!metadata) return [];
  if (node.role === "tabs") {
    const { activeValue, tabs } = metadata as { activeValue?: unknown; tabs?: unknown };
    const active = Array.isArray(tabs) ? tabs.find((tab) => isRecord(tab) && tab.value === activeValue) : undefined;
    return isRecord(active) ? [{ depth: 0, label: active.label }] : [];
  }
  if (node.role === "query-bar") {
    const { selections } = metadata as { selections?: unknown };
    return Array.isArray(selections) ? selections.flatMap((choice) => isRecord(choice) && choice.heading === true
      ? [{ depth: choice.id === "view" ? 1 : 2, label: choice.label }] : []) : [];
  }
  return [];
}

/**
 * A rendered-view report's heading: the view's title, the tickers it shows and the tabs it is open on, as a reader
 * who cannot see the pane needs them (`Ticker Research · 9988:HKEX · Financials · Statements · Balance Sheet`). A tab
 * the title already names (CCASS's) is not said twice.
 */
function renderedReportHeading(title: string, symbols: readonly string[], semanticUi: readonly RemoteUiNodeSnapshot[]): string {
  const parts = [title, ...symbols.length <= HEADING_SYMBOLS ? symbols : []];
  for (const { label } of semanticUi.flatMap(openViewLabels).sort((a, b) => a.depth - b.depth)) {
    const text = typeof label === "string" ? label.trim() : "";
    if (text && !parts.some((part) => part.toLowerCase().includes(text.toLowerCase()))) parts.push(text);
  }
  return parts.join(" · ");
}

function rowsContainEllipsis(rows: DesktopPaneShotRenderedRow[]): boolean {
  return rows.some((row) => row.cells.some((cell) => !cell.reportOnly && /\u2026|\.\.\./.test(cell.text)));
}

/** Column identity per cell; a repeated label within one row stays distinct. */
function domCellKeys(row: DesktopPaneShotRenderedRow): string[] {
  const seen = new Map<string, number>();
  return row.cells.map((cell) => {
    const base = cell.columnId ?? cell.columnLabel;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return occurrence === 0 ? base : `${base}#${occurrence}`;
  });
}

const DAY_MS = 86_400_000;
/** A time of day in what a cell draws: `11:27`, `9am`. */
const DRAWN_CLOCK = /\d{1,2}:\d{2}|\b\d{1,2}\s?[ap]m\b/i;

/**
 * A pane may shorten a time to fit ("Wed 11:27", "Oct 2"); the report prints
 * the instant behind it with its date and zone instead. An instant at exactly
 * 00:00 UTC that the cell draws without a time of day (a filing's date, an
 * all-day event) is a day, not a midnight: it prints as the date, as a
 * date-only value does. The CSV and JSON keep the instant.
 */
function cellText(cell: DesktopPaneShotRenderedRow["cells"][number]): string {
  if (!cell.instant) return cell.text;
  const time = parseReportTime(cell.instant);
  if (time && !time.dateOnly && time.time % DAY_MS === 0 && !DRAWN_CLOCK.test(cell.text)) return formatReaderTime({ ...time, dateOnly: true });
  return formatReaderTime(cell.instant) || cell.text;
}

/** A zone named at the end of a column header: `TIME HKT`, `TIME GMT+8`, `DATE ET`, `TIME UTC`. */
const HEADER_ZONE = /^(.*\S)\s+(?:UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|[A-Z]{1,4}T)$/;

/**
 * A column the report prints from the instants behind its cells (cellText: on
 * the reader's clock; the CSV and JSON the instant itself) is headed in the
 * reader's zone, whatever clock the pane drew its times on (`TIME UTC` over a
 * board that lists in UTC). Any other header stays as the pane drew it.
 */
function reportedHeader(header: string, cells: ReadonlyArray<DesktopPaneShotRenderedRow["cells"][number] | undefined>): string {
  const filled = cells.filter((cell) => cell !== undefined);
  if (filled.length === 0 || !filled.every((cell) => cell.instant)) return header;
  const zoned = HEADER_ZONE.exec(header);
  if (!zoned) return header;
  const zone = readerColumnZoneLabel(filled.map((cell) => parseCellInstant(cell.instant)));
  return zone.kind === "single" ? `${zoned[1]} ${zone.label}` : zoned[1]!;
}

interface DomTable {
  tableIndex: number;
  columns: Array<{ key: string; header: string }>;
  rows: Array<Map<string, DesktopPaneShotRenderedRow["cells"][number]>>;
  selected?: boolean[];
}

function rowsByTable(rows: readonly DesktopPaneShotRenderedRow[]): Map<number, DesktopPaneShotRenderedRow[]> {
  const byTable = new Map<number, DesktopPaneShotRenderedRow[]>();
  for (const row of rows) {
    const tableRows = byTable.get(row.tableIndex) ?? [];
    tableRows.push(row);
    byTable.set(row.tableIndex, tableRows);
  }
  return byTable;
}

function domTables(byTable: ReadonlyMap<number, DesktopPaneShotRenderedRow[]>, selected?: ReadonlySet<DesktopPaneShotRenderedRow>, text = false): DomTable[] {
  return [...byTable].map(([tableIndex, tableRows]) => {
    const cellsOf = (row: DesktopPaneShotRenderedRow) => text ? row.cells.filter((cell) => !cell.reportOnly) : row.cells;
    // Captured rows omit blank cells, so a cell's position is not its column.
    const columns: Array<{ key: string; header: string }> = [];
    for (const row of tableRows) {
      let previous = -1;
      const cells = cellsOf(row);
      const keys = domCellKeys({ ...row, cells });
      for (const [cellIndex, cell] of cells.entries()) {
        const key = keys[cellIndex]!;
        let position = columns.findIndex((column) => column.key === key);
        if (position < 0) {
          position = previous + 1;
          columns.splice(position, 0, { key, header: cell.columnLabel.replace(/\s+/g, " ").trim() });
        }
        previous = position;
      }
    }
    const cellRows = tableRows.map((row) => {
      const cells = cellsOf(row);
      const keys = domCellKeys({ ...row, cells });
      return new Map(cells.map((cell, cellIndex) => [keys[cellIndex]!, cell]));
    });
    return {
      tableIndex,
      columns: [...columns.filter((column) => column.key !== GROUP_KEY), ...columns.filter((column) => column.key === GROUP_KEY)]
        .map((column) => ({ ...column, header: reportedHeader(column.header, cellRows.map((cells) => cells.get(column.key))) })),
      rows: cellRows,
      ...(selected ? { selected: tableRows.map((row) => selected.has(row)) } : {}),
    };
  });
}

function domTableTitle(table: DomTable): string {
  return `Rendered table ${table.tableIndex + 1}`;
}

/**
 * The rows of a drawn table that head the rows under them, by index: a row that draws its name and nothing beside
 * it (a statement's Margins over its margin lines). A pane draws a value it lacks as a dash, so a row with every
 * other cell blank has none to lack, and `--plain`, which writes a dash in each empty cell, printed
 * `Margins  —  —  —` as if every period's were missing.
 */
export function headingRows(columns: ReadonlyArray<{ key: string }>, rows: ReadonlyArray<ReadonlyMap<string, unknown>>): Set<number> {
  const first = columns[0]?.key;
  return new Set(rows.flatMap((cells, index) => columns.length > 1 && first !== undefined && cells.size === 1 && cells.has(first) ? [index] : []));
}

function renderDomTables(tables: DomTable[]): string[] {
  return tables.flatMap((table, index) => {
    const rows = table.rows.filter((_, index) => table.selected?.[index] ?? true);
    return [
      ...(index > 0 ? [""] : []),
      ...(tables.length > 1 ? [renderSection(domTableTitle(table))] : []),
      renderTable(
        // Headed as the table's own columns are, in capitals where they are.
        table.columns.map((column) => column.key === GROUP_KEY && table.columns.every((other) => other.key === GROUP_KEY
          || other.header === other.header.toUpperCase()) ? { ...column, header: column.header.toUpperCase() } : column),
        rows.map((cells) => table.columns.map((column) => {
          const cell = cells.get(column.key);
          return cell ? cellText(cell) : "";
        })),
        { headings: headingRows(table.columns, rows) },
      ),
    ];
  });
}

const GROUP_KEY = "__group";

/**
 * A table's rows for an export: a section header (FUT's sector) is no row of
 * its own but the `Group` of each row under it, the table's last column.
 */
function groupedRows(rows: readonly DesktopPaneShotRenderedRow[]): DesktopPaneShotRenderedRow[] {
  const groups = new Map<number, string>();
  return rows.flatMap((row) => {
    if (row.section) {
      groups.set(row.tableIndex, row.cells[0]?.text ?? "");
      return [];
    }
    const group = groups.get(row.tableIndex);
    return group ? [{ ...row, cells: [...row.cells, { columnId: GROUP_KEY, columnLabel: "Group", text: group }] }] : [row];
  });
}

function selectedDomRows(tables: ReadonlyMap<number, DesktopPaneShotRenderedRow[]>, window: RowWindowOptions): Set<DesktopPaneShotRenderedRow> {
  return new Set([...tables.values()].flatMap((table) => windowRows(table, window).rows));
}

/**
 * The unit each row's figures are in, for its `currency_or_unit`: where the table's columns hold figures in units
 * that differ by row (FA's money, per-share and percent lines), the one the row's figures in them share; where every
 * figure is in one unit, that unit. Undefined for a row that does not say one. Where each of those columns is in a
 * currency of its own (FA with a currency per column), the column's header names it (`columns`, by column key) and
 * the row's unit is the rest (rowAndColumnUnits), as the pane's own Export CSV writes them.
 */
function domRowUnits(table: DomTable): { rows: Array<string | undefined>; columns: ReadonlyMap<string, string> } {
  const unitsOf = (cells: Iterable<DesktopPaneShotRenderedRow["cells"][number] | undefined>) =>
    new Set([...cells].flatMap((cell) => cell?.unit ? [cell.unit] : []));
  const mixed = table.columns.filter((column) => unitsOf(table.rows.map((cells) => cells.get(column.key))).size > 1);
  if (mixed.length === 0) {
    const units = unitsOf(table.rows.flatMap((cells) => [...cells.values()]));
    const unit = units.size === 1 ? [...units][0] : undefined;
    return { rows: table.rows.map(() => unit), columns: new Map() };
  }
  const split = rowAndColumnUnits(table.rows.map((cells) => mixed.map((column) => cells.get(column.key)?.unit)));
  return {
    rows: split.rows,
    columns: new Map(mixed.flatMap((column, at) => split.columns[at] ? [[column.key, split.columns[at]!] as const] : [])),
  };
}

/**
 * The tables a rendered view's rows export as (`--csv`, `--json`), every row read: one per table the pane drew, a
 * section header as its rows' `Group`, each row's unit in `currency_or_unit` (domRowUnits). `rows` as the capture
 * published them (`reportRows`).
 */
export function renderedRowTables(rows: readonly DesktopPaneShotRenderedRow[], title: string): CliReportTables["tables"] {
  return domReportTables(domTables(rowsByTable(groupedRows(rows))), title, null, false, []).tables;
}

/** The rendered tables as `--csv` writes them, with the instant behind a shortened time. */
function domReportTables(
  tables: DomTable[],
  title: string,
  freshness: ReportFreshness | null,
  incomplete: boolean | string,
  notices: readonly string[],
): CliReportTables {
  return {
    tables: tables.map((table) => {
      const units = domRowUnits(table);
      const full = exportTextTable(
        tables.length > 1 ? domTableTitle(table) : title,
        table.columns.map((column) => {
          const currency = units.columns.get(column.key);
          return currency ? labelWithUnit(column.header, currency) : column.header;
        }),
        table.rows.map((cells) => table.columns.map((column) => cells.get(column.key))),
      );
      const keep = (_: unknown, index: number) => table.selected?.[index] ?? true;
      const identities = units.rows.some(Boolean)
        ? units.rows.filter(keep).map((unit) => unit ? { currencyOrUnit: unit } : undefined) : undefined;
      const exported = {
        ...table.selected ? { ...full, rows: full.rows.filter(keep) } : full,
        ...identities ? { rowIdentities: identities } : {},
      };
      // The group column came after the fixed ones: it closes the row, so no earlier column moves.
      return table.columns.at(-1)?.key === GROUP_KEY ? { ...exported, appendedColumns: 1 } : exported;
    }),
    footer: reportFooterLines({ ...(freshness ? { freshness } : {}), incomplete, notes: notices }),
  };
}

/**
 * Whether the view says its empty part is its answer (a `report-empty-answer` node): ETHA's Dividend Yield, its cash
 * history read, lists no distribution, and "No cash distributions reported." is what it reports, read whole as any view
 * without a table is. Figures beside an empty state are not that: a Period, or a count of 0, sits beside "No holders"
 * in a view with no data, which a report fails.
 */
function explainedEmpty(render: PaneScreenshotResult["render"]): boolean {
  return render.emptyStateDetected && !render.loadingStateDetected && !render.errorStateDetected && !render.accessGate
    && (render.semanticUi ?? []).some((node) => node.role === "report-empty-answer");
}

/**
 * The labelled figures a view draws beside its tables (OMON's ATM IV and Skew, DES Ownership's Period), which a report
 * of the tables keeps: less any a notice of the view already gives (OMON's Expiry), each once. A view without a table
 * is read whole (proseLines), figures and all.
 */
function renderedFigures(render: PaneScreenshotResult["render"], notices: readonly string[]): Array<{ label: string; value: string }> {
  const noticed = new Set((render.semanticUi ?? []).flatMap((node) => node.role === "report-notice" && node.label ? [node.label.trim().toLowerCase()] : []));
  const seen = new Set<string>();
  return (render.visibleKeyValues ?? []).flatMap(({ label, text, value: figure, detail }) => {
    const name = label.trim();
    const value = figure ? [figure, detail].filter(Boolean).join(" · ") : (text.startsWith(label) ? text.slice(label.length) : text).trim();
    const key = name.toLowerCase();
    if (!name || !value || noticed.has(key) || seen.has(key) || notices.some((notice) => notice.includes(text))) return [];
    seen.add(key);
    return [{ label: name, value }];
  });
}

function renderedFailureReason(
  result: PaneScreenshotResult,
  rows: DesktopPaneShotRenderedRow[],
): string | null {
  // Rows the pane kept from an earlier load, which it could not refresh (renderedLoadFailure has the bare pane's).
  const loadError = renderedLoadError(result.render.semanticUi ?? []);
  if (loadError) return `The rendered pane could not refresh: ${loadError}`;
  if (result.render.loadingStateDetected) return "The rendered pane was still loading.";
  if (result.render.errorStateDetected) {
    const marker = result.render.errorStateMarkers[0];
    return marker ? `The rendered pane reported: ${marker}` : "The rendered pane reported an error.";
  }
  if (result.render.emptyStateDetected && !explainedEmpty(result.render)) {
    const marker = result.render.emptyStateMarkers[0];
    return marker ? `The rendered pane reported: ${marker}` : "The rendered pane reported an empty state.";
  }
  if (rows.length === 0) return "The rendered pane exposed no structured rows or visible text.";
  return null;
}

/** The rows a report reads: every row of a table that publishes them all, else what the viewport shows. */
function reportRows(result: PaneScreenshotResult): DesktopPaneShotRenderedRow[] {
  const rows = result.render.reportRows ?? result.render.rows;
  if (rows.length > 0) return rows;
  if (
    result.render.loadingStateDetected
    || result.render.errorStateDetected
    || (result.render.emptyStateDetected && !explainedEmpty(result.render))
    || !result.render.visibleText
  ) {
    return [];
  }
  return [{
    tableIndex: 0,
    rowIndex: 0,
    selected: false,
    cells: [{ columnLabel: "Rendered view", text: result.render.visibleText }],
  }];
}

export async function buildDomPaneReportFromRender(
  resolved: ResolvedPaneFunction,
  result: PaneScreenshotResult,
  /** Reads data for the lock note, which names a free route only when it has data for the symbol. */
  context?: HeadlessPaneContext,
): Promise<PaneFunctionReport> {
  const sourceRows = reportRows(result);
  const hasStructuredRows = (result.render.reportRows ?? result.render.rows).length > 0;
  const grouped = groupedRows(sourceRows);
  const tables = rowsByTable(grouped);
  const window = resolved.rowWindow;
  const selected = window && hasStructuredRows ? selectedDomRows(tables, window) : undefined;
  const rows = selected ? [...selected] : sourceRows;
  const windowed = selected != null && selected.size < grouped.length;
  // A table that reported every row is whole, whatever the viewport cut from the capture.
  const truncationReasons = [...(result.render.reportTruncationReasons ?? result.render.truncationReasons)];
  if (rowsContainEllipsis(sourceRows) && !truncationReasons.includes("one or more cells are visibly clipped")) {
    truncationReasons.push("one or more cells are visibly clipped");
  }
  const truncated = truncationReasons.length > 0
    || (result.render.reportTruncationReasons ? false : result.render.truncated);
  const failureReason = renderedFailureReason(result, sourceRows);
  if (window && !hasStructuredRows && !failureReason && !result.render.accessGate) {
    throw new RenderedReportFailure(`--${window.tail != null ? "tail" : "limit"} requires a rendered table; this view contains only text.`);
  }
  // A pane that drew rows beside an error or empty marker ("Quote unavailable.") has data: only one with none has no data for its symbols.
  const unavailableSymbols = failureReason && rows.length === 0 && result.symbols.length > 0 ? result.symbols : [];
  // What the view leaves out and how to see more, such as OMON's strikes outside its window.
  const semanticUi = result.render.semanticUi ?? [];
  const rendered = renderedReportNotices(semanticUi);
  const conversions = semanticUi.flatMap((node) => {
    const values = node.metadata?.conversions;
    return node.role === "report-currency-conversions" && Array.isArray(values) ? values.filter(isRecord) : [];
  });
  const notices = [...(resolved.pane.reportNotices?.(resolved.instance.settings ?? {}) ?? []), ...rendered.notices,
    ...windowed ? [`Showing ${rows.length} of ${grouped.length} rendered rows (--${window?.tail != null ? `tail ${window.tail}` : `limit ${window?.limit}`} per table).`] : []];
  // A pane that opens on a ticker of its own when given none (CCASS on 0700:HKEX) names it as a typed one is named.
  const binding = resolved.instance?.binding;
  const headingSymbols = result.symbols.length || binding?.kind !== "fixed" ? result.symbols : [binding.symbol];
  // The figures beside a table say what it is read with (OMON's ATM IV, DES Ownership's Period): the report keeps them.
  const figures = hasStructuredRows ? renderedFigures(result.render, notices) : [];
  const figureLines = figures.map((figure) => `${cliPlainLabel(figure.label)}: ${figure.value}`);
  // A wall in place of the whole pane: nothing was read, so the report says
  // what is locked and how to reach it, and cites no source.
  const gate = !hasStructuredRows ? result.render.accessGate ?? null : null;
  const lockNote = gate
    ? await resolved.pane.reportLockNote?.({
      gate,
      symbol: result.symbols[0] ?? null,
      token: resolved.token,
      ...gate === "sign-in" && (result.render.signInGate === "verify-email"
        || (result.render.signInGate == null && asksToVerifyEmail(result.render.visibleText ?? ""))) ? { verifyEmail: true } : {},
      ...context ? { context } : {},
    }) ?? null
    : null;
  const locked = gate === "sign-in" || lockNote ? gate : null;
  const lockReason = lockNote ? lockNoteReason(lockNote) : null;
  const text = renderCliText(() => {
    const lines = [renderedReportHeading(resolved.label, headingSymbols, result.render.semanticUi ?? []), "", ...notices, ...(notices.length > 0 ? [""] : []),
      ...figureLines.flatMap((line) => wrapText(line, proseWidth())), ...(figureLines.length > 0 ? [""] : [])];
    if (hasStructuredRows) {
      lines.push(...renderDomTables(domTables(tables, selected, true)));
    } else if (lockNote) {
      lines.push(...lockNoteLines(lockNote));
    } else if (gate !== "sign-in" && result.render.emptyStateText?.length) {
      // A pane with nothing but its empty state says that, not its filters' labels (`No trials match ZZQX.`).
      lines.push(...result.render.emptyStateText.flatMap((line) => wrapText(line, proseWidth())));
    } else if (result.render.visibleText) {
      // The wall's own words, not the title and tab rows drawn above it, which the heading names.
      lines.push(...(gate === "sign-in"
        ? [signInWallText(result.render.signInWallText ?? result.render.visibleText, result.render.signInGate)]
        : proseLines(result.render, resolved.label)));
    } else {
      lines.push(failureReason ?? "No rendered values were available.");
    }
    if (failureReason && rows.length > 0) lines.push("", failureReason);
    return lines.join("\n").trimEnd();
  });
  // A pane that knows its feed dates the report; the footer and cell times fill in the rest.
  const declared = { ...declaredReportFreshness(resolved), ...renderedReportFreshness(result.render.semanticUi ?? []) };
  const derived = deriveRenderedFreshness(declared, {
    footerText: result.render.footerText ?? "",
    cellTimes: sourceRows.flatMap((row) => row.cells.flatMap((cell) => cell.instant ?? [])),
    observed: renderedReportObservations(result.render.semanticUi ?? []),
  });
  // Drawn from copies saved earlier, its refresh having failed: dated as saved, never as delayed at the copy's time.
  const freshness = derived && result.savedCopyAt != null && !derived.savedAt
    ? { ...derived, savedAt: new Date(result.savedCopyAt).toISOString() }
    : derived;

  const complete = failureReason === null && !truncated;
  // Each table published its rows and nothing else was cut: the report is the whole view.
  const everyRow = complete && !windowed && result.render.reportRows !== undefined;
  // A reader grown to fit its page (a docs page) and not cut once grown is read whole.
  const wholePane = complete && !windowed && !everyRow && resolved.pane.shotFitsReader === true;
  const exportTables = domReportTables(
    domTables(tables, selected),
    resolved.label,
    locked ? null : freshness,
    !complete && (lockReason ?? failureReason ?? (truncationReasons.length > 0 ? truncationReasons.join("; ") : true)),
    figureLines.length > 0 ? [...notices, `Figures: ${figureLines.join("; ")}`] : notices,
  );
  if (conversions.length) exportTables.tables.push(exportRowsTable("Base currency conversions", [
    { key: "metric", header: "Metric" }, { key: "nativeValue", header: "Native value" },
    { key: "nativeCurrency", header: "Native currency" }, { key: "value", header: "Converted value" },
    { key: "currency", header: "Converted currency" }, { key: "fxRate", header: "FX rate" }, { key: "fxTime", header: "FX time" },
  ], conversions));
  return {
    data: {
      kind: "rendered-view",
      target: resolved.token,
      capabilityId: resolved.capability.id,
      symbols: result.symbols,
      options: resolved.options,
      rowCount: rows.length,
      empty: rows.length === 0,
      complete,
      unavailableSymbols,
      rows,
      visibleText: windowed ? "" : result.render.visibleText,
      truncated,
      truncationReasons,
      ...(everyRow ? { everyRow } : {}),
      ...(wholePane ? { wholePane } : {}),
      ...(windowed ? { renderedRowCount: grouped.length } : {}),
      limitation: windowed && !truncated ? DOM_WINDOWED : everyRow ? DOM_EVERY_ROW : wholePane ? DOM_WHOLE_PANE : DOM_LIMITATION,
      ...(lockReason ?? failureReason ? { reason: lockReason ?? failureReason } : {}),
      ...(notices.length || figures.length || conversions.length ? { metadata: { ...rendered.facts,
        ...(notices.length ? { notices } : {}), ...(figures.length ? { figures } : {}), ...(conversions.length ? { conversions } : {}) } } : {}),
      ...(locked ? { locked } : { freshness }),
    },
    text,
    tables: exportTables,
  };
}

/** The report's closing lines; a locked view, which read nothing, cites no source. */
export function appendDomReportFooter(
  text: string,
  view: DomReportView,
  freshness: ReportFreshness | undefined,
): string {
  // Fitted to a narrow terminal or `--width`, as the words above it are.
  const width = cliTerminalWidth();
  const fit = (line: string) => (width ? wrapText(line, width) : [line]);
  return [
    text,
    "",
    ...fit(domReportNote(view)),
    ...(freshness ? fit(withoutControlCharacters(formatFreshnessLine(freshness))).map((line) => cliStyles.muted(line)) : []),
  ].join("\n");
}

/** How much of the pane a rendered-view report holds: none behind a wall, cut, every row its tables publish, all of a pane grown to fit, or what the viewport shows. */
export type DomReportView = "locked" | "clipped" | "windowed" | "every-row" | "whole" | "visible";

export function domReportView(data: Readonly<Record<string, unknown>>): DomReportView {
  if (data.locked) return "locked";
  return data.truncated === true ? "clipped" : data.renderedRowCount != null ? "windowed"
    : data.everyRow === true ? "every-row" : data.wholePane === true ? "whole" : "visible";
}

/**
 * What a rendered-view report says about where its values come from. How long
 * the render took is no part of it: that is the machine's, not the data's
 * (`elapsedMs` in JSON keeps it).
 */
export function domReportNote(view: DomReportView): string {
  return view === "locked"
    ? "Rendered view: the pane is locked, so no values were read."
    : view === "every-row"
    ? "Rendered view: every row of the pane's table, including rows scrolled out of view."
    : view === "whole"
    ? "Rendered view: the pane grown to fit the whole page."
    : view === "windowed"
    ? "Rendered view: requested rows from each table."
    : `Rendered view: values come from the visible pane. ${view === "clipped" ? "The rendered view is clipped." : "The rendered view may be clipped."}`;
}

function emptyDomReport(
  resolved: ResolvedPaneFunction,
  { symbols, unavailableSymbols, reason, textLines, freshness, locked }: {
    symbols: string[];
    unavailableSymbols: string[];
    reason: string;
    textLines: string[];
    freshness?: ReportFreshness;
    locked?: "pro" | "sign-in";
  },
): PaneFunctionReport {
  return {
    data: {
      kind: "rendered-view",
      target: resolved.token,
      capabilityId: resolved.capability.id,
      symbols,
      options: resolved.options,
      rowCount: 0,
      empty: true,
      complete: false,
      unavailableSymbols,
      rows: [],
      visibleText: "",
      truncated: false,
      truncationReasons: [],
      limitation: DOM_LIMITATION,
      reason,
      ...(freshness ? { freshness } : {}),
      ...(locked ? { locked } : {}),
    },
    text: withoutControlCharacters([resolved.label, "", ...textLines].join("\n")).trimEnd(),
    tables: { tables: [], footer: reportFooterLines({ ...(freshness ? { freshness } : {}), incomplete: reason }) },
  };
}

function failedDomReport(
  resolved: ResolvedPaneFunction,
  rawArg: string,
  error: unknown,
): PaneFunctionReport {
  if (isPriceHistoryLocked(error)) {
    return emptyDomReport(resolved, { symbols: collectShotSymbols(resolved, rawArg), unavailableSymbols: [],
      reason: PERPETUAL_HISTORY_LOCKED, textLines: [PERPETUAL_HISTORY_LOCKED], locked: "pro" });
  }
  const message = (errorMessage(error))
    .split("\n")[0]!
    .replace(/^Error:\s*/, "")
    .trim();
  const reason = `The rendered view could not be read: ${message || "unknown renderer error"}`;
  const symbols = collectShotSymbols(resolved, rawArg);
  const freshness = deriveRenderedFreshness(declaredReportFreshness(resolved), { footerText: "", cellTimes: [] });
  return emptyDomReport(resolved, { symbols, unavailableSymbols: symbols, reason, textLines: [reason], freshness });
}

/** A report the rendered pane says it cannot give; the command fails with the pane's words and advice line. */
class RenderedReportFailure extends Error {
  constructor(message: string, readonly details?: string) {
    super(message);
  }
}

/**
 * The failure a rendered pane with nothing to show stands for: the load its
 * status footer says failed (`pane-load-error`), else the error state its
 * body draws. Such a report has no data, so it is no report: it fails as the
 * plain commands do, a request that never reached the data service in their
 * words ("Gloom couldn't reach its data service", and what to check), never
 * the empty body ("No events") dated as if it had been read. ECO printed "No
 * events" and "retrieved" at the time of the run through a proxy that refused
 * every connection. Null for a pane that drew rows, a wall, or no failure.
 */
function renderedLoadFailure(render: PaneScreenshotResult["render"]): Error | null {
  if ((render.reportRows ?? render.rows).length > 0 || render.accessGate) return null;
  const message = renderedLoadError(render.semanticUi ?? []) ?? render.stateText?.error?.[0] ?? null;
  if (!message) return null;
  if (message.includes(DATA_SERVICE_UNREACHABLE_MESSAGE)) return new DataServiceUnreachableError(new Error(message));
  return new RenderedReportFailure(message);
}

/**
 * The report of a pane the sign-in wall covers whole (`PaneDef.signInWall`)
 * when there is no session: its lock note, as the rendered wall reports it,
 * without waiting for the wall to render. Null with a session, or for any
 * other pane.
 */
async function signedOutDomReport(
  resolved: ResolvedPaneFunction,
  context: MarketContext,
  rawArg: string,
  catalog?: PaneFunctionCatalog,
): Promise<PaneFunctionReport | null> {
  if (!resolved.pane.signInWall || !resolved.pane.reportLockNote || resolvePersistedCloudSessionToken(context)) return null;
  const symbols = collectShotSymbols(resolved, rawArg);
  const argument = rawArg.trim();
  const note = await resolved.pane.reportLockNote({
    gate: "sign-in", symbol: symbols[0] ?? null, token: resolved.token,
    context: createHeadlessPaneContext(resolved, context, new AbortController().signal),
    // A question asked behind the wall (ASKG) is offered the functions the catalog finds for it.
    ...argument ? { argument } : {},
    ...catalog ? { functionsFor: (question: string, limit: number) => functionsForQuestion(catalog, question, limit) } : {},
  });
  const reason = lockNoteReason(note);
  return emptyDomReport(resolved, {
    symbols,
    unavailableSymbols: [],
    reason,
    textLines: lockNoteLines(note),
    locked: "sign-in",
  });
}

export async function buildDomFunctionReport(
  resolved: ResolvedPaneFunction,
  context: MarketContext,
  rawArg: string,
  catalog?: PaneFunctionCatalog,
): Promise<PaneFunctionReport> {
  const signedOut = await signedOutDomReport(resolved, context, rawArg, catalog);
  if (signedOut) return signedOut;
  let result: PaneScreenshotResult;
  try {
    result = await renderDesktopShot({
      resolved,
      context,
      rawArg,
      outputPath: "",
      width: DOM_REPORT_WIDTH,
      height: DOM_REPORT_HEIGHT,
      theme: null,
      scale: 1,
      watermark: null,
      fitReader: true,
      maxHeightCells: DOM_REPORT_MAX_HEIGHT_CELLS,
      options: {},
      captureImage: false,
    });
  } catch (error) {
    return failedDomReport(resolved, rawArg, error);
  }
  // No header and no partial view: the error alone, and a failed exit, as the plain command gives.
  const failure = renderedReportFailure(result.render.semanticUi ?? []);
  if (failure) throw new RenderedReportFailure(failure.message, failure.details);
  const loadFailure = renderedLoadFailure(result.render);
  if (loadFailure) throw loadFailure;
  // The capture's refusal drawn in the pane's place (chat, a team's) is not its content: say why there is none.
  if (result.refused && result.unusableReason) throw new RenderedReportFailure(result.unusableReason);
  try {
    return await buildDomPaneReportFromRender(resolved, result, createHeadlessPaneContext(resolved, context, new AbortController().signal));
  } catch (error) {
    if (error instanceof RenderedReportFailure) throw error;
    return failedDomReport(resolved, rawArg, error);
  }
}
