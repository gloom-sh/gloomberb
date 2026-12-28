/** The most locked rows a free preview stands under the ones it shows. */
const MAX_LOCKED_ROWS = 3;

/** A row a free preview counts and does not send. */
export interface LockedRow {
  id: string;
  lockedIndex: number;
}

export function lockedRowsOf(count: number): LockedRow[] {
  return Array.from({ length: Math.min(MAX_LOCKED_ROWS, Math.max(0, count)) }, (_, lockedIndex) => ({ id: `locked:${lockedIndex}`, lockedIndex }));
}

export const isLockedRow = (row: object): row is LockedRow => "lockedIndex" in row;
