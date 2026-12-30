import { formatMarketPrice, formatMarketPriceWithCurrency, getCurrencySymbol, stablePriceFractionDigits, type MarketFormatOptions } from "../../../market-data/market/format";
import { INDEX_POINTS_UNIT } from "../../../market-data/market/index-level";
import type { ResolvedSeries, TimeSeriesPoint } from "../../../time-series/types";
import type { CandleCountdown, CompositeAxisDomain, CompositePanelScene } from "./types";
import { utcDay as utcDate } from "../../../utils/day-format";
import { getLanguage } from "../../../i18n";
import {
  compactUnits,
  displayWidth,
  formatCompact,
  formatCompactInUnit,
  formatNumber,
  formatPercentRaw,
  formatSignificant,
  type CompactUnit,
} from "../../../utils/format";
import { timeZoneLabel, zonedWallClockMs } from "../../../utils/zoned-date-time";
import { formatReaderTime } from "../../../utils/utc-time";

/** Keep the same number of digits all the way to the last second. */
export function formatCandleCountdown({ start, closesAt, pause }: CandleCountdown, now: number): string {
  if (now < start || now >= closesAt || (pause && now >= pause.start && now < pause.end)) return "";
  const seconds = Math.ceil((closesAt - now) / 1000);
  const minutes = Math.floor(seconds / 60);
  const parts = closesAt - start > 3_600_000
    ? [Math.floor(minutes / 60), minutes % 60, seconds % 60]
    : [minutes, seconds % 60];
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  CNY: "¥",
};

const CURRENCY_CODES = new Set(Intl.supportedValuesOf("currency"));

const HOUR_MS = 60 * 60 * 1_000;
const INTRADAY_SPAN_MAX_MS = 36 * HOUR_MS;

function englishCompactNumber(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000_000) return `${(value / 1_000_000_000_000).toFixed(absolute >= 10_000_000_000_000 ? 0 : 1)}T`;
  if (absolute >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(absolute >= 10_000_000_000 ? 0 : 1)}B`;
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(absolute >= 10_000_000 ? 0 : 1)}M`;
  if (absolute >= 1_000) return `${(value / 1_000).toFixed(absolute >= 10_000 ? 0 : 1)}K`;
  if (absolute >= 100) return value.toFixed(0);
  if (absolute >= 10) return value.toFixed(1);
  if (absolute >= 1) return value.toFixed(2);
  if (absolute === 0) return "0";
  return value.toPrecision(3);
}

/**
 * Locale-aware chart shorthand. Chinese uses the same 万/亿/万亿 units and
 * decimal HALF_UP rounding as the other compact figures; the existing English
 * path keeps its chart-specific scale and precision byte for byte.
 */
function compactNumber(value: number, locale: string | null | undefined = getLanguage()): string {
  const units = compactUnits(locale);
  if (units[0]?.suffix === "T" || Math.abs(value) < 1) return englishCompactNumber(value);
  return formatCompact(value, { fixedDecimals: false, locale });
}

export function unitCurrencyCode(unit: string): string | null {
  const currency = unit.trim().toUpperCase().split(/[\s/]/)[0] ?? "";
  return CURRENCY_CODES.has(currency) ? currency : null;
}

/**
 * The sign an axis label or a compact total leads with: $, €, HK$, A$. A
 * second scale beside a dollar one (3046:HKEX's beside ETH-USD's) then says
 * its currency on every label, not only on its price tag. A currency whose
 * sign is its code (CHF) has none, as "CHF12" would read as one word.
 */
function currencyPrefix(unit: string): string {
  const currency = unitCurrencyCode(unit);
  if (!currency) return "";
  const sign = CURRENCY_SYMBOLS[currency] ?? getCurrencySymbol(currency);
  return sign === currency ? "" : sign;
}

/** A price in full, as the crosshair tag and a live label read it: $343.46 in a currency, 7,805.45 in index points. */
function formatFullCurrencyValue(
  value: number,
  unit: string,
  assetCategory?: string,
  options: MarketFormatOptions = {},
): string | null {
  if (unit.trim() === INDEX_POINTS_UNIT) return formatMarketPrice(value, { ...options, assetCategory, priceBasis: "points" });
  if (unit.trim() === "32nds") return formatMarketPrice(value, { ...options, assetCategory, priceBasis: "thirty-seconds" });
  const currency = unitCurrencyCode(unit);
  return currency ? formatMarketPriceWithCurrency(value, currency, { ...options, assetCategory }) : null;
}

function pointPriceValue(point: TimeSeriesPoint | undefined): number | undefined {
  const value = point && Number.isFinite(point.value) ? point.value : point?.close;
  return typeof value === "number" && Number.isFinite(value) && value !== 0 ? value : undefined;
}

/**
 * The value a live price label takes its decimals from: the last completed
 * bar, which holds still while the live one moves and sits near today's price
 * even on a ten-year chart. Only market prices have one; fundamentals such as
 * EPS keep formatting each value on its own.
 */
export function seriesPriceReference(series: ResolvedSeries): number | undefined {
  if (series.observationKind !== "market" && series.dataShape !== "ohlcv" && series.priceAssetCategory === undefined) {
    return undefined;
  }
  for (let index = series.points.length - 2; index >= 0; index -= 1) {
    const value = pointPriceValue(series.points[index]);
    if (value !== undefined) return value;
  }
  return pointPriceValue(series.points.at(-1));
}

type ListingTickTable = ResolvedSeries["priceListingTickTable"];

/** A price label that moves with live data (the last price, the cursor, a
 * legend value) keeps one decimal count for its asset, read from a reference
 * price rather than the value itself: $150.10 does not become $150.1. A
 * listing that trades on a finer tick than its currency's keeps the tick's
 * decimals (HK$3.978 for an HKEX fund, not HK$3.98), as its quote does. */
function stablePriceOptions(
  unit: string,
  assetCategory: string | undefined,
  referencePrice: number | undefined,
  listingTickTable?: ListingTickTable,
): MarketFormatOptions {
  const tick = listingTickTable ? { listingTickTable } : {};
  if (referencePrice === undefined) return tick;
  return {
    ...tick,
    referencePrice,
    fixedFractionDigits: stablePriceFractionDigits({
      assetCategory,
      currency: unitCurrencyCode(unit) ?? undefined,
      referencePrice,
      sessionPrices: [referencePrice],
      ...tick,
    }),
  };
}

/** An axis can serve several price series. Keep the most precise value the
 * shared formatter produces, rather than inheriting the first asset's rounding. */
function formatAxisPriceValue(
  value: number,
  domain: CompositeAxisDomain,
  options: MarketFormatOptions | ((category: string | undefined) => MarketFormatOptions) = {},
): string {
  const categories = domain.priceAssetCategories?.length ? domain.priceAssetCategories : [undefined];
  return categories.reduce<string>((best, category) => {
    const categoryOptions = typeof options === "function" ? options(category) : options;
    const formatted = formatFullCurrencyValue(value, domain.unit, category, categoryOptions) ?? "";
    return formatted.length > best.length ? formatted : best;
  }, "");
}

const AXIS_TICK_COUNT = 3;
const DEFAULT_AXIS_MAX_TICKS = 5;
// How far a row-snapped label may sit from its value, as a share of the axis
// range: about half a row on a 12-row panel, near exact on a 3-row one.
const ROW_SNAP_TOLERANCE = 0.04;

function axisTickValue(domain: CompositeAxisDomain, ratio: number): number {
  return domain.scale === "log"
    ? Math.exp(Math.log(domain.max) + (Math.log(domain.min) - Math.log(domain.max)) * ratio)
    : domain.max + (domain.min - domain.max) * ratio;
}

/** How many labeled ticks a panel of this many rows can hold, two rows apart.
 * A short study panel gets fewer than the usual three rather than labels that
 * land on each other. */
export function compositeAxisMaxTicks(rows: number): number {
  return Math.max(2, Math.min(DEFAULT_AXIS_MAX_TICKS, 1 + Math.floor((rows - 1) / 2)));
}

/** The next 1, 2 or 5 times power-of-ten step above (or below) a nice step. */
function adjacentNiceStep(step: number, direction: 1 | -1): number {
  const power = 10 ** Math.floor(Math.log10(step) + 1e-9);
  const mantissa = Math.round(step / power);
  const next = direction > 0
    ? (mantissa === 1 ? 2 : mantissa === 2 ? 5 : 10) * power
    : (mantissa === 5 ? 2 : mantissa === 2 ? 1 : 0.5) * power;
  return Number(next.toPrecision(12));
}

/** The smallest 1, 2 or 5 times power-of-ten step at least as large as `raw`. */
function niceCeilStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const error = raw / power;
  const factor = error <= 1 + 1e-9 ? 1 : error <= 2 ? 2 : error <= 5 ? 5 : 10;
  return Number((factor * power).toPrecision(12));
}

function stepMultiples(min: number, max: number, step: number): number[] {
  const tolerance = step * 1e-9;
  const first = Math.ceil((min - tolerance) / step);
  const last = Math.floor((max + tolerance) / step);
  const values: number[] = [];
  // Multiplying integer counts keeps float drift out of the labels.
  for (let index = last; index >= first && values.length <= 50; index -= 1) {
    values.push(Number((index * step).toPrecision(12)));
  }
  return values;
}

/** The top, middle and bottom of the axis. Row-snapped labels take the values
 * of the rows they sit on, so each reads exactly at its own row. */
function edgeTickValues(domain: CompositeAxisDomain): number[] {
  const rows = domain.tickRows;
  if (rows !== undefined && rows >= 1) {
    const lastRow = Math.max(rows - 1, 0);
    return [...new Set([0, Math.round(lastRow / 2), lastRow])]
      .map((row) => axisTickValue(domain, lastRow > 0 ? row / lastRow : 0));
  }
  // Labels placed at exact heights have no rows to keep them apart: a panel
  // too short for a middle label shows only its top and bottom.
  const count = Math.max(2, Math.min(AXIS_TICK_COUNT, domain.maxTicks ?? AXIS_TICK_COUNT));
  return Array.from(
    { length: count },
    (_, index) => axisTickValue(domain, index / (count - 1)),
  );
}

/** Terminal labels and gridlines snap to whole rows. A round tick only works
 * there if it gets a row of its own and that row's value stays close to it. */
function ticksFitRows(domain: CompositeAxisDomain, values: number[]): boolean {
  const rows = domain.tickRows;
  if (rows === undefined) return true;
  const lastRow = rows - 1;
  if (lastRow < 1) return false;
  const used = new Set<number>();
  for (const value of values) {
    const position = axisTickRatio(domain, value) * lastRow;
    const row = Math.round(position);
    if (used.has(row) || Math.abs(position - row) / lastRow > ROW_SNAP_TOLERANCE) return false;
    used.add(row);
  }
  return true;
}

// Every label on an axis reads its ticks again (see `compactAxisNumber`).
const tickValues = new WeakMap<CompositeAxisDomain, readonly number[]>();

/** Round values inside the domain, so every gridline carries a readable
 * value: steps of 1, 2 or 5 on a linear axis, powers of ten and their 2 and 5
 * steps on a log one. A short terminal panel no round value fits keeps its
 * top, middle and bottom values. */
function axisTickValues(domain: CompositeAxisDomain): readonly number[] {
  let values = tickValues.get(domain);
  if (!values) {
    values = computeAxisTickValues(domain);
    tickValues.set(domain, values);
  }
  return values;
}

function computeAxisTickValues(domain: CompositeAxisDomain): number[] {
  const span = domain.max - domain.min;
  if (!Number.isFinite(span) || span <= 0) return edgeTickValues(domain);
  const maxTicks = Math.max(2, domain.maxTicks ?? DEFAULT_AXIS_MAX_TICKS);
  if (domain.scale === "log") {
    const round = logAxisTickValues(domain, maxTicks);
    if (round) return round;
    // Narrower than its ladder (a log panel over one price range): round
    // linear steps, where the log axis puts them, about a row apart.
  }
  const grid = axisTickGrid(domain);
  if (grid) return gridAxisTickValues(domain, grid, span, maxTicks);
  // Walk the 1-2-5 ladder around the target spacing and keep the step whose
  // tick count lands nearest the target, one extra tick allowed.
  let step = adjacentNiceStep(adjacentNiceStep(niceCeilStep(span / (maxTicks - 1)), -1), -1);
  let best: number[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const values = stepMultiples(domain.min, domain.max, step);
    if (values.length >= 2 && values.length <= maxTicks + 1
      && (best.length === 0 || Math.abs(values.length - maxTicks) < Math.abs(best.length - maxTicks))
      && ticksFitRows(domain, values) && ticksClearOnLogAxis(domain, values, maxTicks)) {
      best = values;
    }
    step = adjacentNiceStep(step, 1);
  }
  // Round labels win only where they are at least as many as the exact ones; off a terminal's whole rows a
  // short axis tries quarters first (`7.5% 5.0% 2.5%`, not `9.7% 3.5% -2.8%`), then takes the two it has.
  const edges = edgeTickValues(domain);
  if (best.length >= Math.max(2, edges.length)) return best;
  if (domain.tickRows !== undefined) return edges;
  const quarters = domain.scale === "log" ? [] : quarterTickValues(domain, span, maxTicks);
  return quarters.length >= Math.max(2, edges.length) ? quarters : best.length >= 2 ? best : edges;
}

/** Steps of 2.5 times a power of ten, as many as the axis holds, while a label's own digits can say each one. */
function quarterTickValues(domain: CompositeAxisDomain, span: number, maxTicks: number): number[] {
  const power = 10 ** Math.floor(Math.log10(span / (maxTicks - 1)));
  const resolution = compactResolution(Math.max(Math.abs(domain.min), Math.abs(domain.max)));
  const reads = (value: number) => Math.abs(value / resolution - Math.round(value / resolution)) < 1e-6;
  return [0.25, 2.5, 25]
    .map((factor) => stepMultiples(domain.min, domain.max, Number((factor * power).toPrecision(12))))
    .find((values) => values.length <= maxTicks + 1 && values.every(reads)) ?? [];
}

/**
 * Whether even steps placed at exact heights on a log axis stay about a row
 * apart: a log axis crowds them towards its top, and a short panel ran $80 to
 * $30 down consecutive rows. `maxTicks` gives a label two rows, so half its
 * even spacing is about a row. A terminal axis has `ticksFitRows` instead.
 */
function ticksClearOnLogAxis(domain: CompositeAxisDomain, values: readonly number[], maxTicks: number): boolean {
  if (domain.scale !== "log" || domain.tickRows !== undefined) return true;
  const row = 1 / (2 * (maxTicks - 1));
  const ratios = values.map((value) => axisTickRatio(domain, value)).sort((left, right) => left - right);
  return ratios.every((ratio, index) => index === 0 || ratio - ratios[index - 1]! >= row * (1 - 1e-9));
}

/** What a log axis labels in each decade: its power of ten, then the 2 and 5 steps where there is room. */
const LOG_TICK_MANTISSAS: readonly number[] = [1, 2, 5];

/** The 1, 2 or 5 a value is that many powers of ten of, or null for any other value. */
function logTickMantissa(value: number): number | null {
  if (!(value > 0) || !Number.isFinite(value)) return null;
  const mantissa = Number((value / 10 ** Math.floor(Math.log10(value) + 1e-9)).toPrecision(9));
  return LOG_TICK_MANTISSAS.find((candidate) => candidate === mantissa) ?? null;
}

/** `mantissas` times each power of ten from `min` to `max`, top first; with a `stride`, every so many powers alone. */
function logLadderValues(min: number, max: number, mantissas: readonly number[], stride = 1): number[] {
  const values: number[] = [];
  for (let power = Math.floor(Math.log10(max) + 1e-9); power >= Math.floor(Math.log10(min)) - 1 && values.length <= 50; power -= 1) {
    if (power % stride !== 0) continue;
    for (const mantissa of [...mantissas].reverse()) {
      const value = Number((mantissa * 10 ** power).toPrecision(12));
      if (value <= max * (1 + 1e-9) && value >= min * (1 - 1e-9)) values.push(value);
    }
  }
  return values;
}

/**
 * Round values on a log axis: powers of ten and their 2 and 5 steps where the
 * panel has room for them all, else the powers alone, else every second,
 * third or later power. A terminal panel puts each on the row nearest it, a row clear
 * of the next, powers first: a row of a log axis spans a factor, and its
 * labels are uneven anyway, so no row's value comes closer to a round one.
 * Null when fewer than two are left, as on a range inside one decade.
 */
function logAxisTickValues(domain: CompositeAxisDomain, maxTicks: number): number[] | null {
  if (!(domain.min > 0) || !(domain.max > domain.min)) return null;
  const powers = logLadderValues(domain.min, domain.max, [1]);
  const ladders = [logLadderValues(domain.min, domain.max, LOG_TICK_MANTISSAS), powers];
  for (let stride = 2; stride <= powers.length && stride <= 50; stride += 1) ladders.push(logLadderValues(domain.min, domain.max, [1], stride));
  for (const values of ladders) {
    if (values.length > maxTicks) continue;
    const placed = logTicksOnRows(domain, values);
    if (placed.length >= 2) return placed;
  }
  return null;
}

function logTicksOnRows(domain: CompositeAxisDomain, values: readonly number[]): number[] {
  const rows = domain.tickRows;
  if (rows === undefined) return [...values];
  const lastRow = rows - 1;
  if (lastRow < 1) return [];
  const rank = (value: number) => LOG_TICK_MANTISSAS.indexOf(logTickMantissa(value) ?? 5);
  const kept: Array<{ value: number; row: number }> = [];
  for (const value of [...values].sort((left, right) => rank(left) - rank(right))) {
    const row = Math.round(axisTickRatio(domain, value) * lastRow);
    if (kept.some((tick) => Math.abs(tick.row - row) < 2)) continue;
    kept.push({ value, row });
  }
  return kept.map(({ value }) => value).sort((left, right) => right - left);
}

/** Whether a log axis labels its powers of ten and their steps, each of which reads as itself. */
function labelsLogLadder(domain: CompositeAxisDomain): boolean {
  return domain.scale === "log" && axisTickValues(domain).every((value) => logTickMantissa(value) !== null);
}

// Half a 32nd: the finest step a 32nds axis ticks on when its series name no grid of their own.
const HALF_THIRTY_SECOND = 1 / 64;

/**
 * The grid a linear axis's ticks fall on: its series' own (a Treasury
 * future's fraction of a 32nd), else half a 32nd on an axis quoted in 32nds.
 * None on a decimal axis.
 */
function axisTickGrid(domain: CompositeAxisDomain): number | undefined {
  if (domain.scale === "log") return undefined;
  const grid = domain.tickGrid ?? (domain.unit.trim() === "32nds" ? HALF_THIRTY_SECOND : undefined);
  return grid !== undefined && Number.isFinite(grid) && grid > 0 ? grid : undefined;
}

// Steps a 32nds axis takes, in 32nds, between its finest grid and a whole point.
const THIRTY_SECONDS_STEPS = [1, 2, 3, 4, 6, 8, 12, 16];

/**
 * Steps on a fractional grid, as a Treasury price reads: the grid doubled up
 * to a 32nd, then 1, 2, 3, 4, 6, 8, 12 and 16 32nds, then whole points on the
 * 1-2-5 ladder. Each is a multiple of the grid and no wider than the axis.
 */
function gridSteps(grid: number, span: number): number[] {
  const steps: number[] = [];
  for (let step = grid; step < 1 / 32 - 1e-12; step *= 2) steps.push(step);
  steps.push(...THIRTY_SECONDS_STEPS.map((count) => count / 32));
  for (let step = 1; step <= span * (1 + 1e-9); step = adjacentNiceStep(step, 1)) steps.push(step);
  return steps.filter((step) => step >= grid * (1 - 1e-9) && step <= span * (1 + 1e-9)
    && Math.abs(step / grid - Math.round(step / grid)) < 1e-9);
}

/**
 * Ticks on a fractional grid (`gridSteps`), keeping the step whose count
 * lands nearest the target, as the decimal ladder does. Where no step gives
 * as many as the top, middle and bottom, those are kept instead, each moved
 * onto the grid: no label reads 104-25.60.
 */
function gridAxisTickValues(domain: CompositeAxisDomain, grid: number, span: number, maxTicks: number): number[] {
  let best: number[] = [];
  for (const step of gridSteps(grid, span)) {
    const values = stepMultiples(domain.min, domain.max, step);
    if (values.length >= 2 && values.length <= maxTicks + 1
      && (best.length === 0 || Math.abs(values.length - maxTicks) < Math.abs(best.length - maxTicks))
      && ticksFitRows(domain, values)) {
      best = values;
    }
  }
  const edges = edgeTickValues(domain);
  if (best.length >= Math.max(2, edges.length)) return best;
  const onGrid = edges.map((value, index) => {
    // The top rounds down and the bottom up, so neither leaves the axis.
    const units = value / grid;
    const whole = index === 0 ? Math.floor(units + 1e-9) : index === edges.length - 1 ? Math.ceil(units - 1e-9) : Math.round(units);
    return Number((whole * grid).toPrecision(12));
  }).filter((value) => value >= domain.min - grid * 1e-9 && value <= domain.max + grid * 1e-9);
  const snapped = [...new Set(onGrid)];
  return snapped.length >= best.length && snapped.length > 0 ? snapped
    : best.length > 0 ? best : [Number((Math.round((domain.min + domain.max) / 2 / grid) * grid).toPrecision(12))];
}

/** The narrowest distance between neighbouring ticks. A log axis bunches its
 * lowest ticks together, so the tightest pair is what every label has to stay
 * legible against. */
function narrowestAxisTickGap(domain: CompositeAxisDomain): number | null {
  const values = axisTickValues(domain);
  const gap = Math.min(...values.slice(1).map((value, index) => Math.abs(value - values[index]!)));
  return Number.isFinite(gap) && gap > 0 ? gap : null;
}

/** How the default formatter reads a Chinese axis: one unit for the whole
 * axis, chosen from its largest value, matching `formatCompactAxis`. */
interface ChineseAxisPlan {
  unit: CompactUnit;
  resolution: number;
}

function chineseAxisPlan(domain: CompositeAxisDomain, locale: string | null | undefined): ChineseAxisPlan | null {
  const units = compactUnits(locale);
  if (units[0]?.suffix === "T") return null;
  const top = Math.max(Math.abs(domain.min), Math.abs(domain.max));
  const unit = units.find((entry) => entry.divisor > 1 && top >= entry.divisor);
  return unit ? { unit, resolution: unit.divisor / 10 ** unit.decimals } : null;
}

/** What compactNumber's final digit is worth. Ticks nearer to each other than
 * this render as the same label. */
function compactResolution(value: number, locale: string | null | undefined = getLanguage()): number {
  const absolute = Math.abs(value);
  if (compactUnits(locale)[0]?.suffix !== "T") {
    if (absolute >= 1) return 0.01;
    return absolute > 0 ? 10 ** (Math.floor(Math.log10(absolute)) - 2) : 0;
  }
  for (const divisor of [1e12, 1e9, 1e6, 1e3]) {
    if (absolute >= divisor) return absolute >= divisor * 10 ? divisor : divisor / 10;
  }
  if (absolute >= 100) return 1;
  if (absolute >= 10) return 0.1;
  if (absolute >= 1) return 0.01;
  // Sub-unit values keep three significant digits.
  return absolute > 0 ? 10 ** (Math.floor(Math.log10(absolute)) - 2) : 0;
}

/** A series of changes over a baseline: returns since the range began, year-on-year or quarter-on-quarter growth. */
function isChangeSeries(series: ResolvedSeries): boolean {
  return series.unit.trim() === "%" && (series.transform === "percent" || series.transform === "yoy" || series.transform === "qoq");
}

/**
 * A value worked out from prices (a formula, a spread, a price over an FX
 * rate) at its legs' decimals: bare beside a stated unit (92.6164 USD /
 * barrel), with its derived unit, or with its currency's sign ($12.34).
 */
function formatDerivedValue(value: number, series: ResolvedSeries, decimals: number): string {
  const number = formatNumber(Math.abs(value), decimals);
  const sign = value < 0 && /[1-9]/.test(number) ? "-" : "";
  if (series.statedUnit) return `${sign}${number}`;
  const unit = series.unit.trim();
  if (series.unitGroup.toLowerCase().startsWith("derived-unit:")) return `${sign}${number} ${unit}`;
  const currency = unitCurrencyCode(unit);
  if (!currency) return `${sign}${number}`;
  const symbol = CURRENCY_SYMBOLS[currency];
  return symbol ? `${sign}${symbol}${number}` : `${sign}${number} ${currency}`;
}

/**
 * A published figure in its own unit and scale, in full at its series' decimals: 5,723.75 of a series in
 * billions of dollars (never 5.7K, which reads as thousands), 4.1%, 97 bp. A price per quantity leads
 * with its currency's sign on an axis ($2.712 a gallon) and reads as the number alone where the legend
 * states its unit beside it (2.712 USD/gallon).
 */
function formatFigureValue(value: number, unit: string, unitGroup: string, decimals: number, unitStated = false): string {
  const trimmed = unit.trim();
  const number = formatNumber(value, decimals);
  if (trimmed === "bp") return `${number} bp`;
  if (unitGroup.toLowerCase().includes("percent") || trimmed === "%") return `${number}%`;
  const prefix = unitStated ? "" : currencyPrefix(trimmed);
  return prefix ? `${value < 0 ? "-" : ""}${prefix}${formatNumber(Math.abs(value), decimals)}` : number;
}

/** Whether a value reads exactly at a number of decimals: 2.75 at two, not at one. */
function readsExactlyAt(value: number, decimals: number): boolean {
  const scaled = Math.abs(value) * 10 ** decimals;
  return Math.abs(scaled - Math.round(scaled)) <= 1e-9 * Math.max(1, scaled);
}

/**
 * The decimals every tick on an axis of published figures shares: those its round ticks read exactly at
 * (4.4, 4.2, 4.0), else one past the step between them, where an axis too short for round ticks labels
 * its edges (2.75 between 3.40 and 2.10, never a rounded 2.8).
 */
function figureAxisDecimals(domain: CompositeAxisDomain): number {
  const gap = narrowestAxisTickGap(domain);
  const stepDecimals = gap === null ? 0 : Math.max(0, Math.ceil(-Math.log10(gap) - 1e-9));
  const values = axisTickValues(domain);
  for (let decimals = 0; decimals <= Math.min(12, stepDecimals + 2); decimals += 1) {
    if (values.every((value) => readsExactlyAt(value, decimals))) return decimals;
  }
  return Math.min(12, stepDecimals + 1);
}

/**
 * A tick on an axis of published figures: in full in the figures' own scale (12,000 on an axis of billions,
 * not 12K), at the decimals its ticks need.
 */
function figureAxisNumber(value: number, domain: CompositeAxisDomain): string {
  if (value === 0) return "0";
  // A log ladder's ticks each read as themselves: 0.1, 1, 10.
  if (labelsLogLadder(domain)) {
    return formatNumber(value, Math.min(12, Math.max(0, Math.ceil(-Math.log10(Math.abs(value)) - 1e-9))));
  }
  return formatNumber(value, figureAxisDecimals(domain));
}

/** `referencePrice` defaults to the series' own; a study on a price axis
 * passes the axis's reference so it shares the price's decimals. */
export function formatCompositeSeriesValue(
  value: number,
  series: ResolvedSeries,
  referencePrice = seriesPriceReference(series),
): string {
  // A return reads as every other return in the app, signed with two decimals, so a legend of them lines up
  // (+34.02%, +0.76%, +15.80%) instead of one precision per magnitude.
  if (isChangeSeries(series)) return formatPercentRaw(value);
  if (series.valueDecimals !== undefined) return formatDerivedValue(value, series, series.valueDecimals);
  // The number alone where the legend states the unit beside it: 5,723.75 billion USD.
  if (series.figureDecimals !== undefined) {
    return formatFigureValue(value, series.unit, series.unitGroup, series.figureDecimals, !!series.statedUnit);
  }
  if (series.statedUnit) {
    // The number alone: the legend prints the unit beside it, as FUT prints
    // a price beside its unit (4.6242 USD / gallon, not $4.6242).
    const currency = unitCurrencyCode(series.unit) ?? undefined;
    return formatMarketPrice(value, {
      assetCategory: series.priceAssetCategory,
      ...(currency ? { currency } : {}),
      ...stablePriceOptions(series.unit, series.priceAssetCategory, referencePrice, series.priceListingTickTable),
    });
  }
  return formatChartLegendValue(value, series.unit, series.unitGroup, series.priceAssetCategory, referencePrice, series.priceListingTickTable,
    series.wholeValues);
}

function isPlainRatio(unit: string, unitGroup: string): boolean {
  return unitGroup.toLowerCase() === "ratio" || unit.trim().toLowerCase() === "ratio";
}

/** A total in a currency, which reads at its scale ($223.4B): a coin's volume, the value it traded, is one too. */
export function isCurrencyTotal(unit: string, unitGroup: string): boolean {
  const group = unitGroup.toLowerCase();
  return group.split(":")[0] === "currency-total" || (group === "volume" && !!unitCurrencyCode(unit.trim()));
}

export function formatChartLegendValue(
  value: number,
  unit: string,
  unitGroup = "",
  assetCategory?: string,
  /** Set for a live series: its price keeps the decimals this reference calls for. */
  referencePrice?: number,
  /** The tick table the price's listing trades on (`ResolvedSeries.priceListingTickTable`). */
  listingTickTable?: ListingTickTable,
  /** A series of counts (`ResolvedSeries.wholeValues`): a whole one under a thousand reads 41, not 41.0. */
  wholeValues?: boolean,
): string {
  const locale = getLanguage();
  const trimmed = unit.trim();
  const group = unitGroup.toLowerCase();
  if (isPlainRatio(unit, unitGroup)) return `${formatSignificant(value)}x`;
  const compact = wholeValues && Number.isInteger(value) && Math.abs(value) < 1_000 ? String(value) : compactNumber(value, locale);
  if (group === "price:%") return formatMarketPrice(value, { yieldIndex: true });
  if (group.includes("percent") || trimmed === "%" || trimmed.toLowerCase().includes("percent")) {
    return `${compact}%`;
  }
  if (group.includes("ratio") || trimmed.toLowerCase() === "x") return `${compact}x`;
  // Generic futures quoted in points or 32nds of par (VX1, TY1) carry no currency.
  if (trimmed === "points" || trimmed === "32nds") {
    const priceBasis = trimmed === "points" ? "points" as const : "thirty-seconds" as const;
    return formatMarketPrice(value, { assetCategory, priceBasis,
      ...(referencePrice === undefined ? {} : stablePriceOptions("USD", assetCategory, referencePrice)) });
  }
  if (group.startsWith("derived-unit:")) return `${compact} ${trimmed}`;
  if (isCurrencyTotal(unit, unitGroup)) {
    const units = compactUnits(locale);
    if (units[0]?.suffix !== "T") {
      // Chinese units handle their own scaling, including values that carry
      // into the next unit (9999.995 -> 1万), instead of leaving 1K-9.9K behind.
      const prefix = currencyPrefix(trimmed);
      const amount = formatCompact(prefix ? Math.abs(value) : value, { fixedDecimals: false, locale });
      return prefix ? `${value < 0 ? "-" : ""}${prefix}${amount}` : `${amount} ${trimmed}`.trim();
    }
    const scale = ([[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const)
      .find(([divisor]) => Math.abs(value) >= divisor);
    if (scale) {
      const prefix = currencyPrefix(trimmed);
      const amount = `${Number(((prefix ? Math.abs(value) : value) / scale[0]).toFixed(2))}${scale[1]}`;
      return prefix ? `${value < 0 ? "-" : ""}${prefix}${amount}` : `${amount} ${trimmed}`.trim();
    }
  }
  const fullPrice = formatFullCurrencyValue(value, trimmed, assetCategory, stablePriceOptions(trimmed, assetCategory, referencePrice, listingTickTable));
  if (fullPrice) return fullPrice;
  return trimmed && trimmed.length <= 6 ? `${compact}${trimmed.startsWith("/") ? "" : " "}${trimmed}` : compact;
}

/** compactNumber's scale, with the decimals a tick gap needs at that scale. */
function preciseCompactNumber(
  value: number,
  gap: number,
  locale: string | null | undefined = getLanguage(),
  plan: ChineseAxisPlan | null = null,
): string {
  if (compactUnits(locale)[0]?.suffix !== "T") {
    const unit = plan?.unit ?? { divisor: 1, suffix: "" };
    const digits = Math.min(12, Math.max(0, Math.ceil(-Math.log10(gap / unit.divisor) - 1e-9)));
    return formatCompactInUnit(value, unit, digits, locale);
  }
  const absolute = Math.abs(value);
  const [divisor, suffix] = ([[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const).find(([scale]) => absolute >= scale) ?? [1, ""];
  const digits = Math.min(12, Math.max(0, Math.ceil(-Math.log10(gap / divisor) - 1e-9)));
  return `${(value / divisor).toFixed(digits)}${suffix}`;
}

const COMPACT_SUFFIX = "(?:万亿|萬億|亿|億|万|萬|[KMBT])?";
const COMPACT_LABEL = new RegExp(`^(-?\\d+)(?:\\.(\\d+))?(${COMPACT_SUFFIX})$`);
const COMPACT_ZEROS = new RegExp(`(\\.\\d*?)0+(${COMPACT_SUFFIX})$`);
const COMPACT_POINT = new RegExp(`\\.(${COMPACT_SUFFIX})$`);

/** A chart tick's compact number in the locale's units, with padded decimal zeros removed (for log axes). */
export function formatCompactChartNumber(value: number, locale: string | null | undefined = getLanguage()): string {
  return compactNumber(value, locale).replace(COMPACT_ZEROS, "$1$2").replace(COMPACT_POINT, "$1");
}

function trimmedDecimals(label: string): number {
  const match = COMPACT_LABEL.exec(label);
  return match ? (match[2] ?? "").replace(/0+$/, "").length : Number.POSITIVE_INFINITY;
}

/** Round ticks drop the trailing zeros compact formatting pads them with, down
 * to the digits the finest tick needs, so the column reads $0 / $50 / $100. */
function compactAxisNumber(
  value: number,
  domain: CompositeAxisDomain,
  locale: string | null | undefined = getLanguage(),
  plan: ChineseAxisPlan | null = null,
): string {
  const compact = plan
    ? formatCompactInUnit(value, plan.unit, plan.unit.decimals, locale)
    : compactNumber(value, locale);
  const ticks = axisTickValues(domain);
  if (!ticks.some((tick) => Math.abs(tick - value) <= Math.abs(tick) * 1e-9)) return compact;
  // A log axis's powers of ten and their steps each read as themselves: $0.1, $1, $10.
  if (labelsLogLadder(domain)) return compact.replace(COMPACT_ZEROS, "$1$2").replace(COMPACT_POINT, "$1");
  const tickLabel = (tick: number) => plan
    ? formatCompactInUnit(tick, plan.unit, plan.unit.decimals, locale)
    : compactNumber(tick, locale);
  const decimals = Math.max(...ticks.map((tick) => trimmedDecimals(tickLabel(tick))));
  const match = COMPACT_LABEL.exec(compact);
  if (!match || !Number.isFinite(decimals)) return compact;
  const fraction = (match[2] ?? "").slice(0, decimals);
  return `${match[1]}${fraction ? `.${fraction}` : ""}${match[3]}`;
}

export function formatCompositeAxisValue(value: number, domain: CompositeAxisDomain): string {
  if (isPlainRatio(domain.unit, domain.unitGroup)) {
    const gap = labelsLogLadder(domain) ? null : narrowestAxisTickGap(domain);
    const digits = gap === null || value === 0 ? 4 : Math.min(15, Math.max(4,
      1 + Math.floor(Math.log10(Math.abs(value))) + Math.ceil(-Math.log10(gap) - 1e-9),
    ));
    return `${formatSignificant(value, digits)}x`;
  }
  const locale = getLanguage();
  // Published figures keep their source's scale in every language: 12,000 billion is not 12K, nor 1.2万.
  const figures = domain.figureDecimals !== undefined;
  // A log axis spans several orders of magnitude: fixed-unit Chinese labels
  // would collapse low positive ticks to 0亿/0万. Use each tick's own unit.
  const plan = figures || domain.scale === "log" ? null : chineseAxisPlan(domain, locale);
  const compact = figures ? figureAxisNumber(value, domain) : compactAxisNumber(value, domain, locale, plan);
  const group = domain.unitGroup.toLowerCase();
  if (domain.unit === "bp") return `${compact} bp`;
  if (group.includes("percent") || domain.unit === "%") return `${compact}%`;
  if (group.includes("ratio") || domain.unit.toLowerCase() === "x") return `${compact}x`;
  // Derived dimensions are included in the legend value. Axis labels stay
  // numeric so a narrow gutter cannot truncate USD/JPY into a false USD label.
  if (group.startsWith("derived-unit:")) return compact;
  // Treasury prices keep their whole points and 32nds at every zoom level.
  if (domain.unit.trim() === "32nds") return formatAxisPriceValue(value, domain);
  // Compact labels suit a wide view, but a zoomed one can hold several ticks
  // inside a single rounding step and print one repeated price down the gutter.
  // Where that happens the axis spends the digits needed to tell them apart,
  // shared across every tick so the column reads as one scale.
  const gap = labelsLogLadder(domain) ? null : narrowestAxisTickGap(domain);
  const prefix = currencyPrefix(domain.unit);
  if (!figures && gap !== null && gap < (plan?.resolution ?? compactResolution(value, locale))) {
    const resolved = formatAxisPriceValue(value, domain, {
      fixedFractionDigits: Math.max(0, Math.ceil(-Math.log10(gap))),
    });
    if (resolved) return withCents(resolved, prefix);
    // No currency to format with, such as a price whose quote has not
    // arrived: the same digits still keep the ticks apart.
    const precise = preciseCompactNumber(value, gap, locale, plan);
    return prefix && precise.startsWith("-") ? `-${prefix}${precise.slice(1)}` : `${prefix}${precise}`;
  }
  const label = prefix && compact.startsWith("-") ? `-${prefix}${compact.slice(1)}` : `${prefix}${compact}`;
  return labelsLogLadder(domain) ? label : withCents(label, prefix);
}

/** Money is never written to one decimal: ticks half a dollar apart read $198.50 and $198.00. */
function withCents(label: string, prefix: string): string {
  return prefix && /^\D*[\d,]+\.\d$/.test(label) ? `${label}0` : label;
}

export function formatCompositeCursorValue(value: number, domain: CompositeAxisDomain): string {
  if (isPlainRatio(domain.unit, domain.unitGroup)) return `${formatSignificant(value)}x`;
  const group = domain.unitGroup.toLowerCase();
  if (group.startsWith("derived-unit:")) return compactNumber(value);
  // A coin's volume tags at its scale as its legend reads, not as a price to the cent.
  if (isCurrencyTotal(domain.unit, domain.unitGroup)) {
    return formatChartLegendValue(value, domain.unit, domain.unitGroup);
  }
  // A published figure tags as its legend reads, at its series' decimals: 5,723.75 beside ticks of 6,000 and 8,000.
  if (domain.figureDecimals !== undefined) return formatFigureValue(value, domain.unit, domain.unitGroup, domain.figureDecimals);
  const fullPrice = formatAxisPriceValue(value, domain, (category) => (
    stablePriceOptions(domain.unit, category, domain.priceReferences?.[category ?? ""], domain.priceListingTickTables?.[category ?? ""])
  ));
  if (fullPrice) return fullPrice;
  return formatCompositeAxisValue(value, domain);
}

export function fitCompositeAxisLabel(label: string, width: number): string {
  if (displayWidth(label) <= width) return label;
  if (label.endsWith("%")) {
    const value = Number(label.slice(0, -1));
    if (Number.isFinite(value) && value !== 0) {
      for (const digits of [3, 2, 1]) {
        const decimal = formatSignificant(value, digits).replace(/,/g, "");
        if (Number(decimal) !== 0 && displayWidth(decimal) + 1 <= width) return `${decimal}%`;
        const scientific = value.toExponential(digits - 1).replace(/e\+/, "e");
        if (displayWidth(scientific) + 1 <= width) return `${scientific}%`;
      }
    }
  }
  return "…";
}

/**
 * An axis label for a value. The default formatter reads the active language
 * in addition to the value and axis; the caches key that language explicitly.
 * A custom formatter whose labels depend on anything else must be replaced
 * with a new function when that dependency changes.
 */
export interface CompositeAxisValueFormatter {
  (value: number, domain: CompositeAxisDomain): string;
  /**
   * A value tag on the axis (the last value, the prior close, a level, the
   * cursor) at the value's own precision, where the ticks round to the
   * plotted range: 3.75% beside ticks of 3.5% and 4.0%. Same rule as the
   * ticks: the value and the axis only.
   */
  readonly tag?: (value: number, domain: CompositeAxisDomain) => string;
}

/** How a value tag reads on an axis labeled by `format`: its own tag precision, else its tick label, else the cursor's full price. */
export function compositeAxisTagFormatter(format: CompositeAxisValueFormatter | undefined): CompositeAxisValueFormatter {
  return format?.tag ?? format ?? formatCompositeCursorValue;
}

type LabeledTick = { value: number; label: string };

function repeatsLabel(ticks: LabeledTick[]): boolean {
  return ticks.some((tick, index) => index > 0 && tick.label === ticks[index - 1]!.label);
}

/** A formatter coarser than the tick step prints one label down several rows
 * (2k 2k 1.9k). The axis then climbs the 1-2-5 ladder until its labels
 * differ, and failing that keeps its top and bottom, or the top alone. */
function distinctAxisTicks(domain: CompositeAxisDomain, format: CompositeAxisValueFormatter): LabeledTick[] {
  const label = (values: readonly number[]) => values.map((value) => ({ value, label: format(value, domain) }));
  const ticks = label(axisTickValues(domain));
  if (ticks.length < 2 || !repeatsLabel(ticks)) return ticks;
  // A grid's ticks are already its coarsest that fit; a coarser decimal step would leave the grid.
  // A log axis's powers of ten have no coarser step either.
  if (!labelsLogLadder(domain) && !axisTickGrid(domain)) {
    const gap = Math.abs(ticks[0]!.value - ticks[1]!.value);
    let step = niceCeilStep(gap);
    if (step <= gap * (1 + 1e-9)) step = adjacentNiceStep(step, 1);
    for (let attempt = 0; attempt < 12; attempt += 1, step = adjacentNiceStep(step, 1)) {
      const values = stepMultiples(domain.min, domain.max, step);
      if (values.length < 2) break;
      if (!ticksFitRows(domain, values)) continue;
      const coarser = label(values);
      if (!repeatsLabel(coarser)) return coarser;
    }
  }
  const top = ticks[0]!;
  const bottom = ticks.at(-1)!;
  return top.label !== bottom.label ? [top, bottom] : [top];
}

/** Whether two records hold equal values under every key either has; a key set to undefined reads as absent. */
function sameFields(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  same: (left: unknown, right: unknown) => boolean,
): boolean {
  for (const key of Object.keys(left)) {
    if (!same(left[key], right[key])) return false;
  }
  for (const key of Object.keys(right)) {
    if (!Object.hasOwn(left, key) && !same(undefined, right[key])) return false;
  }
  return true;
}

function sameAxisDomainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) return false;
  return sameFields(left as Record<string, unknown>, right as Record<string, unknown>, Object.is);
}

/**
 * Whether two axes read the same: every field either has equal, its lists
 * and records one level down. A chart builds its axes again on every tick,
 * and they come out the same until the price leaves the range.
 */
function sameCompositeAxisDomain(left: CompositeAxisDomain, right: CompositeAxisDomain): boolean {
  if (left === right) return true;
  return sameFields(
    left as unknown as Record<string, unknown>,
    right as unknown as Record<string, unknown>,
    sameAxisDomainValue,
  );
}

export type CompositeAxisTick = { ratio: number; value: number; label: string };

/**
 * The last results worked out for an axis under each formatter, kept for the
 * next scene's equal axes. They hold while the formatter reads only the value
 * and the axis (see `CompositeAxisValueFormatter`). Each hit labels the axis's
 * top once more and works the result out again when that label changed, so a
 * formatter that reads something else and kept its identity cannot keep
 * stale labels past a change that moves its top label.
 */
export function axisResultCache<Value>(size = 8): (
  domain: CompositeAxisDomain,
  format: CompositeAxisValueFormatter,
  key: string,
  compute: () => Value,
) => Value {
  type Entry = { domain: CompositeAxisDomain; key: string; probe: string; value: Value };
  const byFormat = new WeakMap<CompositeAxisValueFormatter, Entry[]>();
  return (domain, format, key, compute) => {
    let entries = byFormat.get(format);
    if (!entries) {
      entries = [];
      byFormat.set(format, entries);
    }
    const probe = format(domain.max, domain);
    const index = entries.findIndex((entry) => entry.key === key && sameCompositeAxisDomain(entry.domain, domain));
    if (index >= 0) {
      const [entry] = entries.splice(index, 1);
      if (entry!.probe === probe) {
        entries.unshift(entry!);
        return entry!.value;
      }
    }
    const value = compute();
    entries.unshift({ domain, key, probe, value });
    if (entries.length > size) entries.length = size;
    return value;
  };
}

const cachedAxisTicks = axisResultCache<readonly CompositeAxisTick[]>();

export function compositeAxisTicks(
  domain: CompositeAxisDomain,
  format: CompositeAxisValueFormatter = formatCompositeAxisValue,
): readonly CompositeAxisTick[] {
  return cachedAxisTicks(domain, format, getLanguage(), () => distinctAxisTicks(domain, format).map(({ value, label }) => ({
    ratio: axisTickRatio(domain, value),
    value,
    label,
  })));
}

/** Gridlines follow the ticks of the panel's labeled axis, left first. The
 * plot edges are not redrawn. */
export function compositeGridRatios(panel: Pick<CompositePanelScene, "axes">): number[] {
  const domain = panel.axes.left ?? panel.axes.right;
  if (!domain) return [0.25, 0.5, 0.75];
  return axisTickValues(domain)
    .map((value) => axisTickRatio(domain, value))
    .filter((ratio) => ratio > 0.01 && ratio < 0.99);
}

function axisTickRatio(domain: CompositeAxisDomain, value: number): number {
  if (domain.scale === "log") {
    const span = Math.log(domain.max) - Math.log(domain.min);
    return span > 0 ? (Math.log(domain.max) - Math.log(value)) / span : 0.5;
  }
  const span = domain.max - domain.min;
  return span > 0 ? (domain.max - value) / span : 0.5;
}

function utcTime(date: Date): string {
  return date.toISOString().slice(11, 16);
}

/** The date's wall-clock reading in `timeZone` (UTC when absent), and the zone's short name. */
function onClock(date: Date, timeZone: string | undefined): { wall: Date; zone: string } {
  if (!timeZone || timeZone === "UTC") return { wall: date, zone: "UTC" };
  try {
    return { wall: new Date(zonedWallClockMs(date.getTime(), timeZone)), zone: timeZoneLabel(timeZone, date.getTime()) };
  } catch {
    return { wall: date, zone: "UTC" };
  }
}

function isIntradaySpan(startTime: number, endTime: number): boolean {
  return Number.isFinite(startTime)
    && Number.isFinite(endTime)
    && Math.abs(endTime - startTime) <= INTRADAY_SPAN_MAX_MS;
}

/** Shared-cursor timestamp on the chart's clock: the venue's for intraday bars, else UTC. */
export function formatCompositeCursorDate(date: Date, startTime: number, endTime: number, timeZone?: string): string {
  const { wall, zone } = onClock(date, timeZone);
  return isIntradaySpan(startTime, endTime)
    ? `${utcDate(wall)} ${utcTime(wall)} ${zone}`
    : utcDate(wall);
}

function validUtcTimestamp(date: Date | undefined): string | null {
  if (!date || !Number.isFinite(date.getTime())) return null;
  return date.getUTCHours() === 0
      && date.getUTCMinutes() === 0
      && date.getUTCSeconds() === 0
      && date.getUTCMilliseconds() === 0
    ? utcDate(date)
    : formatReaderTime(date.getTime());
}

/**
 * Concise, audit-friendly context for an observation. Kept separate from the
 * visible legend so fiscal-period and availability metadata is available on
 * demand without reducing chart density.
 */
export function formatCompositePointDetails(point: TimeSeriesPoint | null | undefined): string {
  if (!point) return "";
  const details: string[] = [];
  const periodLabel = point.periodLabel?.trim();
  const observedAt = validUtcTimestamp(point.observedAt);
  // When the figure could first be read: its filing or vintage time, else the day its served version came out.
  const availableAt = validUtcTimestamp(point.availableAt) ?? point.availableOn ?? null;

  if (periodLabel) details.push(periodLabel);
  const labelIncludesObservedDate = ["Quarter", "Year", "TTM"].some((period) => periodLabel === `${period} ended ${observedAt}`);
  if (observedAt && !labelIncludesObservedDate) {
    const isFiscalPeriod = periodLabel && periodLabel.toLowerCase() !== "current";
    details.push(`${isFiscalPeriod ? "Period ended" : "Observed"} ${observedAt}`);
  }
  if (availableAt && availableAt !== observedAt) details.push(`Available ${availableAt}`);
  if (point.nativeAmount) details.push(`Native ${compactNumber(point.nativeAmount.value)} ${point.nativeAmount.currency}`);

  const quality = point.provenance?.quality;
  if (quality) details.push(`${quality[0]!.toUpperCase()}${quality.slice(1)}`);
  const providerId = point.provenance?.providerId?.trim();
  if (providerId) details.push(`Source ${providerId}`);

  return details.join(" · ");
}

/** Compact tick label on the chart's clock, selected from the full visible chart span. */
function formatCompositeTimeAxisDate(date: Date, startTime: number, endTime: number, timeZone?: string): string {
  const { wall, zone } = onClock(date, timeZone);
  if (!isIntradaySpan(startTime, endTime)) return utcDate(wall);
  const startDate = utcDate(onClock(new Date(startTime), timeZone).wall);
  const endDate = utcDate(onClock(new Date(endTime), timeZone).wall);
  return startDate === endDate
    ? `${utcTime(wall)} ${zone}`
    : `${utcDate(wall).slice(5)} ${utcTime(wall)} ${zone}`;
}

/**
 * The crosshair's place on the time axis. Intraday bars keep their time of
 * day however wide the chart is: a three-month chart of 30-minute bars has
 * thirteen under each date, and the cursor sits on one of them.
 *
 * A day with no time of day reads as the axis's own end labels do (`3 Nov
 * 2026`) when `words` is set, as the desktop and the web set it: their tag is
 * a badge apart from the ticks. In cells the tag has no other mark, so it
 * keeps the ISO date no tick is written in.
 */
export function formatCompositeCursorAxisDate(
  date: Date, startTime: number, endTime: number, timeZone: string | undefined, intradayBars: boolean, words = false,
): string {
  if (words && !intradayBars && !isIntradaySpan(startTime, endTime)) return formatCompositeAxisDay(onClock(date, timeZone).wall);
  if (!intradayBars || isIntradaySpan(startTime, endTime)) return formatCompositeTimeAxisDate(date, startTime, endTime, timeZone);
  const { wall, zone } = onClock(date, timeZone);
  return `${utcDate(wall)} ${utcTime(wall)} ${zone}`;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * A day as the time axis words its end labels, `3 Nov 2026`, so the tag the
 * crosshair puts on the axis reads like the ticks beside it. `wall` is
 * already on the chart's clock.
 */
function formatCompositeAxisDay(wall: Date): string {
  return `${wall.getUTCDate()} ${MONTH_NAMES[wall.getUTCMonth()]} ${wall.getUTCFullYear()}`;
}

/** A dataset observation's day as the axis words it, `4 Oct`, with the year when the chart ends in another. */
export function formatCompositeDatasetDate(date: Date, endTime: number | undefined): string {
  const text = `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]}`;
  const endYear = endTime === undefined ? null : new Date(endTime).getUTCFullYear();
  return endYear === null || endYear === date.getUTCFullYear() ? text : `${text} ${date.getUTCFullYear()}`;
}

/**
 * The moment a tab's crosshair is pinned at, leading the legend that reads its
 * values: `1 Dec 2025` (the year when the chart ends in another), and its time
 * of day for bars shorter than a day.
 */
export function formatCompositePinnedStamp(date: Date, endTime: number, timeZone: string | undefined, intradayBars: boolean): string {
  const { wall, zone } = onClock(date, timeZone);
  const day = formatCompositeDatasetDate(wall, endTime);
  return intradayBars ? `${day} ${utcTime(wall)} ${zone}` : day;
}

/**
 * When a value carried under the cursor was observed: its time when it is
 * from the cursor's own day, else its date (`2 Sep`, with the year when that
 * differs), and the time too for an intraday bar.
 */
export function formatCompositeCarriedStamp(observed: Date, cursor: Date, timeZone?: string): string {
  const seen = onClock(observed, timeZone).wall;
  const at = onClock(cursor, timeZone).wall;
  const time = utcTime(seen);
  if (utcDate(seen) === utcDate(at)) return time;
  const date = `${seen.getUTCDate()} ${MONTH_NAMES[seen.getUTCMonth()]}${seen.getUTCFullYear() === at.getUTCFullYear() ? "" : ` ${seen.getUTCFullYear()}`}`;
  return time === "00:00" ? date : `${date} ${time}`;
}
