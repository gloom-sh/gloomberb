import type { AppConfig } from "../types/config";

/**
 * Whether the reader put the newest period on the right of tables with a column per fiscal or calendar period
 * (`AppConfig.newestPeriod`). They lay their periods out newest first otherwise.
 */
export function newestPeriodOnRight(config: Pick<AppConfig, "newestPeriod"> | null | undefined): boolean {
  return config?.newestPeriod === "right";
}

/** A period column among a table's periods: `index` is its place newest first, which what belongs to it is read at. */
export interface PeriodSlot<T> {
  period: T;
  index: number;
  /** Drawn last, against the table's right edge. */
  last: boolean;
}

/**
 * A table's periods, given newest first, in the order the reader's setting lays them out: as given, or oldest
 * first with the newest on the right. Each keeps `index`, its place newest first, so its growth, period end
 * and filing, read at that place, stay with it whichever side the newest is on.
 */
export function periodSlots<T>(newestFirst: readonly T[], newestRight: boolean): PeriodSlot<T>[] {
  const count = newestFirst.length;
  return newestFirst.map((_, position) => {
    const index = newestRight ? count - 1 - position : position;
    return { period: newestFirst[index]!, index, last: position === count - 1 };
  });
}
