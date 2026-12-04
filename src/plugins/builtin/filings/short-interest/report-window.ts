import type { HeadlessPaneOptionValues } from "../../../../types/headless";
import { rowWindowCutNote } from "../../../../cli/row-window";

export function shortInterestReportWindow<Row>(
  rows: readonly Row[], options: HeadlessPaneOptionValues, dateOf: (row: Row) => string,
) {
  const { order, limit, tail } = options;
  if (limit != null && tail != null) throw new Error("--limit and --tail each pick rows; give one of them.");
  const newestFirst = (left: Row, right: Row) => dateOf(right).localeCompare(dateOf(left));
  const original = order === "original";
  const oldest = order === "oldest";
  const compare = oldest ? (left: Row, right: Row) => newestFirst(right, left) : newestFirst;
  const selected = tail == null ? [...rows] : (() => {
    const ranked = rows.map((row, index) => ({ row, index })).sort((left, right) => newestFirst(left.row, right.row));
    const keep = new Set(ranked.slice(0, Number(tail)).map(({ index }) => index));
    return rows.filter((_, index) => keep.has(index));
  })();
  if (!original) selected.sort(compare);
  const shown = tail == null ? selected.slice(0, Number(limit ?? 24)) : selected;
  const note = tail != null || limit != null ? rowWindowCutNote(
    tail != null ? { tail: Number(tail) } : { limit: Number(limit) },
    { total: rows.length, shown: shown.length, kept: tail != null || (!original && !oldest) ? "newest" : oldest ? "oldest" : null },
  ) : null;
  return { rows: shown, ...(note ? { notes: [note] } : {}) };
}
