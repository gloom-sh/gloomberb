import { MISSING_VALUE } from "../../../../utils/format";
import type { DoeBoardPayload, DoeReport, DoeReportStatus, DoeSeriesRow, DoeTab, DoeUnit } from "../../../../api-client/doe";
import { spanAxisFormatter } from "../../../../components/chart-table/axis";
import type { ChartStripSpec } from "../../../../components/chart-table/header";
import { staticSeries } from "../../../../components/chart/static/series";
import { blendHex } from "../../../../theme/color-utils";
import type { ResolvedSeries } from "../../../../time-series/types";
import { FUTURES_SECTOR_LABELS, type FuturesSector } from "../../../../market-data/futures-board";
import { futuresSearchContracts } from "../futures/model";

export const DOE_TABS: ReadonlyArray<{ value: DoeTab; label: string }> = [
  { value: "crude", label: "Crude" },
  { value: "products", label: "Products" },
  { value: "gas", label: "Gas Storage" },
];

/**
 * The series Gloom Cloud serves, by the ids its board uses, so `DOE cushing`
 * or `NGS east` can open on one before the board has loaded.
 */
export const DOE_SERIES_OPTIONS: ReadonlyArray<{ value: string; label: string; tab: DoeTab }> = [
  { value: "crude-commercial", label: "Commercial crude", tab: "crude" },
  { value: "cushing", label: "Cushing", tab: "crude" },
  { value: "spr", label: "SPR", tab: "crude" },
  { value: "gasoline", label: "Gasoline", tab: "products" },
  { value: "distillate", label: "Distillates", tab: "products" },
  { value: "jet", label: "Jet fuel", tab: "products" },
  { value: "propane", label: "Propane/propylene", tab: "products" },
  { value: "refinery-utilization", label: "Refinery utilization", tab: "products" },
  { value: "crude-input", label: "Crude input", tab: "products" },
  { value: "crude-imports", label: "Crude imports", tab: "products" },
  { value: "crude-exports", label: "Crude exports", tab: "products" },
  { value: "product-supplied", label: "Product supplied", tab: "products" },
  { value: "gas-lower-48", label: "Lower 48", tab: "gas" },
  { value: "gas-east", label: "East", tab: "gas" },
  { value: "gas-midwest", label: "Midwest", tab: "gas" },
  { value: "gas-mountain", label: "Mountain", tab: "gas" },
  { value: "gas-pacific", label: "Pacific", tab: "gas" },
  { value: "gas-south-central", label: "South Central", tab: "gas" },
  { value: "gas-salt", label: "Salt", tab: "gas" },
  { value: "gas-nonsalt", label: "Nonsalt", tab: "gas" },
];

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

const DOE_SERIES_ALIASES: Readonly<Record<string, string>> = {
  crude: "crude-commercial",
  commercialcrude: "crude-commercial",
  distillates: "distillate",
  jetfuel: "jet",
  refinery: "refinery-utilization",
  utilization: "refinery-utilization",
};

/** A typed series: its id, its label, a shorthand alias ("crude"), or a gas region without the prefix ("east", "south central"). */
export function doeSeriesOption(input: string | undefined) {
  const typed = squash(input ?? "");
  if (!typed) return null;
  const aliased = DOE_SERIES_ALIASES[typed];
  if (aliased) return DOE_SERIES_OPTIONS.find((option) => option.value === aliased) ?? null;
  return DOE_SERIES_OPTIONS.find((option) => [option.value, option.label, option.value.replace(/^gas-/, "")]
    .some((name) => squash(name) === typed)) ?? null;
}

/** Futures on something that is held in stock: their inventories would be a board of their own. */
const PHYSICAL_SECTORS: ReadonlySet<FuturesSector> = new Set(["metals", "agriculture", "livestock"]);

/**
 * What the inventories board says when the futures search it opened from (`fn FUT HG --tab
 * inventories`) names no energy contract: what it covers, and that the contract's stocks are not on it (a financial future has none).
 */
export function doeCoverageNote(query: string | null | undefined): string | null {
  const typed = query?.trim();
  if (!typed) return null;
  const contracts = futuresSearchContracts(typed);
  if (!contracts.length || contracts.some((contract) => contract.sector === "energy")) return null;
  const covers = "Covers US oil and gas inventories only";
  const [only] = contracts;
  // A name a full-size contract and its micro share (copper: HG and MHG) names the one called that.
  const contract = contracts.length === 1 ? only : contracts.find((entry) => entry.name.toLowerCase() === typed.toLowerCase());
  const named = contract ? `${contract.name} (${contract.code})` : null;
  const physical = contracts.filter((contract) => PHYSICAL_SECTORS.has(contract.sector));
  if (physical.length === contracts.length) {
    const sectors = [...new Set(contracts.map((contract) => FUTURES_SECTOR_LABELS[contract.sector].toLowerCase()))];
    return `${covers}, not ${named ?? sectors.join(" or ")} stocks.`;
  }
  if (!physical.length) return `${covers}; ${named ? `${named} is a financial future` : "these are financial futures"} with none to report.`;
  return `${covers}, not the contracts searched for.`;
}

export function doeTab(value: unknown): DoeTab {
  return value === "products" || value === "gas" ? value : "crude";
}

const doeReportOf = (tab: DoeTab): DoeReport => tab === "gas" ? "gas" : "petroleum";

/** The unit a row reads in: stocks in millions of barrels, flows as published. */
export const DOE_UNIT_LABEL: Record<DoeUnit, string> = { kb: "M bbl", kbd: "kb/d", pct: "%", bcf: "Bcf" };

/** Thousand barrels read as millions; the other units as published. */
const doeDisplayValue = (unit: DoeUnit, value: number) => unit === "kb" ? value / 1_000 : value;

const DECIMALS: Record<DoeUnit, number> = { kb: 1, kbd: 0, pct: 1, bcf: 0 };

function grouped(value: number, decimals: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** A change that rounds to zero reads 0, never -0. */
function signed(value: number, decimals: number, suffix = ""): string {
  const text = grouped(Math.abs(value), decimals);
  const zero = Number(text.replace(/,/g, "")) === 0;
  return `${zero ? "" : value > 0 ? "+" : "-"}${text}${suffix}`;
}

export function formatDoeLevel(unit: DoeUnit, value: number | null): string {
  return value == null ? MISSING_VALUE : grouped(doeDisplayValue(unit, value), DECIMALS[unit]);
}

export function formatDoeChange(unit: DoeUnit, value: number | null): string {
  return value == null ? MISSING_VALUE : signed(doeDisplayValue(unit, value), DECIMALS[unit]);
}

/** Against a year ago: a percentage, or points for a rate already in percent. */
export function formatDoeVsYear(row: DoeSeriesRow): string {
  const ago = row.yearAgo;
  if (!ago) return MISSING_VALUE;
  if (row.unit === "pct") return signed(ago.change, 1, "pt");
  return ago.changePercent == null ? MISSING_VALUE : signed(ago.changePercent, 1, "%");
}

/** Against the five-year average for the week, the same way. */
export function formatDoeVsFive(row: DoeSeriesRow): string {
  const five = row.fiveYear;
  if (!five) return MISSING_VALUE;
  if (row.unit === "pct") return signed(five.vsAverage, 1, "pt");
  return five.vsAveragePercent == null ? MISSING_VALUE : signed(five.vsAveragePercent, 1, "%");
}

/** The figure a range bar stands for, for its export and its title. */
export function formatDoePosition(row: DoeSeriesRow): string {
  const position = row.fiveYear?.position;
  if (position == null) return MISSING_VALUE;
  if (position < 0) return "below range";
  if (position > 100) return "above range";
  return `${Math.round(position)}%`;
}

export function doeRows(payload: DoeBoardPayload, tab: DoeTab): DoeSeriesRow[] {
  return payload.series.filter((row) => row.tab === tab);
}

export function doeReport(payload: DoeBoardPayload, tab: DoeTab): DoeReportStatus | null {
  return payload.reports.find((report) => report.id === doeReportOf(tab)) ?? null;
}

/** The service's notes on what is missing, without a late report's that the open tab does not read from. */
export function doeTabGaps(payload: DoeBoardPayload, tab: DoeTab): string[] {
  const other = doeReportOf(tab) === "gas" ? /^The petroleum report\b/i : /^The (?:natural )?gas (?:storage )?report\b/i;
  return payload.gaps.filter((gap) => !other.test(gap));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "25 Sep" from a calendar date. */
function doeDay(date: string): string {
  const [, month, day] = date.split("-").map(Number) as [number, number, number];
  return `${day} ${MONTHS[month - 1]}`;
}

const EIA_RELEASE_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** A release instant on the EIA's own clock: "Wed 30 Sep 10:30 ET". */
function doeReleaseTime(iso: string): string {
  const parts = Object.fromEntries(EIA_RELEASE_CLOCK.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.hour}:${parts.minute} ET`;
}

/** The calendar's expectation for the next gas release, as the 1W change column reads it: "consensus +80 Bcf, prior +77 Bcf". */
function doeExpected(report: DoeReportStatus): string | null {
  if (report.id !== "gas") return null;
  const parts = [
    report.nextConsensus != null ? `consensus ${formatDoeChange("bcf", report.nextConsensus)} Bcf` : null,
    report.nextPrior != null ? `prior ${formatDoeChange("bcf", report.nextPrior)} Bcf` : null,
  ].filter((part): part is string => !!part);
  return parts.length ? parts.join(", ") : null;
}

/**
 * The tab's report on one line: the data week, when it came out and when the
 * next one is due, with the holiday that moved it and, for gas storage, the
 * calendar's consensus and prior for it. Where the line runs longer than
 * `width`, when the week came out gives way first, so the next release and
 * what it is expected to show stay whole.
 */
export function doeHeaderLine(report: DoeReportStatus | null, now = Date.now(), width = Number.POSITIVE_INFINITY): string | undefined {
  if (!report?.weekEnding) return undefined;
  const week = `Week ending ${doeDay(report.weekEnding)}`;
  const released = report.releasedAt ? `released ${doeReleaseTime(report.releasedAt)}` : null;
  let next: string | null = null;
  if (report.nextReleaseAt) {
    const due = Date.parse(report.nextReleaseAt) <= now ? "due" : "next";
    const expected = doeExpected(report);
    next = `${due} ${doeReleaseTime(report.nextReleaseAt)}${report.nextReleaseHoliday ? ` (${report.nextReleaseHoliday})` : ""}`
      + (expected ? `, ${expected}` : "");
  }
  const line = [week, released, next].filter((part): part is string => !!part).join(" · ");
  return line.length <= width || !released || !next ? line : [week, next].join(" · ");
}

const PUBLISHED_BASIS = "year-ago and 5-year average as EIA published";
const COMPUTED_BASIS = "year-ago and 5-year average from EIA weekly history";

/**
 * What the year-ago and five-year columns are measured against, for the
 * footer: the EIA's own published figures (gas storage) or the stored weekly
 * history, and both where the rows mix them. Null from an older server,
 * which does not say.
 */
export function doeComparisonBasis(rows: readonly DoeSeriesRow[]): string | null {
  const shown = rows.filter((row) => row.yearAgo || row.fiveYear);
  if (!shown.length || shown.some((row) => row.basis === undefined)) return null;
  const published = shown.filter((row) => row.basis === "published");
  if (published.length === shown.length) return PUBLISHED_BASIS;
  if (!published.length) return COMPUTED_BASIS;
  const tabs = (basis: string) => [...new Set(shown.filter((row) => row.basis === basis).map((row) => row.tab))]
    .map((tab) => DOE_TABS.find((entry) => entry.value === tab)!.label.toLowerCase()).join(" and ");
  return `${tabs("published")} ${PUBLISHED_BASIS}, ${tabs("computed")} from EIA weekly history`;
}

const DAY_MS = 86_400_000;
/** The chart's x axis is the week of the year, placed on a fixed calendar so every year overlays. */
const WEEK_ONE = Date.UTC(2001, 0, 5);
export const doeWeekDate = (week: number) => new Date(WEEK_ONE + (week - 1) * 7 * DAY_MS);

export interface DoeChartColors {
  bg: string;
  positive: string;
  borderFocused: string;
  textDim: string;
}

/**
 * This year's line, last year's, and the five-year average inside the shaded
 * five-year range, every point on its week of the year.
 */
export function doeSeasonalSeries(row: DoeSeriesRow, colors: DoeChartColors): ResolvedSeries[] {
  const seasonal = row.seasonal;
  if (!seasonal) return [];
  const value = (raw: number) => doeDisplayValue(row.unit, raw);
  const unitGroup = `doe-${row.unit}`;
  const line = (id: string, label: string, color: string, points: Array<[number, number]>): ResolvedSeries => ({
    ...staticSeries(points.map(([week, raw]) => {
      const date = doeWeekDate(week);
      return { date, observedAt: date, value: value(raw) };
    }), { id, label, color, calendarSpaced: true }),
    unit: DOE_UNIT_LABEL[row.unit], unitGroup,
  });
  const years = row.fiveYear?.years ?? [];
  const bandLabel = years.length && years.length < 5 ? `${years.length}Y avg` : "5Y avg";
  const band: ResolvedSeries = {
    ...staticSeries(seasonal.band.flatMap(([week, min, average, max]) => {
      if (min == null || average == null || max == null) return [];
      const date = doeWeekDate(week);
      return [{ date, observedAt: date, value: value(average), low: value(min), high: value(max) }];
    }), { id: "five-year", label: bandLabel, color: colors.borderFocused, style: "band", calendarSpaced: true }),
    unit: DOE_UNIT_LABEL[row.unit], unitGroup,
  };
  // The selected row's year leads, so the legend names the row and the cursor reads its level.
  return [
    line("current", `${row.label} ${seasonal.year}`, colors.positive, seasonal.current),
    line("previous", String(seasonal.year - 1), blendHex(colors.bg, colors.textDim, 0.8), seasonal.previous),
    band,
  ].filter((series) => series.points.length > 0);
}

/** One row for a short pane: this year's line and its latest level. */
export function doeSeasonalStrip(row: DoeSeriesRow, color: string): ChartStripSpec | null {
  const points = row.seasonal?.current ?? [];
  if (points.length < 2 || row.value == null) return null;
  return {
    label: `${row.label} ${row.seasonal!.year}`,
    values: points.map(([, raw]) => doeDisplayValue(row.unit, raw)),
    value: `${formatDoeLevel(row.unit, row.value)} ${DOE_UNIT_LABEL[row.unit]}`,
    color,
  };
}

export const doeAxisFormatter = (unit: DoeUnit) => spanAxisFormatter((value, digits) =>
  `${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}${unit === "pct" ? "%" : ""}`, DECIMALS[unit]);

/** Week ticks a quarter apart, so the axis reads the season. */
export function doeWeekTicks(weeks: number): Array<{ label: string; ratio: number }> {
  return [1, 13, 26, 39, 52].filter((week) => week <= weeks)
    .map((week) => ({ label: `W${week}`, ratio: (week - 1) / Math.max(1, weeks - 1) }));
}

