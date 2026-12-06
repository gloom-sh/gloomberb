import type { DoeSeriesRow, DoeTab } from "../../../../api-client/doe";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { textCell } from "../../shared/headless-columns";
import { argumentText, enumOption } from "../../shared/headless-options";
import { loadDoeBoard } from "./client";
import {
  DOE_SERIES_OPTIONS,
  DOE_TABS,
  DOE_UNIT_LABEL,
  doeComparisonBasis,
  doeHeaderLine,
  doeReport,
  doeRows,
  doeSeriesOption,
  doeTab,
  formatDoeChange,
  formatDoeLevel,
  formatDoePosition,
  formatDoeVsFive,
  formatDoeVsYear,
} from "./model";
import { newestReportTime, oldestReportTime } from "../../../../utils/utc-time";

const text = textCell();

/** One row per series, in the pane's words and units; numbers keep their published precision. */
function reportRow(row: DoeSeriesRow) {
  return {
    id: row.id, series: row.label, unit: DOE_UNIT_LABEL[row.unit], weekEnding: row.weekEnding,
    level: formatDoeLevel(row.unit, row.value), weekChange: formatDoeChange(row.unit, row.weekChange),
    vsYearAgo: formatDoeVsYear(row), vsFiveYear: formatDoeVsFive(row),
    fiveYearLow: formatDoeLevel(row.unit, row.fiveYear?.min ?? null), fiveYearHigh: formatDoeLevel(row.unit, row.fiveYear?.max ?? null),
    position: formatDoePosition(row), read: row.read,
  };
}

const SUMMARY_COLUMNS = [
  { key: "series", header: "Series" }, { key: "unit", header: "Unit" },
  { key: "level", header: "Level", align: "right" as const }, { key: "weekChange", header: "1W change", align: "right" as const },
  { key: "vsYearAgo", header: "Vs 1Y", align: "right" as const }, { key: "vsFiveYear", header: "Vs 5Y avg", align: "right" as const },
  { key: "fiveYearLow", header: "5Y low", align: "right" as const }, { key: "fiveYearHigh", header: "5Y high", align: "right" as const },
  { key: "position", header: "In 5Y range", align: "right" as const }, { key: "read", header: "Read", format: text },
];

/** The selected series' year, week by week, against last year and the five-year band: the chart as a table. */
function seasonalRows(row: DoeSeriesRow) {
  const seasonal = row.seasonal;
  if (!seasonal) return [];
  const current = new Map(seasonal.current), previous = new Map(seasonal.previous);
  const level = (value: number | null | undefined) => formatDoeLevel(row.unit, value ?? null);
  return seasonal.band.map(([week, min, average, max]) => ({ week, thisYear: level(current.get(week)), lastYear: level(previous.get(week)),
    fiveYearLow: level(min), fiveYearAverage: level(average), fiveYearHigh: level(max) }));
}

/** Words for natural gas storage, which `NGS` reads, rather than a series of the petroleum tables. */
const GAS_WORDS = new Set(["ngs", "ng", "gas", "natgas", "naturalgas", "natgasstorage", "naturalgasstorage", "gasstorage", "storage", "workinggas"]);

/** Whether `DOE` was given a word for gas storage (`NGS`, `natural gas`) rather than a series. */
export function doeGasWord(argument: string): boolean {
  return GAS_WORDS.has(argument.toLowerCase().replace(/[^a-z]/g, ""));
}

/** Series tokens accepted as the optional positional argument, matching the tab scope. */
function doeSeriesTokens(defaultTab: DoeTab | "all"): string[] {
  return defaultTab === "gas"
    ? DOE_SERIES_OPTIONS.filter((option) => option.tab === "gas").map((option) => option.value.replace(/^gas-/, ""))
    : ["crude", ...DOE_SERIES_OPTIONS.map((option) => option.value.replace(/^gas-/, ""))];
}

function doeSeriesListText(defaultTab: DoeTab | "all"): string {
  return `Optional series (${doeSeriesTokens(defaultTab).join(", ")}); omit for the tables.`;
}

/** `DOE` reads every tab unless one is named; `NGS` starts on gas storage; a series argument adds its year. */
export function doeHeadless(defaultTab: DoeTab | "all"): HeadlessPaneDefinition<"bundle"> {
  return {
    shape: "bundle",
    argument: { kind: "free-text", optional: true, placeholder: "series", description: doeSeriesListText(defaultTab) },
    options: [enumOption("tab", ["all", ...DOE_TABS], { defaultValue: defaultTab, description: "Crude, products, gas storage, or all three." })],
    discovery: { aliases: ["DOE", "NGS"], dataRequirements: ["Gloom Cloud EIA weekly history"],
      reference: [{ title: "Series", items: doeSeriesTokens(defaultTab) }],
      limitations: ["Weekly data, published Wednesday (petroleum) and Thursday (gas) at 10:30 ET, moved by holidays.",
        "Five-year ranges read earlier years on the same calendar day.", "A range holds fewer than five years where a series is younger."] },
    describe: "EIA weekly petroleum and natural gas storage",
    async load(args) {
      // Read afresh; a failed read answers from the board an earlier one saved, which the report says it is.
      const data = (await loadDoeBoard(true)).payload;
      // Each tab is dated by its own EIA report (petroleum Wednesday, gas Thursday).
      const freshness = (tabs: readonly DoeTab[], rows: readonly DoeSeriesRow[]) => {
        const reports = [...new Set(tabs.flatMap((tab) => doeReport(data, tab) ?? []))];
        const comparison = doeComparisonBasis(rows);
        // The newest report's week and when EIA released it: `Fri 16 Oct 2026, released Thu 22 Oct 14:30 UTC`.
        const releasedAt = newestReportTime(reports.map((report) => report.releasedAt));
        const week = reports.find((report) => report.releasedAt === releasedAt)?.weekEnding;
        return { source: "EIA", status: "not-a-feed" as const, basis: comparison ? `weekly release; ${comparison}` : "weekly release",
          ...(week && releasedAt ? { asOf: week, releasedOn: releasedAt } : { asOf: releasedAt }),
          nextExpectedAt: oldestReportTime(reports.map((report) => report.nextReleaseAt)) };
      };
      const argument = argumentText(args.argument);
      // `DOE NGS` or `DOE natural gas` is the gas storage tables `NGS` opens on, and says so; `NGS gas` is them already.
      const gasWord = argument ? doeGasWord(argument) : false;
      const ngs = defaultTab === "gas";
      if (argument && !gasWord) {
        const option = doeSeriesOption(argument);
        const row = option ? data.series.find((entry) => entry.id === option.value) : null;
        if (!row) throw new Error(`Use a series such as crude, cushing, gasoline, distillate or east${ngs ? "" : "; for gas storage, gloom fn NGS"}`);
        return {
          sections: [
            { title: doeHeaderLine(doeReport(data, row.tab)) ?? row.label, columns: SUMMARY_COLUMNS, rows: [reportRow(row)] },
            { title: `${row.label} ${row.seasonal?.year ?? ""} by week, ${DOE_UNIT_LABEL[row.unit]}`.trim(),
              columns: [{ key: "week", header: "Week", align: "right" as const }, { key: "thisYear", header: "This year", align: "right" as const },
                { key: "lastYear", header: "Last year", align: "right" as const }, { key: "fiveYearLow", header: "5Y low", align: "right" as const },
                { key: "fiveYearAverage", header: "5Y avg", align: "right" as const }, { key: "fiveYearHigh", header: "5Y high", align: "right" as const }],
              rows: seasonalRows(row) },
          ],
          errors: data.gaps,
          freshness: freshness([row.tab], [row]),
          metadata: { ...data, series: [row], complete: data.status === "available" },
        };
      }
      const tabs = gasWord ? ["gas" as const]
        : args.options.tab === "all" || args.options.tab == null ? DOE_TABS.map(({ value }) => value) : [doeTab(args.options.tab)];
      return {
        ...(gasWord && !ngs ? { warnings: [`Gas storage is its own function: gloom fn NGS (one region: gloom fn NGS east)`] } : {}),
        sections: tabs.map((tab) => ({
          title: `${DOE_TABS.find((entry) => entry.value === tab)!.label}${doeHeaderLine(doeReport(data, tab)) ? `: ${doeHeaderLine(doeReport(data, tab))}` : ""}`,
          columns: SUMMARY_COLUMNS,
          rows: doeRows(data, tab).map(reportRow),
        })),
        errors: data.gaps,
        freshness: freshness(tabs, tabs.flatMap((tab) => doeRows(data, tab))),
        metadata: { ...data, complete: data.status === "available" },
      };
    },
  };
}
