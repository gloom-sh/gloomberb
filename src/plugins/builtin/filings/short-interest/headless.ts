import { jpxReport, jpxSymbol } from "./jpx";
import { balanceListing, balanceReport, readExchangeBalances } from "./exchange-balances";
import { sfcSymbol, sfcReport } from "./sfc";
import type {
  HeadlessPaneColumn,
  HeadlessPaneContext,
  HeadlessPaneDefinition,
  HeadlessPaneLoadArgs,
} from "../../../../types/plugin";
import { DATE_OPTION_EXAMPLES } from "../../../../utils/calendar-date";
import { MISSING_VALUE, formatCompact } from "../../../../utils/format";
import type { ShortInterestResult } from "./client";
import { buildRows } from "./model";
import { shortInterestReportWindow } from "./report-window";
import { shortInterestFreshness, shortInterestPublished } from "./schedule";
import type { ShortInterestRecord } from "./types";
import { loadShortInterestWithFloat } from "./watch-client";
import { dateOption, enumOption, intOption, limitOption, REPORT_ROWS, REPORT_SORT } from "../../shared/headless-options";
import { compactCell, numberCell, numCol } from "../../shared/headless-columns";

const SHORT_INTEREST_COLUMNS: HeadlessPaneColumn[] = [
  { key: "settlementDate", header: "Date" },
  // When FINRA published the settlement: what a trader could see that day.
  { key: "publishedDate", header: "Published" },
  numCol("sharesShort", "Shares Short", (value) => formatCompact(Number(value))),
  numCol("daysToCover", "Days to cover", numberCell(2)),
  numCol("averageDailyVolume", "Avg Daily Vol", compactCell()),
  numCol("shortPercentFloat", "% Float", numberCell(2, { suffix: "%" })),
  // The day of the share count the float is held within.
  numCol("floatAsOf", "Float As Of"),
];

interface ShortInterestHeadlessDependencies {
  loadRecords(
    symbol: string,
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
  ): Promise<ShortInterestRecord[] | ShortInterestResult>;
}

const defaultDependencies: ShortInterestHeadlessDependencies = {
  loadRecords: (symbol, args, ctx) => loadShortInterestWithFloat(symbol, {
    marketData: ctx.marketData,
    client: ctx.apiClient,
    pointInTime: typeof args.options.asOf === "string" && args.options.asOf !== "",
  }),
};

export function createShortInterestHeadless(
  dependencies: ShortInterestHeadlessDependencies = defaultDependencies,
): HeadlessPaneDefinition<"rows"> {
  return {
    shape: "rows",
    // Settled twice a month and published about a week later; a month without one has missed it.
    freshness: { source: "FINRA", status: "not-a-feed", basis: "twice-monthly settlement", observedKey: "settlementDate", oldest: null, maxAgeMinutes: 30 * 24 * 60 },
    argument: {
      kind: "ticker",
      placeholder: "ticker",
      description: "Equity ticker for the US, mainland China, Hong Kong, Japan, Korea or Taiwan.",
    },
    discovery: {
      limitations: [
        "Borrow fee, utilization and locate availability are not available: FINRA short interest counts shares short, not what they cost to borrow.",
        "Percent of float is each settlement's shares short over the float of its day: the 10-K or 10-Q share count known when FINRA published it, at the part of today's count that floats; the latest is over the current float. A settlement no count was known for stays blank.",
      ],
    },
    additionalListingVenues: ["HKEX", "JPX", "TWSE", "TPEX", "SSE", "SZSE", "KRX", "KOSDAQ"],
    usListingsOnly: "FINRA short interest",
    // FINRA's settlements count OTC securities' shares short too: 0700.HK is offered TCEHY.
    usListingsOtc: true,
    options: [
      enumOption("order", ["newest", "oldest", "original"], { shot: REPORT_SORT, description: "Settlement date or original source order.", defaultValue: "newest" }),
      dateOption("asOf", { flagName: "as-of", description: `Only FINRA settlements published or exchange reports observed by this date, as ${DATE_OPTION_EXAMPLES}.` }),
      limitOption({ aliases: ["count", "rows"], description: "Maximum rows in display order (default 24).", maximum: 100 }),
      intOption("tail", { description: "Newest eligible rows, displayed in the requested order.", minimum: 1, shot: REPORT_ROWS }),
    ],
    columns: SHORT_INTEREST_COLUMNS,
    describe: (args) => `Short Interest | ${args.symbols[0]}`,
    async load(args, ctx) {
      const symbol = args.symbols[0]!;
      const balances = balanceListing(symbol);
      const cutoff = typeof args.options.asOf === "string" ? args.options.asOf : undefined;
      const jp = jpxSymbol(symbol);
      if (jp) return jpxReport(await ctx.apiClient.getJpxShortPositions(jp, cutoff), args, cutoff);
      if (balances) return balanceReport(await readExchangeBalances(ctx.apiClient, balances.symbol, balances.exchange, cutoff), args, cutoff);
      const hk = sfcSymbol(symbol);
      if (hk) {
        return sfcReport(await ctx.apiClient.getSfcShortPositions(hk, cutoff), args, cutoff);
      }
      const loaded = await dependencies.loadRecords(symbol, args, ctx);
      const { records, source, cloudSessionRequired } = Array.isArray(loaded)
        ? { records: loaded, source: undefined, cloudSessionRequired: false }
        : loaded;
      const latestSettlements = source === "gloom" && records.length > 0;
      const candidates = buildRows(records);
      const published = cutoff ? candidates.filter((row) => row.publishedDate !== MISSING_VALUE && row.publishedDate <= cutoff) : candidates;
      const selected = shortInterestReportWindow(published, args.options, (row) => row.settlementDate);
      const rows = selected.rows.map((row) => ({
          settlementDate: row.settlementDate,
          publishedDate: row.publishedDate === MISSING_VALUE ? null : row.publishedDate,
          sharesShort: row.record.sharesShort,
          daysToCover: row.record.shortRatio,
          averageDailyVolume: row.record.averageDailyVolume,
          shortPercentFloat: row.record.shortPercentFloat,
          floatAsOf: row.record.shortPercentFloat != null ? row.record.floatAsOf || null : null,
        }));
      const newestShown = rows.map((row) => row.settlementDate).sort().at(-1);
      const newestEligible = published.map((row) => row.settlementDate).sort().at(-1);
      const schedule = shortInterestFreshness(newestShown, newestShown === newestEligible);
      const freshness = {
        ...schedule,
        ...(schedule ? { schedule: `latest shown settlement ${schedule.schedule}` } : {}),
        ...(cutoff ? { maxAgeMinutes: Number.POSITIVE_INFINITY } : {}),
      };
      // A date before the history held: say where it starts rather than show nothing.
      const first = records.map((record) => record.settlementDate.toISOString().slice(0, 10)).sort()[0];
      const errors = [
        ...(cutoff && first && rows.length === 0
          ? [`No ${symbol} settlement in this history is known to have been published by ${cutoff}. The history starts ${first}; its publication date is ${shortInterestPublished(first) ?? "unknown"}.`]
          : []),
        ...(latestSettlements ? [cloudSessionRequired
          ? "Full history needs a Gloom Cloud sign-in; showing the latest two settlements."
          : "Full history unavailable; showing the latest two settlements."] : []),
      ];
      return {
        rows,
        rowAsOfKey: "settlementDate",
        ...(schedule && rows.length > 1 ? { rowNote: () => "Report publication time and schedule describe the newest settlement shown." } : {}),
        ...(selected.notes ? { notes: selected.notes } : {}),
        freshness,
        ...(latestSettlements ? { complete: false } : {}),
        ...(errors.length ? { errors } : {}),
        metadata: { symbol, order: args.options.order, ...(cutoff ? { asOf: cutoff } : {}), ...(source ? { source } : {}) },
      };
    },
  };
}

export const shortInterestHeadless = createShortInterestHeadless();
