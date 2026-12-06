export interface AxisTick {
  ratio: number;
  label: string;
}

export interface DistinctAxisTickOptions {
  /** Target number of evenly spaced ticks across `[left, right]` (default 5). */
  count?: number;
  /** Initial decimal precision to try (default 0). */
  minDecimals?: number;
  /** Maximum decimal precision to bump to before reducing tick count (default 2). */
  maxDecimals?: number;
  /** Optional ratio-to-value mapping (for log or non-linear axes); defaults to linear interpolation. */
  valueAt?: (ratio: number) => number;
}

/**
 * Builds evenly spaced x-axis ticks with distinct formatted labels.
 * On narrow ranges (such as a thin ETF's 102%-104% smile), bumps decimal precision
 * before falling back to fewer ticks so an axis never prints duplicate labels.
 */
export function buildDistinctAxisTicks(
  left: number,
  right: number,
  format: (value: number, decimals: number) => string,
  options: DistinctAxisTickOptions = {},
): AxisTick[] {
  const count = Math.max(2, Math.floor(options.count ?? 5));
  const minDecimals = Math.max(0, Math.floor(options.minDecimals ?? 0));
  const maxDecimals = Math.max(minDecimals, Math.floor(options.maxDecimals ?? 2));
  const valueAt = options.valueAt ?? ((ratio: number) => left + (right - left) * ratio);
  if (!Number.isFinite(left) || !Number.isFinite(right) || !(right > left)) {
    return [{ ratio: 0.5, label: format(valueAt(0.5), minDecimals) }];
  }

  const allDistinct = (ticks: readonly AxisTick[]) => new Set(ticks.map((tick) => tick.label)).size === ticks.length;
  const build = (tickCount: number, decimals: number): AxisTick[] => Array.from({ length: tickCount }, (_, index) => {
    const ratio = tickCount === 1 ? 0.5 : index / (tickCount - 1);
    return { ratio, label: format(valueAt(ratio), decimals) };
  });

  for (let decimals = minDecimals; decimals <= maxDecimals; decimals += 1) {
    const candidate = build(count, decimals);
    if (allDistinct(candidate)) return candidate;
  }
  for (let tickCount = count - 1; tickCount >= 2; tickCount -= 1) {
    const candidate = build(tickCount, maxDecimals);
    if (allDistinct(candidate)) return candidate;
  }
  const fallback = build(2, maxDecimals);
  return fallback[0]!.label === fallback[1]!.label ? [{ ratio: 0.5, label: fallback[0]!.label }] : fallback;
}
