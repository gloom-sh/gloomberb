import { MISSING_VALUE } from "../../../../utils/format";
import type { CotClass, CotClassSummary, CotContractPayload, CotFamily, CotHistoryPoint } from "../../../../api-client/cot";
import type { HeadlessPaneColumn, HeadlessPaneDefinition } from "../../../../types/plugin";
import { loadCotBoard, fetchCotContract } from "./client";
import { COT_CLASSES, COT_FAMILIES, COT_MAJOR_CODES, COT_POSITIONS, COT_SCOPES, cotClass, cotContractCode, cotContractUnitText, cotDefaultFamily, cotFamily, cotInteger, cotMarketName, cotPositions, cotPositionsText, cotProxyFor, cotProxyNote, cotRoot, cotScope, cotUnknownMarketMessage } from "./model";
import { COMMODITIES_VIEW_STATE } from "../commodities-energy/view-state";
import { REPORT_ROWS } from "../../shared/headless-options";
import { DATE_OPTION_EXAMPLES, isoDateOption } from "../../../../utils/calendar-date";

const camelClass = (id: CotClass) => id.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase());
const rounded = (value: number | null, digits: number) => value == null ? null : Number(value.toFixed(digits));
const count = (value: unknown) => cotInteger(typeof value === "number" ? value : null);
const signed = (value: unknown) => cotInteger(typeof value === "number" ? value : null, true);
const percent = (value: unknown) => typeof value === "number" ? `${value > 0 ? "+" : ""}${value.toFixed(1)}%` : MISSING_VALUE;
const rank = (value: unknown) => typeof value === "number" ? value.toFixed(0) : MISSING_VALUE;

/** The CFTC's full publisher name for exports of its reports. */
const COT_PUBLISHER = "Commodity Futures Trading Commission (CFTC)";
const DAY_MINUTES = 24 * 60;
/**
 * How often each publisher reports, and the age of its newest report at which
 * one has been missed. The CFTC publishes a Monday's positions on Wednesday
 * and a Wednesday's on Friday, so 11 days allows a holiday week without a
 * release. ICE publishes a Tuesday's on Friday: two weeks, as for a board
 * that holds both.
 */
const COT_CADENCE: Record<CotContractPayload["source"], { basis: string; maxAgeMinutes: number }> = {
  "CFTC": { basis: "twice-weekly report", maxAgeMinutes: 11 * DAY_MINUTES },
  "ICE Futures Europe": { basis: "weekly report", maxAgeMinutes: 14 * DAY_MINUTES },
  "CFTC / ICE Futures Europe": { basis: "twice-weekly and weekly reports", maxAgeMinutes: 14 * DAY_MINUTES },
};
/** The report's date, publisher and cadence, and its release as Gloom Cloud states it. */
function cotReleased(data: Pick<CotContractPayload, "asOf" | "publishedAt" | "source">) {
  const { asOf, publishedAt, source } = data;
  return { freshness: { asOf, source, publisher: source === "CFTC" ? COT_PUBLISHER : source, ...COT_CADENCE[source], ...(publishedAt ? { publishedAt } : {}) } };
}

/** The pane's columns: percentiles as their rank value, net share of open interest to one decimal. */
function cotPositionRow(row: CotClassSummary) {
  return { long: row.long, short: row.short, spreading: row.spreading, net: row.net,
    netPercentOfOpenInterest: rounded(row.netPercentOfOpenInterest, 1), weeklyChange: row.weeklyChange, previousReportDate: row.previousReportDate,
    oneYearPercentile: rounded(row.percentile1Y.value, 0), threeYearPercentile: rounded(row.percentile3Y.value, 0),
    allHistoryPercentile: rounded(row.percentileAll?.value ?? null, 0) };
}
/**
 * A market's title line: its name, the report date (the day the positions are
 * of) and what one contract is, so a net of +207,879 reads in ounces too.
 */
function cotContractTitle(data: CotContractPayload, code: string): string {
  const units = cotContractUnitText(data.contract?.contractUnits);
  return [data.contract ? cotMarketName(data.contract.marketName) : code, data.asOf ? `report date ${data.asOf}` : null, units,
    data.scope === "combined" ? cotPositionsText(data.scope) : null].filter(Boolean).join("  ·  ");
}
/** What every position counts: an export's `currency_or_unit`. */
const COT_UNIT = "contracts";
/** The first positions of the CFTC's two reports a week. It reported once a week before them, as ICE still does. */
const COT_TWICE_WEEKLY_FROM = "2026-12-14";
/** An export's `interval`: how often reports came when these positions were taken. */
const cotInterval = (code: string, reportDate: string | null) =>
  !code.startsWith("ICE") && reportDate != null && reportDate >= COT_TWICE_WEEKLY_FROM ? "twice weekly" : "weekly";
/** Every trader class of every report, each once, in the reports' order. */
const TRADER_CLASSES = [...new Set(Object.values(COT_CLASSES).flat().map(({ value }) => value))];

/** The reports newest first, the newest `limit` of them when given. */
function cotReportRows(history: readonly CotHistoryPoint[], limit: number | null): CotHistoryPoint[] {
  const newest = [...history].reverse();
  return limit == null ? newest : newest.slice(0, limit);
}

/**
 * What the text board heads its net column with: the class it counts, "Net
 * noncommercial" or "Net managed money". The same market nets +185,473 as one
 * and +223,784 as the other, and a bare "Net" left a reader to guess which.
 * Exports keep `Net`, the column scripts read it by.
 */
function cotBoardNetHeader(family: CotFamily, traderClass: CotClass): string {
  const label = COT_CLASSES[family].find((row) => row.value === traderClass)?.label ?? traderClass;
  return `Net ${label.toLowerCase()}`;
}

const POSITION_COLUMNS: HeadlessPaneColumn[] = [
  { key: "net", header: "Net", align: "right", format: signed },
  // The change since the previous report: a week for ICE, days for the CFTC. Exports keep the column name scripts read.
  { key: "weeklyChange", header: "1W Δ", textHeader: "Chg", align: "right", format: signed },
  { key: "netPercentOfOpenInterest", header: "Net % OI", align: "right", format: percent },
  { key: "oneYearPercentile", header: "Pctl 1Y", align: "right", format: rank },
  { key: "threeYearPercentile", header: "Pctl 3Y", align: "right", format: rank },
  // Every stored report of the market, from its first (back to 1986 for the oldest Legacy markets).
  { key: "allHistoryPercentile", header: "Pctl All", align: "right", format: rank },
];

/**
 * The grain markets the CFTC moved from thousands of bushels to contracts in
 * January 1998, each under a new code: their Legacy reports before that are
 * under the old code, a separate market here (not joined to the new one).
 */
const COT_CODES_BEFORE_1998: Readonly<Record<string, string>> = {
  "001602": "001601", // wheat, CBOT
  "001612": "001611", // wheat, Kansas City
  "001626": "001621", // wheat, Minneapolis
  "001627": "001624", // white wheat, Minneapolis
  "002602": "002601", // corn
  "004603": "004601", // oats
  "005602": "005601", // soybeans
};

/**
 * What the history section says about how far back it reaches: the history
 * `--since` asked for begins after the market's first report, or the server
 * has none that old.
 */
function cotHistoryNote(data: CotContractPayload, since: string | null): string | null {
  const first = data.history[0]?.reportDate;
  if (!since || !first || first <= since) return null;
  if (!data.historyStart || data.historyStart <= since) return `Positions before ${first} are not available yet.`;
  const previous = data.reportFamily === "legacy" ? COT_CODES_BEFORE_1998[data.contract?.contractCode ?? ""] : undefined;
  return previous
    ? `Reports under CFTC code ${data.contract!.contractCode} start ${data.historyStart}, when the CFTC began counting this market in contracts; its earlier reports are under its previous code ${previous}, in thousands of bushels, and are not joined to these. --since ${since} lists from ${data.historyStart}.`
    : `The first report of this market in Gloom Cloud is ${data.historyStart}; --since ${since} lists from there.`;
}

export const cotHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  // Each report states its publisher's cadence (`cotReleased`).
  freshness: { source: "Commitments of Traders", status: "not-a-feed", basis: "published report", observedKey: "reportDate", maxAgeMinutes: 14 * DAY_MINUTES },
  argument: { kind: "free-text", optional: true, placeholder: "code or name", description: "Futures root (KC), commodity name (coffee, Brent, gasoil) or CFTC/ICE market code; omit for the extremes board." },
  options: [{ key: "report", type: "enum", values: COT_FAMILIES.map(({ value }) => ({ value })), description: "Report: legacy (default), disaggregated (default for ICE Europe markets), or tff (Traders in Financial Futures)." },
    { key: "traderClass", type: "enum", values: TRADER_CLASSES.map((value) => ({ value })), description: "Trader class for the extremes board; defaults by report family.",
      pluginState: { pluginId: COMMODITIES_VIEW_STATE.cot, key: "class" } },
    { key: "positions", type: "enum", values: COT_POSITIONS.map(({ value }) => ({ value })), defaultValue: "futures-only", description: "Futures positions only, or futures and options combined, as in the pane.",
      pluginState: { pluginId: COMMODITIES_VIEW_STATE.cot, key: "positions" } },
    { key: "scope", type: "enum", values: COT_SCOPES.map(({ value }) => ({ value })), defaultValue: "major", description: "Markets on the extremes board, as in the pane.",
      pluginState: { pluginId: COMMODITIES_VIEW_STATE.cot, key: "scope" } },
    { key: "since", type: "string", placeholder: "date", example: "--since 2006-06-13",
      description: `First report date a market lists, as ${DATE_OPTION_EXAMPLES}; three years by default. Ranks always read every report.`,
      normalize: (value) => isoDateOption(value, "since") },
    // Reports come newest first, so --tail asks for the same newest n as --limit.
    { key: "limit", type: "integer", aliases: ["tail", "weeks", "rows"], minimum: 1, maximum: 2000, shot: REPORT_ROWS,
      description: "Newest reports for one market, or first rows of the extremes board; every row by default." }],
  discovery: { aliases: ["COT", "CFTC"], dataRequirements: ["Gloom Cloud CFTC and ICE Futures Europe history"], limitations: ["Positions aggregate all maturities; combined adds options, delta-adjusted.", "Legacy, disaggregated and TFF classes differ.", "Observation date is not publication date.", "Some markets have short or suppressed histories."] },
  describe: "Commitments of Traders positioning",
  async load(args, ctx) {
    const family = cotFamily(args.options.report ?? cotDefaultFamily(cotContractCode(args.argument)));
    const positions = cotPositions(args.options.positions);
    if (args.argument) {
      const code = cotContractCode(args.argument);
      if (!code) throw new Error(cotUnknownMarketMessage(args.argument));
      const proxy = cotProxyFor(args.argument);
      const since = typeof args.options.since === "string" && args.options.since ? args.options.since : null;
      const data = await fetchCotContract(code, family, ctx.apiClient, positions, since ?? undefined);
      const historyNote = cotHistoryNote(data, since);
      const classes = data.positions.map((row) => row.id);
      const limit = args.options.limit == null ? null : Number(args.options.limit);
      const reports = cotReportRows(data.history, limit);
      const historyColumns: HeadlessPaneColumn[] = [{ key: "reportDate", header: "Report date" }, { key: "released", header: "Released" },
        { key: "openInterest", header: "Open interest", align: "right", format: count },
        ...classes.map((id) => ({ key: `${camelClass(id)}Net`, header: `${data.positions.find((row) => row.id === id)?.label ?? id} net`, align: "right" as const, format: signed }))];
      // Every exported row names the market by the root a reader knows it by (GC) and counts in contracts.
      const contractCode = data.contract?.contractCode ?? code;
      const identity = { symbol: cotRoot(contractCode) ?? code, unit: COT_UNIT };
      return { sections: [{ title: cotContractTitle(data, code), ...identity, interval: cotInterval(contractCode, data.asOf),
        columns: [{ key: "class", header: "Class" }, { key: "long", header: "Long", align: "right", format: count },
          { key: "short", header: "Short", align: "right", format: count }, ...POSITION_COLUMNS],
        rows: data.positions.map((row) => ({ class: row.label, ...cotPositionRow(row) })) },
      { title: reports.length < data.history.length ? `Positions by report  ·  newest ${reports.length} of ${data.history.length}` : "Positions by report",
        ...identity, rowAsOfKey: "reportDate", rowIntervalKey: "interval",
        columns: historyColumns,
        // Each report's scheduled release, for an export read as of a past week; the text keeps to the positions.
        textColumns: historyColumns.filter((column) => column.key !== "released"),
        rows: reports.map((row) => ({ reportDate: row.reportDate, released: row.publishedAt ?? null, openInterest: row.openInterest, interval: cotInterval(contractCode, row.reportDate),
          ...Object.fromEntries(row.positions.map((position) => [`${camelClass(position.id)}Net`, position.net])) })) }],
      // "jet fuel" reads heating oil's positions, and says so.
      ...(proxy || historyNote ? { notes: [...(proxy ? [cotProxyNote(proxy)] : []), ...(historyNote ? [historyNote] : [])] } : {}),
      errors: data.gaps, metadata: { ...data, complete: data.status === "available" }, ...cotReleased(data) };
    }
    const traderClass = cotClass(family, args.options.traderClass);
    if (args.options.traderClass && traderClass !== args.options.traderClass) throw new Error("Trader class does not belong to this report family");
    const scope = cotScope(args.options.scope);
    const data = await loadCotBoard(family, traderClass, ctx.refresh, positions, ctx.apiClient);
    const scopedRows = data.rows.filter((row) => scope === "all" || COT_MAJOR_CODES.has(row.contractCode));
    const limit = args.options.limit == null ? null : Number(args.options.limit);
    const rows = limit == null ? scopedRows : scopedRows.slice(0, limit);
    const title = ["Positioning extremes", data.asOf ? `report date ${data.asOf}` : null,
      positions === "combined" ? cotPositionsText(positions) : null].filter(Boolean).join("  ·  ");
    return { sections: [{ title,
      unit: COT_UNIT, rowSymbolKey: "root", rowAsOfKey: "reportDate", rowIntervalKey: "interval",
      columns: [{ key: "marketName", header: "Market" }, { key: "contractCode", header: "Code" },
        ...POSITION_COLUMNS.map((column) => column.key === "net" ? { ...column, textHeader: cotBoardNetHeader(family, traderClass) } : column),
        { key: "openInterest", header: "Open interest", align: "right", format: count }, { key: "reportDate", header: "As of", omitWhenSame: true }],
      rows: rows.map((row) => ({ contractCode: row.contractCode, root: cotRoot(row.contractCode) ?? row.contractCode, marketName: cotMarketName(row.marketName), reportDate: row.reportDate, openInterest: row.openInterest, interval: cotInterval(row.contractCode, row.reportDate), ...cotPositionRow(row.position) })) }],
    ...(rows.length < scopedRows.length ? { notes: [`Showing the first ${rows.length} of ${scopedRows.length} markets.`] } : {}),
    errors: data.gaps, metadata: { ...data, rows, scope, complete: data.status === "available" }, ...cotReleased(data) };
  },
};
