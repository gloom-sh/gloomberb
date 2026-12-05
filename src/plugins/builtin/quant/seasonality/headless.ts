import { formatLevelPercentTo, formatPercentTo, MISSING_VALUE } from "../../../../utils/format";
import type { HeadlessPaneColumn, HeadlessPaneDefinition, HeadlessPaneRow } from "../../../../types/plugin";
import { resolveHeadlessInstrument } from "../../shared/headless-market-data";
import { loadSeasonalityHistory } from "./client";
import { closedHistoryBarDay, formingHistoryBar } from "../../equities/ticker-detail/data-panes/history-bars";
import { averagePathLabel, MONTH_LABELS, projectSeasonality, projectWeekdays, type SeasonalityModel, TURN_OF_MONTH_LABELS } from "./model";
import { logFailure } from "../../../../utils/log-failure";
import type { DataProvider } from "../../../../types/data-provider";
import { formatWeekdayDay } from "../../../../utils/datetime-format";

/** A return: signed, and one that rounds to zero reads 0.0%, never -0.0%. */
const percent = (digits: number) => (value: unknown) => typeof value === "number" ? formatPercentTo(value, digits) : MISSING_VALUE;
/** A share of years or sessions. */
const share = (value: unknown) => typeof value === "number" ? formatLevelPercentTo(value, 1) : MISSING_VALUE;
const statColumns = (digits: number, countHeader: string): HeadlessPaneColumn[] => [{ key: "mean", header: "Avg", format: percent(digits) },
  { key: "median", header: "Median", format: percent(digits) }, { key: "hitRate", header: "Up", format: share }, { key: "count", header: countHeader }];
/** The default lookback, which a Weekdays report does not warn about. */
const DEFAULT_LOOKBACK_YEARS = 10;
const METHODOLOGY = "docs/research-data.md#seasonality";

/** A month running to a named session close is that month to date, through it; a month that has ended is dated by it. */
function closeDayFreshness(closeDay: string, monthRunning: boolean) {
  return monthRunning ? { periodToDate: { period: "month" as const, through: closeDay } } : { asOf: closeDay };
}

/**
 * Without daily closes to name the session, the newest monthly bar dated by its
 * venue's calendar: how far the month has run, or its last session once it has
 * ended. Monthly bars are dated by their month's first day, which is no close
 * while the month runs. Null when there is no bar.
 */
async function monthlyBarFreshness(asOf: Date | null, instrument: { symbol: string; exchange?: string }, marketData: { getQuote: DataProvider["getQuote"] }) {
  const bar = asOf?.toISOString().slice(0, 10);
  if (!bar) return null;
  // The venue whose sessions say whether the month still runs: the key's, or for a bare symbol its quote's.
  const quote = !instrument.exchange ? await marketData.getQuote(instrument.symbol, "").catch(logFailure("seasonality.headless", "Load seasonality quote failed", null)) : null;
  const venue = instrument.exchange || quote?.listingExchangeName || quote?.exchangeName || undefined;
  const forming = formingHistoryBar("1mo", bar, venue, Date.now());
  const closed = forming ? null : closedHistoryBarDay("1mo", bar, venue, Date.now());
  return forming ? { periodToDate: forming } : closed ? { asOf: closed } : null;
}

/** A year still running, and its month still running, are marked `*` in text: they are to date, not finished. */
const markedYear = (value: unknown, row: HeadlessPaneRow) => `${String(value ?? MISSING_VALUE)}${row.partial === true ? "*" : ""}`;

function monthColumns(runningMonth: number | null): HeadlessPaneColumn[] {
  return MONTH_LABELS.map((label, month) => ({ key: `m${month}`, header: label, format: percent(1),
    textFormat: (value: unknown, row: HeadlessPaneRow) => `${percent(1)(value)}${row.partial === true && month === runningMonth && typeof value === "number" ? "*" : ""}` }));
}

/** What `*` marks: the year to date and the month to date, through the close they run to, which By month leaves out. */
function partialNote(model: SeasonalityModel): string | null {
  const current = model.years[0];
  if (!current?.partial) return null;
  const month = model.runningMonth == null ? null : MONTH_LABELS[model.runningMonth];
  const through = model.closeDay ? `, through the ${formatWeekdayDay(model.closeDay, { timeZone: "UTC", year: true })} close` : "";
  return month
    ? `* ${current.year} is year to date and ${month} ${current.year} month to date${through}; By month leaves the running month out.`
    : `* ${current.year} is year to date${through}.`;
}

/** Each path's return since the prior year-end at its month-ends, the running month at its latest close. */
function pathCells(points: readonly { date: Date; value: number }[]): Record<string, number> {
  // The first point is the year's start, at 0.
  return Object.fromEntries(points.slice(1).map((point) => [`m${point.date.getUTCMonth()}`, point.value]));
}

export const seasonalityHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "ticker", description: "Ticker" },
  // Dated by the session close the running month runs to (`month to date, through Fri 20 Nov 2026`), or the last month's close.
  freshness: { status: "not-a-feed", basis: "monthly closes", maxAgeMinutes: 45 * 24 * 60 },
  describe: (args) => `SEAS ${args.symbols[0] ?? ""}`,
  discovery: { screenshotReadiness: "live-dom", limitations: ["Local-price closes; dividends and FX are excluded.",
    "Weekdays reads daily closes, which are served for the last five years only."] },
  options: [
    { key: "tab", type: "enum", values: [{ value: "returns" }, { value: "overlay" }, { value: "weekdays" }], defaultValue: "returns",
      description: "Initial view", pluginState: { pluginId: "ticker-research", key: "activeTabId" } },
    { key: "lookbackYears", type: "integer", minimum: 1, maximum: 30, defaultValue: DEFAULT_LOOKBACK_YEARS,
      description: "Calendar years, the current one included, for Returns and Overlay; Weekdays covers every daily close served" },
  ],
  async load(args, ctx) {
    const instrument = await resolveHeadlessInstrument(ctx, args.symbols[0]!);
    const tab = args.options.tab === "weekdays" ? "weekdays" : args.options.tab === "overlay" ? "overlay" : "returns";
    const lookbackYears = Number(args.options.lookbackYears) || DEFAULT_LOOKBACK_YEARS;
    const history = await loadSeasonalityHistory({ instrument, cadence: tab === "weekdays" ? "daily" : "monthly", signal: ctx.signal }, ctx.marketData);
    ctx.signal.throwIfAborted();
    const errors = history.error ? [history.error] : [];
    const rollNotes = history.rollNote ? [history.rollNote] : [];
    if (tab === "weekdays") {
      const model = projectWeekdays(history.history, { symbol: instrument.symbol, exchange: instrument.exchange, fetchedAt: history.fetchedAt });
      const metadata = { unit: "decimal return, local-price session close to close", start: model.start, asOf: model.asOf, stale: history.stale,
        fetchedAt: history.fetchedAt, methodology: METHODOLOGY };
      if (model.start == null) {
        return { sections: [], complete: false, unavailableSymbols: [instrument.symbol], metadata,
          errors: errors.length ? errors : [`${instrument.symbol} has too few daily closes on record for a session's return`] };
      }
      // The sessions the figures count, always: Weekdays has no lookback of its own.
      const span = `Daily closes ${model.start} to ${model.asOf}, every session served.`;
      const ignored = lookbackYears !== DEFAULT_LOOKBACK_YEARS
        ? [`--lookback-years applies to Returns and Overlay; Weekdays counts every daily close served, from ${model.start}.`] : [];
      return {
        sections: [
          { title: "By weekday", columns: [{ key: "day", header: "Day" }, ...statColumns(3, "Sessions")],
            rows: model.weekdays },
          { title: "Turn of month", columns: [{ key: "day", header: "Session" }, ...statColumns(3, "Sessions")],
            rows: [...model.turnOfMonth.map((stat, index) => ({ day: TURN_OF_MONTH_LABELS[index], ...stat })),
              { day: "Turn of month", ...model.turnWindow }, { day: "Other days", ...model.otherDays }] },
        ],
        complete: !history.stale && !history.error,
        unavailableSymbols: [],
        errors,
        notes: [...rollNotes, span],
        ...(ignored.length ? { warnings: ignored } : {}),
        // Dated by its last session's close.
        freshness: { basis: "daily closes", maxAgeMinutes: 14 * 24 * 60 },
        metadata,
      };
    }
    const model = projectSeasonality(history.history, { symbol: instrument.symbol, lookbackYears, lastClose: history.lastClose });
    const metadata = { unit: "decimal return, local-price close to close", asOf: model.closeDay ?? model.asOf?.toISOString() ?? null, stale: history.stale,
      // The session the newest month runs to, not the first day its monthly bar is dated by.
      fetchedAt: history.fetchedAt, runningMonth: model.runningMonth == null ? null : MONTH_LABELS[model.runningMonth],
      averagePath: model.averagePath, averageYears: model.averageYears, methodology: METHODOLOGY };
    // No month with a close before it: every cell would be a dash, which is no report.
    if (!model.years.some((year) => year.months.some((value) => value != null))) {
      const closes = history.history.length;
      return { sections: [], complete: false, unavailableSymbols: [instrument.symbol], metadata,
        errors: errors.length ? errors : [`${instrument.symbol} has ${closes} monthly close${closes === 1 ? "" : "s"} on record, too few for a month's return`] };
    }
    // A lookback past the first month on record says where the years it covers start.
    const coverage = model.historyStart
      ? `History starts ${model.historyStart}, so the ${lookbackYears}-year lookback covers ${model.years.length} calendar year${model.years.length === 1 ? "" : "s"}.` : null;
    const freshness = model.closeDay ? closeDayFreshness(model.closeDay, model.runningMonth != null) : await monthlyBarFreshness(model.asOf, instrument, ctx.marketData);
    const partial = partialNote(model);
    const months = monthColumns(model.runningMonth);
    const label = { key: "year", header: "Year", textFormat: markedYear };
    const sections = tab === "overlay"
      ? [{ title: "Return since the prior year-end, at each month-end", columns: [{ ...label, key: "series", header: "Series" }, ...months],
        rows: [
          ...model.averagePath.length ? [{ series: averagePathLabel(model), ...pathCells(model.averagePath) }] : [],
          ...model.paths.map((path) => ({ series: path.year, partial: model.years.find((year) => year.year === path.year)?.partial === true, ...pathCells(path.points) })),
        ] }]
      : [
        { title: "By month", columns: [{ key: "month", header: "Month" }, ...statColumns(1, "Years")],
          rows: model.months.map((stat) => ({ ...stat, month: MONTH_LABELS[stat.month] })) },
        { title: "Monthly returns", columns: [label, ...months, { key: "total", header: "Year %", format: percent(1), textFormat: (value: unknown, row: HeadlessPaneRow) => `${percent(1)(value)}${row.partial === true && typeof value === "number" ? "*" : ""}` }],
          rows: model.years.map((year) => ({ year: year.year, partial: year.partial, total: year.total,
            ...Object.fromEntries(year.months.map((value, month) => [`m${month}`, value])) })) },
      ];
    return {
      sections,
      complete: !history.stale && !history.error,
      unavailableSymbols: [],
      errors,
      notes: [...rollNotes, ...coverage ? [coverage] : [], ...partial ? [partial] : []],
      ...(freshness ? { freshness } : {}),
      metadata,
    };
  },
};
