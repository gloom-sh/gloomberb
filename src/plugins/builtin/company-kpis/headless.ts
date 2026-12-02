import { formatDay } from "../../../utils/day-format";
import { MISSING_VALUE } from "../../../utils/format";
import type { DataTableColumn } from "../../../components";
import { DATE_OPTION_EXAMPLES, isoDateOption } from "../../../utils/calendar-date";
import { optionFlag } from "../../../cli/pane-functions/capabilities";
import { companyDataNotes } from "../../../types/company-from";
import type { HeadlessBundleSection, HeadlessPaneColumn, HeadlessPaneDefinition } from "../../../types/plugin";
import { withoutQuietColumns } from "../shared/research-cells";
import { resolveHeadlessIssuerListing } from "../shared/headless-market-data";
import { companyQuery, fetchCompanyData, type CompanyDataset, type CompanyMode } from "./client";
import { allGuidance, allObservations, companyCellDay, companyCellText, companyColumns, companyEmptyState, companyPreviewNote, guidanceIssueNote, KPI_COVERAGE_NOTE, kpiFreeLimitNote, QUIET_COLUMNS,
  type CompanyRow } from "./model";
import type { KpiPeriod } from "../../../api-client/company-kpis";
import type { KpiObservation } from "../../../api-client/company-kpis";
import { currentKpiSeries } from "./latest";

/** What the server takes as a metric; anything else is not a metric id and is not sent. */
const METRIC_ID = /^[a-z0-9_]{1,80}$/;
/** Filters the free preview ignores: it is fixed at the latest disclosures. */
const PRO_FILTERS = ["basis", "from", "to", "asOf"] as const;
/** The row field behind each pane column, where there is one; exports keep that field's value. */
const ROW_KEYS: Record<string, string> = { scope: "dimensions", issued: "issuedDate" };

/**
 * The pane's table columns, printed as the pane prints them: fiscal labels
 * (FY2024), compact values with their unit (12.48B USD), the scope in words,
 * and Basis and Scope only when a row is not the reported, consolidated
 * figure. Each row's disclosure date follows. The rows keep every field the
 * server sent for exports.
 */
function reportColumns(mode: CompanyMode, history: boolean, revisions: boolean, rows: CompanyRow[], observations: KpiObservation[], period: KpiPeriod["kind"] | null = null, evidence = false): HeadlessPaneColumn[] {
  const columns: DataTableColumn[] = [...companyColumns(mode === "guidance", evidence, history, false, false, period),
    ...(revisions ? [{ id: "revision", label: "Revision", width: 12, align: "left" as const }] : [])];
  return [...withoutQuietColumns(columns, rows, (row, id) => companyCellText(row, id, observations), QUIET_COLUMNS).map((column): HeadlessPaneColumn => ({
    key: column.id === "value" && mode === "guidance" ? "rangeText" : ROW_KEYS[column.id] ?? column.id, header: column.label, align: column.align === "right" ? "right" : "left",
    // A dated cell exports its ISO day; the text writes it as the pane does.
    ...(column.id === "issued" || column.id === "published" ? { textFormat: (_value: unknown, row: Record<string, unknown>) => companyCellText(row as unknown as CompanyRow, column.id, observations) } : {}),
    format: (_value, row) => column.id === "issued" || column.id === "published" ? companyCellDay(row as unknown as CompanyRow, column.id) ?? MISSING_VALUE
      : mode === "guidance" && column.id === "value" && typeof row.rangeText === "string" && /plus or minus|±/i.test(row.rangeText)
      ? `${row.rangeText}${row.currency ? ` ${row.currency}` : ""}`
      : companyCellText(row as unknown as CompanyRow, column.id, observations),
  })), { key: "asOf", header: "As of", format: (value) => typeof value === "string" ? value.slice(0, 10) : MISSING_VALUE, textFormat: (value) => typeof value === "string" ? formatDay(value) : MISSING_VALUE }];
}

const PERIOD_KINDS: readonly KpiPeriod["kind"][] = ["quarter", "half", "ytd", "year", "instant", "other"];
const periodOption = (value: unknown): KpiPeriod["kind"] | null => PERIOD_KINDS.find((kind) => kind === value) ?? null;

function datasetRows(data: CompanyDataset): CompanyRow[] {
  return "series" in data ? allObservations(data) : allGuidance(data);
}

/** The metrics a report has rows for, `revenue (Revenue)`, in the order the server lists them. */
function metricList(rows: CompanyRow[]): string {
  return [...new Map(rows.map((row) => [row.metricId, `${row.metricId} (${row.metric.name})`])).values()].join(", ");
}

/**
 * The free preview is fixed, so a metric asked for is picked out of it here,
 * never answered with another metric's rows. An id the dictionary does not
 * know fails naming the ones this company has. A known metric the preview has
 * no rows for may be among the values it holds back, so that case gives the
 * preview's own counts; only a company with nothing held back has none.
 */
function metricFilter(requested: string, data: CompanyDataset, mode: CompanyMode): { keep: (row: CompanyRow) => boolean; empty?: string } {
  if (!requested) return { keep: () => true };
  const rows = datasetRows(data);
  const whose = data.access === "preview" ? `${data.symbol}'s free preview` : data.symbol;
  const offered = metricList(rows);
  const has = offered ? `${whose} has ${offered}` : `${whose} has no ${mode === "kpis" ? "KPI" : "guidance"} disclosures`;
  const known = data.dictionary.find((metric) => metric.id === requested) ?? rows.find((row) => row.metricId === requested)?.metric;
  if (!known) throw new Error(`${requested} is not a known metric id. ${has}.`);
  const keep = (row: CompanyRow) => row.metricId === requested;
  if (rows.some(keep)) return { keep };
  if (data.access === "preview" && data.lockedRows > 0) {
    return { keep, empty: kpiFreeLimitNote({ metric: known.name, shown: Math.max(0, data.totalRows - data.lockedRows), total: data.totalRows,
      guidance: mode === "guidance" }) };
  }
  return { keep, empty: `${data.symbol} has no ${known.name} (${known.id}) ${mode === "kpis" ? "disclosures" : "guidance"}${offered ? `; it has ${offered}` : ""}.` };
}

/**
 * How old a free preview's rows are: the footer dates the company's newest
 * disclosure, which the fixed preview may not show.
 */
function ageNote(data: CompanyDataset, latest: CompanyRow[], mode: CompanyMode): string | null {
  const shown = latest.map((row) => row.asOf.slice(0, 10)).sort().at(-1);
  const newest = data.asOf?.slice(0, 10);
  if (data.access !== "preview" || !shown || !newest || newest <= shown) return null;
  return `The free preview's latest ${mode === "kpis" ? "KPIs are" : "guidance is"} as of ${shown}, older than ${data.symbol}'s newest disclosure (${newest}).`;
}

export function companyHeadless(mode: CompanyMode): HeadlessPaneDefinition<"bundle"> {
  return {
    shape: "bundle",
    freshness: { source: "Company filings and calls", status: "not-a-feed", basis: "reported data" },
    argument: { kind: "ticker", description: "Listed company ticker, including exchange-qualified global symbols.", placeholder: "ticker" },
    discovery: { aliases: [mode === "kpis" ? "KPIS" : "GUIDE"], dataRequirements: ["Gloom Cloud company disclosures"],
      limitations: ["Pro dataset with a fixed latest preview on Free.", KPI_COVERAGE_NOTE, "Compare matching definition, period, currency, basis and scope.", "Fiscal labels without explicit calendar dates are retained without inferred dates."] },
    options: [
      { key: "tab", type: "enum", settingKey: "tab", defaultValue: "table", values: [{ value: "table", label: mode === "guidance" ? "Tracker" : "Table" }, { value: "chart" }, ...(mode === "guidance" ? [{ value: "history" }] : []), { value: "evidence" }], description: "The pane section to render." },
      { key: "metric", type: "string", settingKey: "metric", description: "Canonical metric ID, such as arr or subscribers.", normalize: (value) => value.trim().toLowerCase() },
      ...(mode === "kpis" ? [{ key: "period", type: "enum" as const, values: PERIOD_KINDS.map((value) => ({ value, ...(value === "year" ? { aliases: ["annual"] } : value === "quarter" ? { aliases: ["quarterly"] } : {}) })),
        pluginState: { pluginId: "ticker-research", key: "company:period" },
        description: "One kind of fiscal period, as the Table's Period view lists them: quarter, half, ytd, year, instant or other. Its change column then says what it compares (Q/Q, Y/Y)." }] : []),
      { key: "basis", type: "enum", values: [{ value: "reported" }, { value: "adjusted" }, { value: "constant_currency" }, { value: "organic" }], description: "Accounting basis filter (Pro)." },
      { key: "from", type: "string", placeholder: "date", description: `First calendar period end, as ${DATE_OPTION_EXAMPLES} (Pro).`, normalize: (value) => isoDateOption(value, "from") },
      { key: "to", type: "string", placeholder: "date", description: `Last calendar period end, as ${DATE_OPTION_EXAMPLES} (Pro).`, normalize: (value) => isoDateOption(value, "to") },
      { key: "asOf", type: "string", placeholder: "date", description: `Point-in-time publication cutoff, as ${DATE_OPTION_EXAMPLES} (Pro).`, normalize: (value) => isoDateOption(value, "as-of") },
    ],
    describe: (args) => `${mode === "kpis" ? "Company KPIs" : "Company guidance"} | ${args.symbols[0]}`,
    async load(args, ctx) {
      const requested = typeof args.options.metric === "string" && args.options.metric !== "all" ? args.options.metric.trim().toLowerCase() : "";
      const options = companyQuery({ ...args.options, metric: METRIC_ID.test(requested) ? requested : undefined });
      const symbol = args.symbols[0]!;
      const data = await fetchCompanyData(mode, symbol, options, ctx.apiClient, await resolveHeadlessIssuerListing(ctx, symbol));
      const { keep: keepMetric, empty } = metricFilter(requested, data, mode);
      const period = mode === "kpis" ? periodOption(args.options.period) : null;
      const keep = (row: CompanyRow) => keepMetric(row) && (!period || row.period.kind === period);
      const observations = "series" in data ? allObservations(data) : [];
      // `--tab evidence` reads the pane's Evidence tab: each figure with its source, quote and filing.
      const evidence = args.options.tab === "evidence";
      // A metric with no rows says why once, in the first section.
      const section = (title: string, rows: CompanyRow[], { history = false, revisions = false, first = false } = {}): HeadlessBundleSection => {
        const shown = rows.filter(keep);
        return { title, columns: reportColumns(mode, history, revisions, shown, observations, period, evidence), rows: shown.map((row) => ({ ...row })), ...(empty && first ? { empty } : {}) };
      };
      // A history that is the latest rows again (one figure per metric on file) is not printed twice.
      const beyond = (rows: CompanyRow[], latestRows: CompanyRow[]) => {
        const ids = new Set(latestRows.filter(keep).map((row) => row.id));
        const shown = rows.filter(keep);
        return shown.length !== ids.size || shown.some((row) => !ids.has(row.id));
      };
      const latest = ("series" in data ? currentKpiSeries(data.series).map((series) => series.latest) : data.guidance).filter(keep);
      const ignored = data.access === "preview" ? PRO_FILTERS.filter((key) => typeof args.options[key] === "string" && args.options[key] !== "") : [];
      // An older outlook's days read first in the text; JSON and CSV keep them in ISO.
      const reportNotes = (day?: (iso: string) => string) => [ageNote(data, latest, mode),
        ...("guidance" in data ? data.guidance.filter(keep).flatMap((row) => {
          const note = guidanceIssueNote(row, data.guidance, day);
          return note ? [`${row.metric.name}: ${note}.`] : [];
        }) : []),
        ignored.length ? `The free preview is fixed: ${ignored.map(optionFlag).join(", ")} ${ignored.length > 1 ? "need" : "needs"} Gloom Pro.` : null,
        ...companyDataNotes(data.companyFrom)].filter((note): note is string => !!note);
      const notes = reportNotes((iso) => iso);
      const textNotes = reportNotes();
      // A company with nothing on file says so once, as the pane does, rather than "not covered".
      const nothingOnFile = datasetRows(data).length === 0 && data.lockedRows === 0 && !requested;
      const { title, hint } = companyEmptyState(mode, symbol, { tab: "table", hasRows: !nothingOnFile }, "cli");
      return { complete: !data.truncated, ...(nothingOnFile ? { empty: [title, hint].filter(Boolean).join(" ") } : {}), errors: data.truncated ? [data.access === "preview" ? companyPreviewNote(data, mode === "guidance") : "Response limit reached; narrow the metric or date range"] : [],
        ...(notes.length ? { notes, textNotes } : {}),
        sections: "series" in data ? [
          section("Latest KPIs", currentKpiSeries(data.series).map((series) => series.latest), { first: true }),
          ...(beyond(data.series.flatMap((series) => series.observations), currentKpiSeries(data.series).map((series) => series.latest))
            ? [section("KPI history", data.series.flatMap((series) => series.observations))] : []),
          section("Revisions and conflicts", data.revisions, { revisions: true }),
        ] : [section("Latest disclosed guidance", data.guidance, { first: true }),
          ...(beyond(data.history, data.guidance) ? [section("Guidance history", data.history, { history: true })] : [])],
        metadata: { symbol: data.symbol, asOf: data.asOf, access: data.access, coverage: data.coverage, dictionary: data.dictionary,
          lockedRows: data.lockedRows, totalRows: data.totalRows, methodology: data.methodology } };
    },
  };
}
