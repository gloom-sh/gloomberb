import type { HolderData } from "../../../../types/financials";
import { compareSortValues } from "../../../../utils/sort-values";
import type { HolderColumn, HolderColumnId, HolderRow, SortPreference, ViewMode } from "./types";
import { displayDate, resolveHolderOwnershipPercent } from "./format";

export const DEFAULT_SORT: SortPreference = {
  columnId: "value",
  direction: "desc",
};

const VIEW_TABS: Array<{ label: string; value: ViewMode }> = [
  { label: "Table", value: "table" },
  { label: "Chart", value: "chart" },
  { label: "13D/G", value: "13dg" },
];

export function holderTabs(options: { hasDisclosures: boolean; hasCcass: boolean }): Array<{ label: string; value: ViewMode }> {
  return [
    ...VIEW_TABS,
    ...(options.hasDisclosures ? [{ label: "Disclosures", value: "disclosures" as const }] : []),
    ...(options.hasCcass ? [{ label: "CCASS", value: "ccass" as const }] : []),
  ];
}

export function nextViewMode(current: ViewMode, tabs = VIEW_TABS): ViewMode {
  const index = tabs.findIndex((tab) => tab.value === current);
  return tabs[(index + 1) % tabs.length]!.value;
}

export function buildRows(data: HolderData | null): HolderRow[] {
  return (data?.holders ?? []).map((holder, index) => ({
    ...holder,
    // A filer's CIK names its row across pages; the source's rows have none.
    id: holder.cik ? `cik:${holder.cik}` : `${holder.ownerType}:${holder.name}:${holder.reportDate ?? ""}:${index}`,
  }));
}

/** Whether any holder carries the quarter's change; many sources report none. */
export function hasHolderChanges(rows: readonly HolderRow[]): boolean {
  return rows.some((row) => row.changeShares != null || row.changePercent != null);
}

/**
 * Whether the rows date themselves: holders of more than one period. One period for every holder is the footer's
 * date, and the table would leave a PERIOD column of it out (`omitWhenSame`), so the name takes its room.
 */
export function holderPeriodShown(rows: readonly Pick<HolderRow, "reportDate">[]): boolean {
  return rows.length < 2 || rows.some((row) => displayDate(row.reportDate) !== displayDate(rows[0]!.reportDate));
}

/** A holder's name reads at this width: "State Street Corporation". */
const NAME_FLOOR = 24;

/** The share change leaves first: CHG% beside it still says who added and who trimmed, in figures that compare. */
export const HOLDER_COLUMN_DROP_ORDER: readonly HolderColumnId[] = ["changeShares"];

/**
 * The table's columns at `width`. The name takes what the figures leave.
 *
 * `showPeriod` false leaves PERIOD out (`holderPeriodShown`): a column that is not drawn must not hold room for
 * itself. `fitsColumns` is a table that leaves columns out to fit (the desktop and the web): where every figure
 * would cut the names under `NAME_FLOOR`, the name asks for the width beside its value and never for less than
 * the floor, so the table drops the share change (`HOLDER_COLUMN_DROP_ORDER`), then figures from the right, until
 * the name has it, and narrows the name to what they leave. Its menu brings the columns back.
 */
export function buildColumns(
  width: number,
  showChange: boolean,
  showHeld = true,
  { showPeriod = true, fitsColumns = false }: { showPeriod?: boolean; fitsColumns?: boolean } = {},
): HolderColumn[] {
  const valueWidth = 10;
  const sharesWidth = 10;
  const changeWidth = 10;
  const changePercentWidth = 8;
  const heldWidth = showHeld ? 7 : 0;
  const dateWidth = showPeriod ? 10 : 0;
  const columnCount = (showChange ? 7 : 5) - (showHeld ? 0 : 1) - (showPeriod ? 0 : 1);
  const fixedWidth = valueWidth + sharesWidth + heldWidth + dateWidth
    + (showChange ? changeWidth + changePercentWidth : 0);
  const room = width - 2 - columnCount - fixedWidth;
  const nameFirst = fitsColumns && room < NAME_FLOOR;
  const holderWidth = nameFirst ? Math.max(NAME_FLOOR, width - 3 - valueWidth) : Math.max(16, room);

  return [
    { id: "holder", label: "HOLDER", width: holderWidth, align: "left", ...(nameFirst ? { flexGrow: 1, fitFloor: NAME_FLOOR } : {}) },
    { id: "value", label: "MKT VAL", width: valueWidth, align: "right" },
    { id: "shares", label: "AMOUNT", width: sharesWidth, align: "right" },
    ...(showChange ? [
      { id: "changeShares", label: "CHG", width: changeWidth, align: "right" },
      { id: "changePercent", label: "CHG%", width: changePercentWidth, align: "right" },
    ] satisfies HolderColumn[] : []),
    // No stake on any row: HELD is left out, not a column of dashes; the footer says why.
    ...(showHeld ? [{ id: "percentHeld", label: "HELD", width: heldWidth, align: "right" }] satisfies HolderColumn[] : []),
    // One period for every holder is the footer's date, not a column.
    ...(showPeriod ? [{ id: "reportDate", label: "PERIOD", width: dateWidth, align: "right", omitWhenSame: true }] satisfies HolderColumn[] : []),
  ];
}

function sortValue(row: HolderRow, columnId: HolderColumnId): string | number | null {
  switch (columnId) {
    case "holder":
      return row.name;
    case "value":
      return row.value ?? null;
    case "shares":
      return row.shares ?? null;
    case "changeShares":
      return row.changeShares ?? null;
    case "changePercent":
      return row.changePercent ?? null;
    case "percentHeld":
      return resolveHolderOwnershipPercent(row) ?? null;
    case "reportDate":
      return row.reportDate ?? null;
  }
}

export function sortRows(rows: HolderRow[], preference: SortPreference): HolderRow[] {
  return [...rows].sort((left, right) => compareSortValues(
    sortValue(left, preference.columnId),
    sortValue(right, preference.columnId),
    preference.direction,
  ));
}
