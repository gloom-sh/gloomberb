import type { DataTableCell, DataTableColumn, DataTableProps } from "../ui";
import { serializeCsv } from "../../utils/csv";
import { isoFromDayText } from "../../utils/day-format";
import { figureColumnCells } from "../ui/data-table/render-cell";
import { unfittedTableColumns } from "../ui/table-layout";
import {
  BLANK_DISPLAY as BLANK,
  DISPLAY_PLACEHOLDER as PLACEHOLDER,
  labelWithUnit,
  parseDisplayNumber,
  rowAndColumnUnits,
} from "../../utils/display-number";

function rawExportValue(value: NonNullable<DataTableCell["value"]> | null): unknown {
  if (value == null) return "";
  // 15 significant digits is what a spreadsheet keeps, and it drops float noise (0.0345 * 100).
  if (typeof value === "number") return Number.isFinite(value) ? Number(value.toPrecision(15)) : "";
  return value;
}

/** The unit a cell's `value` is in, where its text does not say it: a market cap in the base currency, a statement line's `CNY bn`. */
function cellValueUnit(cell: DataTableCell | undefined): string | undefined {
  return cell?.valueUnit ?? cell?.reportValueUnit;
}

/**
 * A right-aligned column whose cells all read as numbers in one unit exports
 * bare numbers and moves the unit into the header. Anything else exports what
 * the cell shows. A cell's own `value` wins over both.
 */
function exportColumn(column: DataTableColumn, cells: readonly DataTableCell[]): { label: string; values: unknown[] } {
  // Values in a unit their text leaves out (a market cap in the base currency) name it in the header, when they share one.
  const valueUnits = new Set(cells.flatMap((cell) => cell.value != null && cellValueUnit(cell) ? [cellValueUnit(cell)!] : []));
  const label = valueUnits.size === 1 ? labelWithUnit(column.label.trim(), [...valueUnits][0]!) : column.label.trim();
  // A day drawn day first (`21 Aug 2026`) with no value of its own still exports as ISO, as `report --csv` writes it.
  const shown = (cell: DataTableCell) => cell.value !== undefined
    ? rawExportValue(cell.value)
    : PLACEHOLDER.test(cell.text.trim()) ? "" : isoFromDayText(cell.text) ?? cell.text;
  if (column.align !== "right") return { label, values: cells.map(shown) };

  const parsed = cells.map((cell) => parseDisplayNumber(cell.text));
  const units = new Set(parsed.flatMap((entry) => entry && entry !== BLANK ? [entry.unit] : []));
  // One cell the parser cannot read, or two units, and the header cannot name the unit.
  if (parsed.includes(null) || units.size > 1) return { label, values: cells.map(shown) };
  return {
    label: labelWithUnit(label, [...units][0] ?? ""),
    values: cells.map((cell, index) => {
      if (cell.value !== undefined) return rawExportValue(cell.value);
      const entry = parsed[index]!;
      return entry === BLANK ? "" : entry.number;
    }),
  };
}

/** The as-of line leads the notes under the table, so a reader sees when the data is from first. */
function orderMetadata(rows: readonly (readonly unknown[])[]): readonly (readonly unknown[])[] {
  const isAsOf = (row: readonly unknown[]) => typeof row[0] === "string" && /^as of\b/i.test(row[0].trim());
  return [...rows.filter(isAsOf), ...rows.filter((row) => !isAsOf(row))];
}

/**
 * The unit each row's figures are in, where a column's figures are in units that differ by row (a statement's money,
 * per-share and percent lines): the one the row's figures in those columns share, empty where they do not share one.
 * Where each of those columns is in a currency of its own (a statement with a currency per column), the column's
 * header names it (`columns`, by column index) and the row's unit is the rest (`bn`, `per share`) (rowAndColumnUnits).
 * Null where every column's figures share one unit, which its header names. `--csv` of a rendered table writes the
 * same `currency_or_unit` (domRowUnits).
 */
function rowValueUnits(
  cells: readonly (readonly DataTableCell[])[],
  columns: readonly number[],
): { rows: string[]; columns: ReadonlyMap<number, string> } | null {
  const unitsOf = (list: readonly (DataTableCell | undefined)[]) => new Set(list.flatMap((cell) => cellValueUnit(cell) ? [cellValueUnit(cell)!] : []));
  const mixed = columns.filter((index) => unitsOf(cells.map((row) => row[index])).size > 1);
  if (mixed.length === 0) return null;
  const split = rowAndColumnUnits(cells.map((row) => mixed.map((index) => cellValueUnit(row[index]))));
  return {
    rows: split.rows.map((unit) => unit ?? ""),
    columns: new Map(mixed.flatMap((index, at) => split.columns[at] ? [[index, split.columns[at]!] as const] : [])),
  };
}

const ROW_UNIT_HEADER = "currency_or_unit";

export function createDataTableCsv<
  T,
  C extends DataTableColumn = DataTableColumn,
>({
  columns: fittedColumns,
  unfittedColumns,
  reportColumns,
  items,
  renderCell,
  renderSectionHeader,
  getExportMetadata,
  exportIdentity,
}: Pick<DataTableProps<T, C>, "unfittedColumns" | "reportColumns" | "items" | "renderCell" | "renderSectionHeader" | "getExportMetadata" | "exportIdentity"> & { columns: readonly C[] }): string {
  const tableColumns = unfittedColumns ?? unfittedTableColumns(fittedColumns);
  // The figures a report carries beside the drawn ones (each period's growth beside a statement's) export after them.
  const columns = reportColumns?.length ? [...tableColumns, ...reportColumns] : tableColumns;
  // A pane that exports a table it does not draw (all its columns) reads the figures as the table draws them.
  const cell = figureColumnCells(renderCell);
  const records = items.flatMap((item, index) => renderSectionHeader?.(item, index) ? [] : [{ item, index }]);
  const cells = records.map(({ item, index }) => columns.map((column) => cell(item, column, index, { selected: false })));
  // What each row is, after the table's own columns: its listing, unit, source and as-of, as `quote --csv` ends a row.
  const identity = exportIdentity
    ? records.map(({ item }) => exportIdentity.cells(item) ?? exportIdentity.headers.map(() => ""))
    : null;
  // A column drawn only as graphics (a bar, a sparkline) has no value to export.
  const exportedIndexes = columns.flatMap((_, index) => (
    cells.length && cells.every((row) => row[index]!.content != null && !row[index]!.text && row[index]!.value === undefined)
      ? []
      : [index]
  ));
  const exported = exportedIndexes.map((index) => exportColumn(columns[index]!, cells.map((row) => row[index]!)));
  // Bare numbers whose unit changes by row say it in a column of their own, unless the pane's identity already does.
  const rowUnits = exportIdentity?.headers.includes(ROW_UNIT_HEADER) ? null : rowValueUnits(cells, exportedIndexes);
  // A column in a currency of its own says it in its header, the row's unit the rest.
  const labels = exported.map((column, at) => {
    const currency = rowUnits?.columns.get(exportedIndexes[at]!);
    return currency ? labelWithUnit(column.label, currency) : column.label;
  });
  const metadata = orderMetadata(getExportMetadata?.() ?? []);
  // Notes go under the table after a blank row, so the first line stays the header.
  return serializeCsv([
    [...labels, ...rowUnits ? [ROW_UNIT_HEADER] : [], ...exportIdentity?.headers ?? []],
    ...cells.map((_, row) => [...exported.map((column) => column.values[row]), ...rowUnits ? [rowUnits.rows[row]] : [], ...identity?.[row] ?? []]),
    ...(metadata.length ? [[], ...metadata] : []),
  ], { excelCompatible: true });
}
