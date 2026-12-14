import { readTypedNumber } from "../../../../utils/decimal-comma";
import type { HeadlessPaneColumn, HeadlessPaneDefinition, HeadlessPaneRow } from "../../../../types/plugin";
import type { ExposureExtensionObservation, ExposurePayload, ExposureRequest, ExposureScenario } from "../../../../api-client/exposure";
import { cliTerminalWidth } from "../../../../utils/cli-output";
import { MISSING_VALUE, clipToDisplayWidth, displayWidth } from "../../../../utils/format";
import { fiscalLabel } from "../../equities/company-kpis/model";
import { humanLabel } from "../../shared/research-cells";
import { freePreviewNote } from "../../shared/free-preview";
import { fetchExposure, fetchScenarios } from "./client";
import { DEFAULT_SCENARIO, exposureCellText, LIBRARY_SCENARIO_IDS, parseCustomScenario, parseHoldings, pathRows, periodText, portfolioRows, scenarioTitle, tableRows, TABS, type ExposureRow } from "./model";
import { portfolioHoldings, watchlistHoldings } from "./holdings";
import { findNamedCollection } from "../../../../portfolio/collection-name";
import { requireHeadlessPortfolio, requireHeadlessWatchlist } from "../../shared/headless-collections";
import { driverAmount, driverRows, driverScope } from "./drivers";

/*
 * The text report prints each section as its pane tab draws it: exposure ranges and weights as
 * percents, a driver's value compact with its unit (201.18B USD), its fiscal period as KPIS prints it (FY2024) and its scope in words.
 */
type CellId = Parameters<typeof exposureCellText>[1];
type TextRow = ExposureRow & { kind?: string; note?: string | null };
/** A column's cells, and how far it may narrow to fit: `min` lets it give way, cut at a word; `long` is a fuller form printed only when the whole table fits with it. */
interface TextColumn { key: string; header: string; read: (row: TextRow) => string; right?: boolean; min?: number; long?: (row: TextRow) => string }
type ColumnOptions = Omit<TextColumn, "key" | "header" | "read">;
const REPORT_WIDTH = 100;
/** The space the report renderer puts between columns. */
const GAP = 2;

const column = (key: string, header: string, read: TextColumn["read"], options: ColumnOptions = {}): TextColumn => ({ key, header, read, ...options });
const cell = (id: CellId, header: string, options?: ColumnOptions) => column(id, header, row => exposureCellText(row, id), options);
const holding = (header: string) => column("symbol", header, row => row.symbol);
/** The narrowest a name may get before the table gives up fitting, as the report renderer allows. */
const NAME = 8;
const period = cell("period", "Period");
const note: HeadlessPaneColumn = { key: "note", header: "Note", underRow: true };
const textRows = (items: TextRow[]) => items as unknown as HeadlessPaneRow[];
/** Caveats that belong to one row, printed under it; null prints nothing. */
const withNotes = (items: ExposureRow[], read: (row: ExposureRow) => string[]): TextRow[] => items.map(row => ({ ...row, note: read(row).join("\n") || null }));

/** Whole words that fit `width`, then an ellipsis, with no separator left dangling; a first word too long for it is cut. */
function clipWords(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  let kept = "";
  for (const word of text.split(" ")) {
    const next = kept ? `${kept} ${word}` : word;
    if (displayWidth(next) > width - 1) break;
    kept = next;
  }
  kept = kept.replace(/[\s·,;:(/→-]+$/, "");
  return kept ? `${kept}…` : clipToDisplayWidth(text, width);
}
/** The narrowest width past `width` at which a cut cell shows more of its text. */
function revealWidth(text: string, width: number): number {
  const shown = clipWords(text, width);
  for (let next = displayWidth(shown) + 1; next < displayWidth(text); next++) if (clipWords(text, next) !== shown) return next;
  return displayWidth(text);
}

/**
 * Column widths for `rows` within `budget`. The fuller forms print when the
 * whole table fits with them. Otherwise the widest narrowing column gives up
 * a cell at a time until the table fits, or each is at its floor; then the
 * room a word cut leaves goes back, a word at a time, to the cut cell that
 * needs the least of it.
 */
function fit(columns: TextColumn[], rows: TextRow[], budget: number): { read: TextColumn["read"]; width: number }[] {
  const header = (index: number) => displayWidth(columns[index]!.header);
  const measure = (reads: TextColumn["read"][]) => reads.map((read, index) => Math.max(header(index), ...rows.map(row => displayWidth(read(row)))));
  const total = (widths: number[]) => widths.reduce((sum, width) => sum + width, 0) + GAP * (widths.length - 1);
  const long = columns.map(item => item.long ?? item.read);
  const fuller = measure(long);
  if (total(fuller) <= budget) return columns.map((_, index) => ({ read: long[index]!, width: fuller[index]! }));
  const reads = columns.map(item => item.read);
  const narrowing = columns.flatMap((item, index) => item.min === undefined ? [] : [index]);
  const floor = (index: number) => Math.max(columns[index]!.min!, header(index));
  let widths = measure(reads);
  for (let overflow = total(widths) - budget; overflow > 0; overflow--) {
    const widest = narrowing.reduce((pick, index) => widths[index]! > floor(index) && (pick < 0 || widths[index]! > widths[pick]!) ? index : pick, -1);
    if (widest < 0) break;
    widths[widest]!--;
  }
  const shown = (allotted: number[]) => allotted.map((width, index) => !narrowing.includes(index) ? width
    : Math.max(header(index), ...rows.map(row => displayWidth(clipWords(reads[index]!(row), width)))));
  widths = shown(widths);
  for (;;) {
    const spare = budget - total(widths);
    let best: { index: number; width: number } | null = null;
    for (const index of narrowing) for (const row of rows) {
      const text = reads[index]!(row);
      if (displayWidth(text) <= widths[index]!) continue;
      const width = revealWidth(text, widths[index]!);
      if (width - widths[index]! <= spare && (!best || width - widths[index]! < best.width - widths[best.index]!)) best = { index, width };
    }
    if (!best) break;
    widths = shown(widths.map((width, index) => index === best!.index ? best!.width : width));
  }
  return columns.map((_, index) => ({ read: reads[index]!, width: widths[index]! }));
}

/** The text report's columns for these rows, fitted when they print, to 100 columns or the terminal when it is narrower. */
function fitted(columns: TextColumn[], rows: TextRow[], under: HeadlessPaneColumn[] = []): HeadlessPaneColumn[] {
  const layouts = new Map<number, ReturnType<typeof fit>>();
  const layout = () => {
    const budget = Math.min(REPORT_WIDTH, cliTerminalWidth() ?? REPORT_WIDTH);
    if (!layouts.has(budget)) layouts.set(budget, fit(columns, rows, budget));
    return layouts.get(budget)!;
  };
  return [...columns.map((item, index): HeadlessPaneColumn => ({ key: item.key, header: item.header, ...(item.right ? { align: "right" as const } : {}),
    format: (_value, row) => { const { read, width } = layout()[index]!; return clipWords(read(row as unknown as TextRow), width); } })), ...under];
}

function holdingColumns(data: ExposurePayload): TextColumn[] {
  return [holding("Holding"), ...(data.scenario.shocks.length > 1 ? [cell("label", "Shock", { min: NAME })] : []), cell("basis", "Basis"),
    cell("exposure", "Exposure %", { right: true }), cell("classification", "Evidence", { min: 10 }), cell("impact", "Stress est. %", { right: true }), period, cell("weight", "NAV wt. %", { right: true })];
}
const PATH_COLUMNS = [holding("Holding"), cell("label", "Path", { min: NAME }), cell("basis", "Basis"), cell("exposure", "Exposure %", { right: true }),
  cell("classification", "Evidence", { min: 10 }), cell("impact", "Stress est. %", { right: true }), period];

/** A credit line's figures repeat the instrument their scope names: "$1.0 billion revolver: drawn" reads Drawn. */
function driverLabel(driver: ExposureExtensionObservation): string {
  const named = Object.values(driver.dimensions ?? {}).find(value => driver.label.startsWith(`${value}: `));
  const rest = named ? driver.label.slice(named.length + 2) : driver.label;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
/** The scope in words, after the basis when the figure is not the reported one: Adjusted · diluted. */
function driverScopeText(driver: ExposureExtensionObservation): string {
  return [driver.basis && driver.basis !== "reported" ? humanLabel(driver.basis) : "", driverScope(driver)].filter(Boolean).join(" · ") || MISSING_VALUE;
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/**
 * A disclosure's fiscal period as KPIS prints it, FY2024 or Q3 FY2026, with
 * the date it ended (FY2024 · 28 Sep 2024) as the fuller form. The source
 * words it freely; wording that is not a fiscal year or quarter prints as is.
 */
function driverPeriod(driver: ExposureExtensionObservation): { short: string; long: string } {
  const text = driver.period?.trim() || MISSING_VALUE;
  const match = /^(?:full\s+)?(?:Q([1-4])\s+)?(?:fiscal(?:\s+year)?\s+|FY\s?)(\d{4})(?:\s+ended\s+(.+))?$/i.exec(text);
  if (!match) {
    const day = periodText(text);
    return { short: day, long: day };
  }
  const quarter = match[1] ? Number(match[1]) : null;
  const short = fiscalLabel({ period: { start: null, end: null, kind: quarter ? "quarter" : "year", fiscalYear: Number(match[2]), fiscalQuarter: quarter, label: text } });
  const ended = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(match[3]?.trim() ?? "");
  const month = ended && MONTHS.includes(ended[1]!.toLowerCase()) ? `${ended[1]!.charAt(0).toUpperCase()}${ended[1]!.slice(1).toLowerCase()}` : null;
  return { short, long: month ? `${short} · ${ended![2]!.padStart(2, "0")} ${month} ${ended![3]}` : short };
}
const DRIVER_COLUMNS = [holding("Holding"), column("label", "Company driver", row => row.driver ? driverLabel(row.driver) : row.label, { min: NAME }),
  column("value", "Value", row => row.driver ? driverAmount(row.driver) : MISSING_VALUE, { right: true }),
  column("period", "Period", row => row.driver ? driverPeriod(row.driver).short : MISSING_VALUE, { min: 10, long: row => row.driver ? driverPeriod(row.driver).long : MISSING_VALUE }),
  column("scope", "Scope", row => row.driver ? driverScopeText(row.driver) : MISSING_VALUE, { min: NAME })];

/**
 * An anonymous counterparty leads with the name its filing gives it, and the
 * Kind column already says what it is: "Undisclosed customer (Customer one)"
 * reads "Customer one (undisclosed)", which still tells two apart when cut.
 */
const targetName = (row: TextRow) => {
  const match = row.kind ? new RegExp(`^Undisclosed ${row.kind} \\((.+)\\)$`, "i").exec(row.label) : null;
  return match ? `${match[1]} (undisclosed)` : row.label;
};

/**
 * Stress lines are always estimates, so the unknown share of holdings under a
 * line says how partial it is. A concentration's share is unknown or an
 * estimate, so it says only when its bound is partial, leaving out
 * relationships without a share. With one holding, which
 * holdings a line covers and their weight say nothing the Holdings table does
 * not.
 */
function portfolioColumns(data: ExposurePayload, concentration: boolean, items: ExposureRow[]): TextColumn[] {
  const several = data.holdings.length > 1;
  // Signed exposure differs from gross only where a holding is short.
  const signed = concentration && items.some(row => JSON.stringify(row.impact) !== JSON.stringify(row.exposure));
  const partial = (row: ExposureRow) => row.incomplete && row.exposure !== null;
  const holdings = several ? [holding("Holdings")] : [];
  if (concentration) return [column("kind", "Kind", row => humanLabel(row.kind ?? "")), ...holdings, column("label", "Target", targetName, { min: NAME }),
    cell("basis", "Basis"), cell("exposure", "Gross exp. %", { right: true }), ...(signed ? [cell("impact", "Signed exp. %", { right: true })] : []),
    ...(items.some(partial) ? [column("bound", "Bound", row => partial(row) ? "Partial" : "")] : []), period, ...(several ? [cell("weight", "Gross wt. %", { right: true })] : [])];
  return [...holdings, ...(data.scenario.shocks.length > 1 ? [cell("label", "Target", { min: NAME })] : []), cell("basis", "Basis"),
    cell("exposure", "Exposure %", { right: true }), cell("impact", "Stress est. %", { right: true }), period, cell("weight", "Covered wt. %", { right: true })];
}

const CONCENTRATION_VIEWS = ["country", "supplier", "customer"] as const;

/** The server's own line about a preview ("Free preview covers the first holding at depth 1. ..."): what the view is, not what failed. */
const PREVIEW_NOTE = /^Free preview\b/i;

/**
 * A free preview's Pro line in the words every report uses, and what the
 * server says about the preview as a note: its first sentence is the Pro
 * line's, the rest (how the totals are weighted) stays. The other unknowns
 * are the report's errors.
 */
function previewLines(data: Pick<ExposurePayload, "access" | "lockedHoldings" | "unknowns">): { lock: string[]; notes: string[]; unknowns: string[] } {
  const preview = data.access === "preview";
  const notes = preview ? data.unknowns.filter(line => PREVIEW_NOTE.test(line))
    .map(line => line.replace(/^Free preview[^.]*\.\s*/i, "").trim()).filter(Boolean) : [];
  const others = preview ? data.unknowns.filter(line => !PREVIEW_NOTE.test(line)) : data.unknowns;
  const lock = preview ? [freePreviewNote({ shows: "the first holding, one relationship hop deep",
    adds: `${data.lockedHoldings === 1 ? "the other holding and " : data.lockedHoldings > 1 ? `the other ${data.lockedHoldings} holdings and ` : ""}paths up to four hops` })] : [];
  return { lock, notes, unknowns: others };
}

/** Library ids as a list: `a, b or c`. */
function scenarioIds(library: readonly ExposureScenario[]): string {
  const ids = library.flatMap(s => s.id ? [s.id] : []);
  return ids.length > 1 ? `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}` : ids[0] ?? "";
}

/** An id the library does not have: the ids it does, the one it was likely meant for (`rates` for rates-up), and --custom. */
function unknownScenarioMessage(id: string, library: readonly ExposureScenario[]): string {
  const typed = id.trim().toLowerCase();
  const near = typed ? library.filter(s => s.id?.split("-").includes(typed) || s.id?.startsWith(typed)) : [];
  return [`Unknown scenario: ${id}.`, ...(near.length === 1 ? [`Did you mean ${near[0]!.id}?`] : []),
    ...(library.length ? [`Scenarios: ${scenarioIds(library)}.`] : []), "Or describe your own with --custom."].join(" ");
}

/** The note a report run on the default scenario carries: which one it is, and how to pick another. */
function defaultScenarioNote(scenario: ExposureScenario, library: readonly ExposureScenario[]): string {
  const others = library.filter(s => s.id !== scenario.id);
  return `${scenario.label} (${scenario.id}) is the default scenario. Pick another with --scenario${others.length ? ` (${scenarioIds(others)})` : ""}, or describe your own with --custom.`;
}

/** Latest dated disclosure across the payload, so the report footer names when the filings run through. */
function latestDisclosureDate(data: ExposurePayload): string | undefined {
  const dates: string[] = [];
  const collect = (value: string | null | undefined) => {
    if (!value) return;
    const iso = /(\d{4}-\d{2}-\d{2})/.exec(value)?.[1];
    if (iso) { dates.push(iso); return; }
    const receipt = /^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{6}$/.exec(value);
    if (receipt) dates.push(`${receipt[1]}-${receipt[2]}-${receipt[3]}`);
  };
  for (const holding of data.holdings) {
    for (const measure of holding.measures) collect(measure.period);
    for (const component of holding.components) {
      collect(component.period);
      for (const item of component.evidence) { collect(item.asOf); collect(item.period); }
    }
    for (const ext of holding.extensions ?? []) { collect(ext.asOf); collect(ext.period); }
  }
  for (const measure of data.portfolio.measures) collect(measure.period);
  for (const item of data.portfolio.concentrations) {
    collect(item.period);
    for (const ev of item.evidence) { collect(ev.asOf); collect(ev.period); }
  }
  return dates.sort().at(-1);
}

export const exposureHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: { status: "not-a-feed", basis: "company disclosures" },
  argument: { kind: "free-text", optional: true, placeholder: "AAPL=60% NVDA=40%", description: "Tickers, signed NAV weights, PORT:<id>, or WATCH:<id>. Unweighted lists and watchlists use equal weights." },
  discovery: { aliases: ["EXPO"], dataRequirements: ["Gloom Cloud geographic revenue, disclosed supply chains, KPIs, guidance and credit disclosures", "Portfolio NAV for local PORT weights"],
    limitations: ["Pro: full holdings and up to four-hop paths; free: one holding, one hop.", "Operating exposure estimates, never predicted stock returns.", "Missing relationships and sensitivities remain unknown.", "Basis and reporting period are kept separate."] },
  options: [
    { key: "scenario", type: "string", settingKey: "scenario", defaultValue: DEFAULT_SCENARIO.id!, values: LIBRARY_SCENARIO_IDS.map(value => ({ value })),
      description: "Library scenario id, or use --custom." },
    { key: "custom", type: "string", settingKey: "customScenario", description: "JSON scenario with label and shocks; supports multiple shocks and explicit transmission assumptions." },
    { key: "depth", type: "integer", settingKey: "depth", defaultValue: 2, minimum: 1, maximum: 4, description: "Maximum relationship hops." },
    { key: "nav", type: "string", settingKey: "nav", description: "Positive portfolio NAV in its configured currency; required for PORT." },
    { key: "cash", type: "string", settingKey: "cash", description: "Explicit cash weight as NAV fraction; no normalization." },
    { key: "tab", type: "enum", settingKey: "tab", defaultValue: "table", values: [...TABS], description: "Pane tab." },
    { key: "view", type: "enum", settingKey: "view", defaultValue: "stress", values: ["stress", "country", "supplier", "customer"].map(value => ({ value })), description: "Portfolio stress or concentration grouping." },
  ],
  describe: (args, result) => {
    const payload = result?.metadata?.payload as ExposurePayload | undefined;
    return `Exposure | ${args.rawArgument || "holdings"}${payload ? ` | ${scenarioTitle(payload.scenario)}` : ""}`;
  },
  async load(args, ctx) {
    const input = args.rawArgument.trim();
    const source = /^(PORT|WATCH):(.+)$/i.exec(input);
    let holdings: ExposureRequest["holdings"];
    if (source?.[1]?.toUpperCase() === "PORT") {
      const local = await requireHeadlessPortfolio(source[2]!, ctx);
      holdings = await portfolioHoldings(local.portfolio, local.tickers, readTypedNumber(String(args.options.nav), "--nav"), ctx.marketData);
    } else if (source) {
      const tickers = await requireHeadlessWatchlist(source[2]!, ctx);
      // The host reads the name in any case; membership is kept under the configured id.
      holdings = watchlistHoldings(tickers, findNamedCollection(ctx.config.watchlists, source[2])?.id ?? source[2]!);
    } else holdings = parseHoldings(input);
    const id = String(args.options.scenario ?? DEFAULT_SCENARIO.id);
    const library = args.options.custom ? [] : await fetchScenarios(ctx.apiClient);
    const scenario = args.options.custom ? parseCustomScenario(String(args.options.custom)) : library.find(s => s.id === id);
    if (!scenario) throw new Error(unknownScenarioMessage(id, library));
    const cashWeight = args.options.cash === undefined ? undefined : readTypedNumber(String(args.options.cash), "--cash");
    if (cashWeight !== undefined && (!Number.isFinite(cashWeight) || Math.abs(cashWeight) > 10)) throw new Error("Cash must be a NAV fraction between -10 and 10.");
    if (ctx.signal.aborted) throw new Error("Exposure analysis cancelled.");
    const data = await fetchExposure({ holdings, scenario, depth: Number(args.options.depth ?? 2), ...(cashWeight === undefined ? {} : { cashWeight }) }, ctx.apiClient);
    const drivers = withNotes(driverRows(data), row => row.driver?.notes ?? []);
    const stress = withNotes(portfolioRows(data, "stress"), row => row.incomplete ? row.unknowns : []);
    const concentrations = CONCENTRATION_VIEWS.flatMap(kind => portfolioRows(data, kind).map(row => ({ ...row, kind })));
    const holdingRows = tableRows(data), paths = pathRows(data);
    const preview = previewLines(data);
    // The library's first scenario runs unless another is asked for: the report says so, and what else there is.
    const notes = [...(!args.options.custom && scenario.id === DEFAULT_SCENARIO.id ? [defaultScenarioNote(scenario, library)] : []), ...preview.notes];
    const asOf = latestDisclosureDate(data);
    return { complete: data.lockedHoldings === 0 && data.holdings.every(h => h.status === "quantified") && data.unknowns.length === 0,
      freshness: { status: "not-a-feed", basis: "company disclosures", ...(asOf ? { asOf } : {}) },
      errors: [...preview.lock, ...preview.unknowns], ...(notes.length ? { notes } : {}),
      sections: [
        { title: "Holdings", rows: data.holdings.map(h => ({ symbol: h.symbol, weight: h.weight, status: h.status, measures: h.measures, coverage: h.coverage, unknowns: h.unknowns })),
          textColumns: fitted(holdingColumns(data), holdingRows), textRows: textRows(holdingRows) },
        { title: "Company drivers", rows: data.holdings.flatMap(h => (h.extensions ?? []).map(row => ({ symbol: h.symbol, ...row }))),
          textColumns: fitted(DRIVER_COLUMNS, drivers, [note]), textRows: textRows(drivers) },
        { title: "Paths and evidence", rows: data.holdings.flatMap(h => h.components.map(c => ({ symbol: h.symbol, ...c }))),
          textColumns: fitted(PATH_COLUMNS, paths), textRows: textRows(paths) },
        { title: "Portfolio operating stress", rows: data.portfolio.measures.map(m => ({ ...m })),
          textColumns: fitted(portfolioColumns(data, false, stress), stress, [note]), textRows: textRows(stress) },
        { title: "Concentrations", rows: data.portfolio.concentrations.map(c => ({ ...c })),
          textColumns: fitted(portfolioColumns(data, true, concentrations), concentrations), textRows: textRows(concentrations) },
      ], metadata: { payload: data } };
  },
};
