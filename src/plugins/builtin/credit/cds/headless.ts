import { MISSING_VALUE } from "../../../../utils/format";
import { formatDay } from "../../../../utils/day-format";
import { isoDayEntries } from "../../shared/day-entries";
import { countOf, freePreviewNote } from "../../shared/free-preview";
import { enumOption, intOption } from "../../shared/headless-options";
import type {
  HeadlessBundleResult,
  HeadlessBundleSection,
  HeadlessPaneColumn,
  HeadlessPaneDefinition,
  HeadlessPaneEntry,
  HeadlessPaneLoadArgs,
  HeadlessPaneRow,
} from "../../../../types/plugin";
import {
  CDS_TRADE_DAYS,
  coveredIssuersFrom,
  loadCdsActivity,
  loadCdsSpreadHistory,
  loadCdsSpreadLevels,
  type CdsActivity,
  type CdsFetch,
  type CdsHistoryFetch,
  type CdsLevelsFetch,
  type CdsSpreadHistory,
  type CoveredIssuers,
  type InstrumentSearch,
} from "./client";
import { formatContract, levelKinds } from "../credit-boards/model";
import {
  DEFAULT_TRADE_SORT,
  ISSUER_LIST_SORTS,
  cdsFreshness,
  cdsObservationOf,
  displayIssuerName,
  formatBp,
  formatEventStamp, formatEventTime,
  formatNotional,
  formatPoints,
  formatPointsMove,
  formatQuoted,
  formatQuotedMove,
  formatSpreadMove,
  formatSpreadRange,
  formatUpfront,
  sharedUpfrontCurrency,
  hasPointsQuotes,
  issuerListSort,
  sharedTradeCoupon,
  quotedLevel,
  lastTradeOf,
  newerPrintThanLevel,
  noLevelMessage,
  noTradesMessage,
  sortIssuers,
  sortTrades,
  spreadSummary,
  staleLevelText,
  summarizeIssuers,
  tradesForEntity,
  withSpreadLevels,
  type CdsIssuerSummary,
  type CdsQuoteUnit,
  type CdsSpreadLevels,
  type CdsTrade,
} from "./model";

const numberOrNull = (value: unknown) => (typeof value === "number" ? value : null);
const unitOf = (row: HeadlessPaneRow): CdsQuoteUnit => (row.unit === "pts" ? "pts" : "bp");

/**
 * A level and its moves are numbers with their unit beside them, as the index board's are: bp, or
 * `pts` for a name quoted in points upfront.
 */
const quotedColumn = (key: string, header: string, move: boolean): HeadlessPaneColumn => ({
  key,
  header,
  align: "right",
  unitKey: "unit",
  textFormat: (value, row) => (move ? formatQuotedMove : formatQuoted)(unitOf(row), numberOrNull(value)),
});

const ISSUER_COLUMNS: HeadlessPaneColumn[] = [
  { key: "issuer", header: "Issuer" },
  { key: "trades", header: "Trades", align: "right" as const },
  { key: "lastTradeAt", header: "Last UTC", clockHeader: "Last", shrink: false, format: (value: unknown) => formatEventTime(Number(value)), textFormat: (value: unknown) => formatEventStamp(Number(value)) },
  quotedColumn("level", "5Y", false),
  quotedColumn("change1W", "1W", true),
  quotedColumn("change1M", "1M", true),
  { key: "spread5yDate", header: "5Y date", shrink: false, format: (value: unknown) => (typeof value === "string" ? formatDay(value) : MISSING_VALUE) },
];

/**
 * A listed issuer as the report keeps it: its level and moves as quoted, with their unit, beside the
 * level in bp it always has.
 */
function issuerRow(row: CdsIssuerSummary): HeadlessPaneRow {
  const quoted = quotedLevel(row);
  return {
    key: row.key,
    issuer: row.issuer,
    trades: row.trades,
    lastTradeAt: row.lastTradeAt,
    latestSpreadBp: row.latestSpreadBp,
    spread5yBp: row.spread5yBp,
    spread5yDate: row.spread5yDate,
    quote: row.quote,
    level: quoted.level,
    change1W: quoted.change1w,
    change1M: quoted.change1m,
    unit: quoted.unit,
    ...(row.quote === "upfront" ? { couponBp: row.couponBp } : {}),
    asOf: row.spread5yDate ?? row.lastTradeAt,
  };
}

/** Days of a named issuer's daily 5Y levels the report lists; the line holds two years. */
const DAILY_DAYS = { defaultValue: 365, minimum: 30, maximum: 730 };

/**
 * Each day's 5Y level on the contract on the run that day, newest first, over the last `days`: the
 * chart as a table, which `--csv --section daily` exports.
 */
function dailySection(history: CdsSpreadHistory, days: number, name: string): HeadlessBundleSection {
  const latest = history.points.at(-1)?.date;
  const from = latest ? new Date(Date.parse(`${latest}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10) : "";
  // A name quoted upfront lists each day's points beside its spread.
  const upfront = history.quote === "upfront";
  const shown = history.points.filter((point) => point.date > from).reverse();
  const kinds = levelKinds(shown, (point) => point.kind);
  return {
    title: "Daily",
    columns: [
      { key: "day", header: "Date" },
      { key: "spreadBp", header: "5Y spread", align: "right" as const, format: (value: unknown) => formatBp(value as number | null) },
      ...(upfront ? [{
        key: "upfrontPts",
        header: "5Y upfront",
        align: "right" as const,
        unitKey: "unit",
        textFormat: (value: unknown) => formatPoints(numberOrNull(value)),
      }] : []),
      { key: "prints", header: "Prints", align: "right" as const },
      { key: "maturity", header: "Contract", format: (value: unknown) => formatContract(typeof value === "string" ? value : null) },
      ...kinds.columns,
    ],
    rows: shown
      .map((point) => ({
        day: point.date,
        spreadBp: point.spreadBp,
        ...(upfront ? { upfrontPts: point.upfrontPts ?? null } : {}),
        unit: upfront ? "pts" : "bp",
        prints: point.prints,
        maturity: point.maturity,
        ...kinds.row(point),
      })),
    empty: "No daily 5Y levels.",
    symbol: name,
    rowUnitKey: "unit",
    rowAsOfKey: "day",
  };
}

function tradeForFormatting(row: Record<string, unknown>): CdsTrade {
  return row as unknown as CdsTrade;
}

const TRADE_COLUMNS: HeadlessPaneColumn[] = [
  { key: "eventAt", header: "Time UTC", clockHeader: "Time", shrink: false, format: (value: unknown) => formatEventTime(Number(value)), textFormat: (value: unknown) => formatEventStamp(Number(value)) },
  // One name's trades: its name heads the report, not every row.
  { key: "issuer", header: "Issuer", omitWhenSame: true },
  { key: "maturity", header: "Maturity" },
  {
    key: "notional",
    header: "Notional",
    align: "right" as const,
    format: (_value: unknown, row: Record<string, unknown>) => formatNotional(tradeForFormatting(row)),
  },
  // As the pane: a currency, a coupon every print shares and a spread none carries leave the text; exports keep them.
  { key: "currency", header: "CCY", omitWhenSame: true },
  { key: "couponBp", header: "Coupon", align: "right" as const, format: (value: unknown) => formatBp(value as number | null), omitWhenSame: true },
  { key: "spreadBp", header: "Spread", align: "right" as const, format: (value: unknown) => formatBp(value as number | null), omitWhenEmpty: true },
  {
    key: "upfront",
    header: "Abs upfront",
    align: "right" as const,
    format: (_value: unknown, row: Record<string, unknown>) => formatUpfront(tradeForFormatting(row)),
  },
];

/**
 * A print that quoted points upfront in its spread field reads in a Points
 * column, shown when one did; exports write the number as quoted.
 */
const POINTS_COLUMN: HeadlessPaneColumn = {
  key: "pointsUpfront",
  header: "Points",
  align: "right",
  format: (value: unknown) => (typeof value === "number" ? String(value) : MISSING_VALUE),
  textFormat: (value: unknown) => formatPoints(numberOrNull(value)),
};

const tradeColumns = (points: boolean): HeadlessPaneColumn[] => (
  points ? [...TRADE_COLUMNS.slice(0, -1), POINTS_COLUMN, TRADE_COLUMNS.at(-1)!] : TRADE_COLUMNS
);

/**
 * The pane's figures over its 5Y chart, as label and value lines: the level,
 * its date, the 1W and 1M moves through the roll and the range charted, in
 * bp, or for a name quoted upfront in points with its coupon. JSON keeps the
 * numbers; text and CSV read as the pane does, CSV with its days in ISO.
 */
function spreadEntries(history: CdsSpreadHistory, trades: readonly CdsTrade[] = []): HeadlessPaneEntry[] {
  const summary = spreadSummary(history);
  if (!summary) return [];
  const { unit } = summary;
  // A level well before the name's newest print is flagged stale beside its date, with the print named.
  const newer = newerPrintThanLevel(summary, trades);
  const date: HeadlessPaneEntry = newer
    ? { key: "date", label: "Date", value: summary.date, formatted: `${summary.date} · ${staleLevelText(newer, (day) => day)}` }
    : { key: "date", label: "Date", value: summary.date };

  const range = summary.range ? {
    key: "range",
    label: "Range",
    value: unit === "pts"
      ? { lowPts: summary.range.low, highPts: summary.range.high, since: summary.range.since }
      : { lowBp: summary.range.low, highBp: summary.range.high, since: summary.range.since },
    formatted: `${formatSpreadRange(unit, summary.range)} since ${summary.range.since}`,
  } : null;
  // A level that is the day's settlement price says so beside its date; one from trades says nothing.
  const kind = summary.settlement ? [{ key: "kind", label: "Level", value: "settlement" }] : [];
  if (unit === "pts") {
    return [
      { key: "upfrontPts", label: "5Y upfront", value: summary.level, formatted: formatPoints(summary.level), unit: "pts" },
      { key: "couponBp", label: "Coupon", value: summary.couponBp, formatted: formatBp(summary.couponBp) },
      date,
      ...kind,
      { key: "change1wPts", label: "1W change", value: summary.change1w, formatted: formatPointsMove(summary.change1w), unit: "pts" },
      { key: "change1mPts", label: "1M change", value: summary.change1m, formatted: formatPointsMove(summary.change1m), unit: "pts" },
      ...(range ? [range] : []),
    ];
  }
  return [
    { key: "spreadBp", label: "5Y spread", value: summary.level, formatted: formatBp(summary.level) },
    date,
    ...kind,
    { key: "change1wBp", label: "1W change", value: summary.change1w, formatted: formatSpreadMove(summary.change1w) },
    { key: "change1mBp", label: "1M change", value: summary.change1m, formatted: formatSpreadMove(summary.change1m) },
    ...(range ? [range] : []),
  ];
}

interface CdsReportInputs {
  activity: CdsActivity;
  /** The issuer's 5Y line, or the error that kept it out. */
  history?: CdsSpreadHistory | Error | null;
  /** Each listed issuer's 5Y level, or the error that kept them out. */
  levels?: CdsSpreadLevels | Error | null;
  /** The list's `--sort`. */
  sort?: unknown;
  /** Days of the issuer's daily levels listed. */
  days?: number;
}

function projectCdsHeadless({ activity, history, levels, sort, days = DAILY_DAYS.defaultValue }: CdsReportInputs): HeadlessBundleResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const metadata = { issuer: activity.issuer, days: activity.days };
  if (activity.query) {
    const line = history instanceof Error || !history ? null : history;
    if (history instanceof Error) errors.push("5Y spread history unavailable.");
    const trades = tradesForEntity(activity.trades, line?.issuer ?? activity.issuer, Boolean(line?.issuer));
    // A plan without the trades gets their count, and the line's latest day alone.
    const preview = activity.preview ?? null;
    // A name that matched no covered issuer, with no trades and no line under it on the tape either.
    const unmatched = activity.unmatched && !trades.length && !preview?.lockedRows && line && !line.issuer ? activity.unmatched : null;
    const empty = noTradesMessage({ query: activity.query, issuer: activity.issuer, days: activity.days, unmatched });
    const entries = line ? spreadEntries(line, trades).filter((entry) => !line.preview || !String(entry.key).startsWith("change")) : [];
    // The name the tape was queried for heads the figures, as in the pane, so a ticker says what it became;
    // a name sent as typed takes the one the tape answered with.
    const name = displayIssuerName((activity.unmatched ? line?.issuer : null) ?? activity.issuer ?? line?.issuer ?? activity.query);
    const why = line ? noLevelMessage(line.noLevelReason, line.points.at(-1)?.date ?? null) : null;
    if (why) notes.push(`${why}.`);
    else if (unmatched) {
      if (!unmatched.nearest.length) notes.push("fn CDS lists the covered issuers.");
    } else if (line && entries.length === 0) notes.push(`No 5Y spread level for ${name} in the last two years.`);
    if (preview && !unmatched) {
      // "Carnival Corporation Ltd." ends the sentence itself.
      const sentenceName = name.replace(/\.$/, "");
      errors.push(freePreviewNote({
        shows: entries.length ? `the latest 5Y level of ${sentenceName}` : `whether ${sentenceName} has a 5Y level`,
        adds: `${preview.lockedRows ? `its ${countOf(preview.lockedRows, "trade")} of the last ${activity.days} days and ` : ""}the 1W and 1M moves`,
        historyFrom: line?.preview?.historyStart,
      }));
    }
    const coupon = line && spreadSummary(line)?.unit === "pts" ? null : sharedTradeCoupon(trades);
    if (coupon != null) notes.push(`Every trade is on a ${formatBp(coupon)} running coupon.`);
    // The 5Y figures are dated by their level's day, each trade and each daily level by its own.
    const levelDate = line ? spreadSummary(line)?.date : undefined;
    const upfrontCurrency = sharedUpfrontCurrency(trades);
    const sections: HeadlessBundleSection[] = [
      ...(!entries.length ? [{ title: "Level coverage", columns: [
        { key: "issuer", header: "Issuer" }, { key: "tenor", header: "Tenor" }, { key: "status", header: "Status" }, { key: "reason", header: "Reason" },
      ], rows: [{ issuer: name, tenor: "5Y", status: history instanceof Error ? "check-failed" : unmatched ? "not-covered" : why ? "not-derivable" : "no-traded-level",
        spreadBp: null, reason: history instanceof Error ? "The spread history check failed." : unmatched ? empty : why ?? `No traded 5Y level on file for ${name} in the last two years.` }] }] : []),
      // The figures' days read first in the text; JSON and CSV keep them in ISO.
      ...(entries.length ? [{ title: name, ...isoDayEntries(entries), symbol: name, ...(levelDate ? { asOf: levelDate } : {}) }] : []),
      ...(preview ? [] : [{
        title: "Trades",
        columns: tradeColumns(hasPointsQuotes(trades)),
        // As the pane: one upfront currency for every print heads the column instead of trailing each amount.
        ...(upfrontCurrency ? { textColumns: tradeColumns(hasPointsQuotes(trades)).map((column) => column.key === "upfront"
          ? { ...column, textHeader: `Abs upfront ${upfrontCurrency}`,
            format: (_value: unknown, row: Record<string, unknown>) => formatUpfront(tradeForFormatting(row), upfrontCurrency) }
          : column) } : {}),
        rows: sortTrades(trades, DEFAULT_TRADE_SORT).map((trade) => ({ ...trade })),
        empty,
        rowSymbolKey: "issuer",
        rowUnitKey: "currency",
        rowAsOfKey: "eventAt",
      }]),
      ...(line?.points.length && !line.preview ? [dailySection(line, days, name)] : []),
    ];
    return {
      sections,
      metadata: {
        ...metadata,
        ...(preview ? { access: "preview", lockedTrades: preview.lockedRows } : {}),
        ...(line?.noLevelReason ? { noLevelReason: line.noLevelReason } : {}),
        ...(line?.points.length ? { quote: spreadSummary(line)!.unit === "pts" ? "upfront" : "spread" } : {}),
        // The level is stale beside a newer print: when, on which contract, and its quote in the level's unit.
        ...(() => {
          const newer = line ? newerPrintThanLevel(spreadSummary(line), trades) : null;
          return newer ? { staleLevel: { newestPrintAt: new Date(newer.at).toISOString(), newestPrintDate: newer.date,
            maturity: newer.maturity, value: newer.value, unit: newer.unit, daysAfterLevel: newer.days } } : {};
        })(),
      },
      freshness: (() => {
        const lastTrade = lastTradeOf(trades, line?.points);
        return cdsFreshness(lastTrade, cdsObservationOf(lastTrade, line?.points));
      })(),
      ...(errors.length ? { errors } : {}),
      ...(notes.length ? { notes } : {}),
    };
  }
  const empty = noTradesMessage({ query: null, issuer: null, days: activity.days });
  const preview = activity.preview ?? null;
  if (preview) {
    errors.push(freePreviewNote({
      shows: `${countOf(preview.issuers.length, "issuer")} with the latest 5Y level`,
      adds: `the other ${preview.lockedRows}, the 1W and 1M moves, every trade and the daily levels`,
    }));
  } else if (levels instanceof Error) errors.push("5Y spreads unavailable.");
  const issuers = preview?.issuers ?? withSpreadLevels(summarizeIssuers(activity.trades), levels instanceof Error ? null : levels ?? null);
  return {
    sections: [{
      title: "Issuers",
      columns: preview ? ISSUER_COLUMNS.filter((column) => column.key !== "change1W" && column.key !== "change1M") : ISSUER_COLUMNS,
      rows: sortIssuers(issuers, issuerListSort(sort)).map(issuerRow),
      empty,
      // Each row is its issuer's, in the unit it is quoted in (bp, or pts upfront), on its own day.
      rowSymbolKey: "issuer",
      rowUnitKey: "unit",
      rowAsOfKey: "asOf",
    }],
    metadata: { ...metadata, sort: issuerListSort(sort).columnId, ...(preview ? { access: "preview", lockedRows: preview.lockedRows } : {}) },
    freshness: cdsFreshness(lastTradeOf(preview ? issuers.map((row) => ({ eventAt: row.lastTradeAt })) : activity.trades)),
    ...(errors.length ? { errors } : {}),
  };
}

function settled<T>(pending: Promise<T>): Promise<T | Error> {
  return pending.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
}

interface CdsHeadlessDependencies {
  load(
    args: HeadlessPaneLoadArgs,
    issuer: string | null,
    fetchCds: CdsFetch,
    searchInstruments: InstrumentSearch,
    coveredIssuers: CoveredIssuers,
  ): Promise<CdsActivity>;
  loadHistory?(issuer: string, fetchHistory: CdsHistoryFetch): Promise<CdsSpreadHistory>;
  loadLevels?: typeof loadCdsSpreadLevels;
}

const defaultDependencies: CdsHeadlessDependencies = {
  load: (_args, issuer, fetchCds, searchInstruments, coveredIssuers) => (
    loadCdsActivity(issuer, fetchCds, searchInstruments, coveredIssuers)
  ),
  loadHistory: (issuer, fetchHistory) => loadCdsSpreadHistory(issuer, fetchHistory),
  loadLevels: loadCdsSpreadLevels,
};

function createCdsHeadless(
  dependencies: CdsHeadlessDependencies = defaultDependencies,
): HeadlessPaneDefinition<"bundle"> {
  const loadHistory = dependencies.loadHistory ?? defaultDependencies.loadHistory!;
  const loadLevels = dependencies.loadLevels ?? defaultDependencies.loadLevels!;
  return {
    shape: "bundle",
    description: `Single-name CDS from DTCC public dissemination. With no argument: the issuers traded in the last ${CDS_TRADE_DAYS} days, most active first (or by --sort), with trade count, last trade, 5Y spread and its 1W and 1M moves through the roll, shown while the level is within 5 trading days of the tape. Past 2,000bp a name is quoted in points upfront (58.2 pts), moves too, and ranks after the bp names. With a ticker or issuer: its 5Y spread (level, date, 1W and 1M change, range), its trades and its daily 5Y levels; --csv --section daily exports those levels.`,
    freshness: cdsFreshness(null),
    argument: {
      kind: "free-text",
      placeholder: "ticker or issuer",
      description: "Optional ticker or issuer. Omit to list the most-active issuers with their 5Y spread and moves.",
      optional: true,
    },
    options: [
      enumOption("sort", ISSUER_LIST_SORTS, {
        settingKey: "sort", defaultValue: "trades", example: "--sort 1m", exampleWithoutArgument: true,
        description: "Issuer list order, largest first: trades, 5Y spread, or its 1W or 1M move. Names quoted in points rank after the bp names, names without one last.",
      }),
      intOption("days", {
        ...DAILY_DAYS, shot: { reportOnly: "sets how many days of an issuer's daily 5Y levels the report lists" },
        description: "Days of a named issuer's daily 5Y levels, the report's Daily section (fn CDS F --csv --section daily).",
      }),
    ],
    discovery: { aliases: ["CDS", "CDSW"] },
    describe: (args) => typeof args.argument === "string" ? `CDS | ${args.argument}` : "Single-Name CDS",
    async load(args, ctx) {
      const issuer = typeof args.argument === "string" ? args.argument : null;
      const fetchHistory: CdsHistoryFetch = (params) => ctx.apiClient.getCloudCdsHistory(params);
      const fetchLevels: CdsLevelsFetch = () => ctx.apiClient.getCloudCdsLevels();
      // The list's levels are one request for every issuer, read beside its trades.
      const levels = issuer?.trim() ? null : settled(loadLevels(fetchLevels));
      const activity = await dependencies.load(
        args,
        issuer,
        (params) => ctx.apiClient.getCloudCds(params),
        (query, limit) => ctx.apiClient.searchInstruments(query, limit),
        coveredIssuersFrom(fetchLevels),
      );
      if (activity.query) {
        // The line follows the name the tape was queried for, as the pane's does.
        const history = activity.issuer ? await settled(loadHistory(activity.issuer, fetchHistory)) : null;
        return projectCdsHeadless({ activity, history, days: Number(args.options.days ?? DAILY_DAYS.defaultValue) });
      }
      return projectCdsHeadless({ activity, levels: await levels, sort: args.options.sort });
    },
  };
}

export const cdsHeadless = createCdsHeadless();
