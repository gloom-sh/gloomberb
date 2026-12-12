import type { Surface3DInput } from "../../../../components/chart/surface3d/model";
import { formatDay } from "../../../../utils/day-format";

/** Row-major decimal IV. Missing cells remain holes, including across tenors. */
export interface VolatilitySurfaceGrid {
  tenors: readonly number[];
  /**
   * Constant-maturity rows carry their tenor name ("1W", "18M") for the axis; a
   * listed expiry's row its ISO day. Each cell's strike, when known, is what the
   * selected point's readout names.
   */
  rows?: ReadonlyArray<{ label: string; interpolated: boolean; cells?: ReadonlyArray<{ strike: number | null }> }>;
  /**
   * Column coordinates: forward moneyness K/F (one marks the ATM-forward
   * ridge), or signed spot delta when `axis` is "delta" (negative puts, zero
   * ATM, positive calls), laid out evenly from the put wing to the call wing.
   */
  moneyness: readonly number[];
  volatilities: readonly (readonly (number | null)[])[];
  axis?: "moneyness" | "delta";
}
export interface SurfaceCell { tenorIndex: number; moneynessIndex: number }

export function tenorLabel(years: number): string {
  const days = years * 365;
  if (days < 21) return `${Math.max(1, Math.round(days))}D`;
  if (days < 335) return `${Math.max(1, Math.round(days / 30.4))}M`;
  return `${Number(years.toFixed(years < 3 ? 1 : 0))}Y`;
}
export function deltaLabel(coordinate: number): string {
  if (Math.abs(coordinate) < 1e-9) return "ATM";
  return `${Math.round(Math.abs(coordinate) * 100)}${coordinate < 0 ? "P" : "C"}`;
}
/** Four to six round vol levels spanning the range. */
function volatilityTicks(low: number, high: number): number[] {
  const span = Math.max(high - low, 1e-6);
  const step = [0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1].find((candidate) => span / candidate <= 6) ?? 1;
  const ticks: number[] = [];
  for (let value = Math.ceil(low / step - 1e-9) * step; value <= high + 1e-9; value += step) ticks.push(Number(value.toFixed(6)));
  return ticks;
}
const percent = (value: number) => `${Number((value * 100).toFixed(1))}%`;

/** A strike as the readout writes it: grouped, with fewer decimals the higher it is (`5,812`, `452.3`, `18.25`). */
const readoutStrike = (strike: number) => strike.toLocaleString("en-US", { maximumFractionDigits: strike >= 1000 ? 0 : strike >= 10 ? 1 : 2 });

/**
 * What the readout beside the selected point says, longest first: its expiry
 * and days to it, its strike and delta (or forward moneyness), and its IV,
 * as `18 Dec (34D) · K 452.3 (25P) · IV 21.4%`; then shorter, down to the IV
 * alone, for a narrow chart.
 */
export function surfacePointReadout(grid: VolatilitySurfaceGrid, cell: SurfaceCell): string[] {
  const value = grid.volatilities[cell.tenorIndex]?.[cell.moneynessIndex];
  if (value == null || !Number.isFinite(value)) return [];
  const iv = `${(value * 100).toFixed(1)}%`;
  const years = grid.tenors[cell.tenorIndex];
  const row = grid.rows?.[cell.tenorIndex];
  const days = years != null && Number.isFinite(years) && years > 0 ? Math.round(years * 365) : null;
  // A listed expiry by its day (the year once it is most of a year away), a constant maturity by its tenor.
  const expiry = row && !row.interpolated && /^\d{4}-\d{2}-\d{2}$/.test(row.label)
    ? formatDay(row.label, days != null && days < 300 ? "no-year" : "full")
    : row?.label ?? (days != null ? tenorLabel(years!) : null);
  const strike = row?.cells?.[cell.moneynessIndex]?.strike;
  const coordinate = grid.moneyness[cell.moneynessIndex];
  const where = coordinate == null ? null : grid.axis === "delta" ? deltaLabel(coordinate) : `${Math.round(coordinate * 100)}% fwd`;
  const strikeText = strike != null && Number.isFinite(strike) && strike > 0 ? `K ${readoutStrike(strike)}` : null;
  const variants = [
    [expiry && days != null ? `${expiry} (${days}D)` : expiry, strikeText && where ? `${strikeText} (${where})` : strikeText ?? where, `IV ${iv}`],
    [expiry, strikeText ?? where, `IV ${iv}`],
    [strikeText ?? where, `IV ${iv}`],
    [`IV ${iv}`],
    [iv],
  ].map((parts) => parts.filter((part): part is string => !!part).join(" · "));
  return [...new Set(variants)];
}

/** A vertical range drawn before; a reloaded sheet that still fits it keeps it. */
export interface SurfaceZRange { zMin: number; zMax: number }

/**
 * The vertical axis and colour follow the 2nd to 98th percentile of the
 * surface, so a few wild short-dated wing cells poke above the box instead of
 * flattening every other row. A reload whose range still fits inside the one
 * already drawn, and fills at least half of it, keeps that box and colour
 * scale, so the sheet moves rather than the axes.
 */
export function volatilitySurfaceInput(grid: VolatilitySurfaceGrid, selected: SurfaceCell | null, held?: SurfaceZRange | null): Surface3DInput {
  const deltaAxis = grid.axis === "delta";
  const columnCount = grid.moneyness.length, rowCount = grid.tenors.length;
  const samples = grid.volatilities.flat().filter((value): value is number => value != null && Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  const quantile = (fraction: number) => samples[Math.min(samples.length - 1, Math.max(0, Math.round((samples.length - 1) * fraction)))] ?? 0;
  let minimum = quantile(0.02), maximum = quantile(0.98);
  // A flat surface keeps its proportions: the axis spans at least 30% of the
  // median level, so a 5-point wiggle on a 57% name does not fill the box.
  const minimumSpan = quantile(0.5) * 0.3;
  if (maximum - minimum < minimumSpan) {
    const middle = (maximum + minimum) / 2;
    minimum = middle - minimumSpan / 2;
    maximum = middle + minimumSpan / 2;
  }
  const pad = Math.max(0.01, (maximum - minimum) * 0.12);
  const floor = Math.max(0, minimum - pad), ceiling = maximum + pad;
  const keep = !!held && samples.length > 0 && floor >= held.zMin - 1e-12 && ceiling <= held.zMax + 1e-12
    && ceiling - floor >= (held.zMax - held.zMin) * 0.5;
  const ticks = keep ? volatilityTicks(held!.zMin, held!.zMax) : volatilityTicks(floor, ceiling);
  const zMin = keep ? held!.zMin : ticks[0] ?? 0, zMax = keep ? held!.zMax : Math.max(ticks.at(-1) ?? 1, zMin + 0.02);
  const coordinates = grid.moneyness;
  const low = Math.min(...coordinates), high = Math.max(...coordinates);
  const columnPositions = coordinates.map((value, index) => deltaAxis || high === low
    ? (columnCount <= 1 ? 0.5 : index / (columnCount - 1)) : (value - low) / (high - low));
  // Square-root time: weekly expiries cluster at the front without taking a
  // third of the depth, and the long end is not stretched out.
  const roots = grid.tenors.map((years) => Math.sqrt(Math.max(0, years)));
  const firstRoot = Math.min(...roots), lastRoot = Math.max(...roots);
  const rowPositions = roots.map((root, index) => rowCount <= 1 ? 0.5 : lastRoot > firstRoot
    ? (root - firstRoot) / (lastRoot - firstRoot) : index / (rowCount - 1));
  const xTicks = deltaAxis
    ? coordinates.flatMap((value, index) => [-0.1, -0.25, 0, 0.25, 0.1].some((target) => Math.abs(value - target) < 1e-9)
      ? [{ position: columnPositions[index]!, label: deltaLabel(value) }] : [])
    : (() => {
      const step = high - low > 0.3 ? 0.1 : 0.05;
      const result: { position: number; label: string }[] = [];
      for (let value = Math.ceil(low / step - 1e-9) * step; value <= high + 1e-9; value += step) {
        result.push({ position: high === low ? 0.5 : (value - low) / (high - low), label: `${Math.round(value * 100)}%` });
      }
      return result;
    })();
  // Ticks at evenly spaced depths, each on the nearest listed expiry.
  const tickRows = [...new Set(Array.from({ length: Math.min(6, rowCount) }, (_, index) => {
    const target = index / Math.max(1, Math.min(6, rowCount) - 1);
    return rowPositions.reduce((best, position, row) => Math.abs(position - target) < Math.abs(rowPositions[best]! - target) ? row : best, 0);
  }))];
  const yTicks = tickRows.flatMap((row) => Number.isFinite(grid.tenors[row]) && grid.tenors[row]! > 0
    ? [{ position: rowPositions[row]!, label: grid.rows?.[row]?.interpolated ? grid.rows[row]!.label : tenorLabel(grid.tenors[row]!) }] : []);
  const ridgeColumn = deltaAxis ? coordinates.findIndex((value) => Math.abs(value) < 1e-9) : (() => {
    const index = coordinates.findIndex((value) => value >= 1 - 1e-9);
    if (index <= 0) return index;
    return index - 1 + (1 - coordinates[index - 1]!) / (coordinates[index]! - coordinates[index - 1]!);
  })();
  return {
    values: grid.volatilities.map((row, r) => row.map((value) => value != null && Number.isFinite(value) && value >= 0
      && Number.isFinite(grid.tenors[r]) && grid.tenors[r]! > 0 ? value : null)),
    columnPositions, rowPositions, zMin, zMax, xTicks, yTicks,
    zTicks: ticks.map((value) => ({ value, label: percent(value) })),
    titles: { x: deltaAxis ? "DELTA" : "FORWARD MONEYNESS", y: "EXPIRY", z: "IMPLIED VOL" },
    ridgeColumn: ridgeColumn >= 0 ? ridgeColumn : null,
    ridgeLabel: "ATM",
    selected: selected && selected.tenorIndex >= 0 ? { row: selected.tenorIndex, column: selected.moneynessIndex } : null,
    formatValue: (value) => `${(value * 100).toFixed(1)}%`,
    readout: selected && selected.tenorIndex >= 0 ? surfacePointReadout(grid, selected) : [],
  };
}
