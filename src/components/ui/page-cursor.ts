/**
 * The row PageUp or PageDown moves a cursor to: the farthest selectable row
 * within `rows` screen rows of `index` in `direction`, or the first one past
 * them where none is that near. Rows are counted as drawn, a group header or a
 * disabled row as one like any other, so a page never moves the cursor past a
 * row the screen did not show. `index` itself where nothing is selectable that way.
 */
export function pageCursorTarget(
  selectable: (index: number) => boolean,
  count: number,
  index: number,
  direction: -1 | 1,
  rows: number,
): number {
  const limit = index + direction * Math.max(1, Math.floor(rows));
  let found = -1;
  for (let next = index + direction; next >= 0 && next < count; next += direction) {
    if (!selectable(next)) continue;
    const beyond = direction > 0 ? next > limit : next < limit;
    if (beyond) return found < 0 ? next : found;
    found = next;
  }
  return found < 0 ? index : found;
}
