import { MISSING_VALUE, displayWidth } from "../../../../utils/format";
import { useCallback, useMemo } from "react";
import type { GpuBoardRow, GpuSettle } from "../../../../api-client/gpu";
import { isAccessDenied } from "../../../../api-client/errors";
import {
  Badge, buildSectionedRows, ChartTableHeader, DataTableView, EMPTY_TABLE_CELL, getTableWidth, isSectionedItemRow, QueryBar,
  renderSectionedRowHeader, type DataTableCell, type DataTableColumn, type QueryBarView, type SectionedRow,
} from "../../../../components";
import { PriceSparkline } from "../../../../components/price-sparkline/view";
import { useAsyncResource } from "../../../../public/react";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PricePoint } from "../../../../types/financials";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { getCachedGpuHistoryGroup, loadGpuHistoryGroup } from "./client";
import { GpuPriceLadder } from "./ladder";
import {
  GPU_SETTLE_SECTION, gpuAvailability, gpuBoardSections, gpuChange, gpuChangeColor, gpuChangesLocked, gpuChangeWindows, gpuHeadline, gpuPrice, gpuPriceLadder,
  gpuSettleRows, gpuShortSource, gpuSameDay, gpuSparklineSeries, gpuTime, gpuVariant, isGpuSettleRow, type GpuBoardItem, type GpuChangeKey,
} from "./model";
import { gpuTermText } from "./terms";
import { formatReaderClock, parseInstant } from "../../../../utils/utc-time";

type BoardRow = SectionedRow<GpuBoardItem>;
const rowKey = (row: BoardRow) => row.key;
const EMPTY_HISTORY = new Map<string, PricePoint[]>();
const CHANGE_LABELS: Record<GpuChangeKey, string> = { change1d: "1D", change7d: "7D", change30d: "30D" };
/** A line needs three observations; two are a step, not a trend. */
const MIN_TREND_POINTS = 3;

/** The GPU picker: the GPUs on the board, or on a free board every GPU, since each has its own free preview. */
export function GpuModelQuery({ models, model, setModel, width, allowAll = true, view }: {
  models: readonly string[]; model: string; setModel: (value: string) => void; width: number; allowAll?: boolean; view?: QueryBarView<any>;
}) {
  return <QueryBar width={width} view={view} filters={[{ id: "gpu", label: "GPU", value: model, ...(allowAll ? { defaultValue: "" } : {}),
    options: [...(allowAll ? [{ value: "", label: "All GPUs" }] : []), ...models.map((value) => ({ value, label: value }))], onChange: setModel }]} />;
}

/** The slot every form chip sits in, so the memory chips after it line up: the widest form (PCIe) as a chip. */
const FORM_SLOT_CELLS = 6;

/**
 * A name column set short for a table with every column takes the cells this table leaves over, up to what its
 * widest name needs and no further than `most`: a name is not cut beside an empty stretch. Columns that already
 * fill the pane stay as set.
 */
export function growGpuNameColumn(columns: DataTableColumn[], width: number, need: number, most: number, id = "source"): DataTableColumn[] {
  const name = columns.find((column) => column.id === id);
  if (!name) return columns;
  const grow = Math.min(width - getTableWidth(columns), need - name.width, most - name.width);
  return grow > 0 ? columns.map((column) => column === name ? { ...column, width: column.width + grow } : column) : columns;
}

/** Variant chips, the same in every GPU table: form factor and memory in two aligned slots. */
export function GpuVariantChips({ row, width, selected = false, plain = false }: {
  row: Pick<GpuBoardRow, "formFactor" | "memoryGb">; width: number; selected?: boolean;
  /**
   * Text in place of chips, as the terminal writes them. A narrow pane's column is twelve cells: the form slot,
   * a gap and a chip's padding leave `141GB` a letter short (`141GE`), and text reads whole in the same cells.
   */
  plain?: boolean;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const [form, memory] = [row.formFactor ?? "", row.memoryGb ? `${row.memoryGb}GB` : ""];
  if (!desktop || plain) return <Text fg={selected ? colors.selectedText : colors.textDim}>{`${form.padEnd(FORM_SLOT_CELLS - 1)} ${memory}`.trimEnd()}</Text>;
  return <Box flexDirection="row" gap={1} width={width} height={1} overflow="hidden">
    <Box width={FORM_SLOT_CELLS} flexShrink={0}>{form ? <Badge label={form} /> : null}</Box>
    {memory ? <Badge label={memory} /> : null}
  </Box>;
}

const dailyReads = (ids: string) => ids.split("\n").map((id) => ({ id, daily: true }));

/** Sparklines for the series `gpuSparklineSeries` picks, one bounded request each. */
function useHeadlineHistory(rows: readonly GpuBoardRow[], model: string): Map<string, PricePoint[]> {
  const ids = useMemo(() => gpuSparklineSeries(rows, model).join("\n"), [rows, model]);
  const loader = useCallback((force: boolean) => loadGpuHistoryGroup(dailyReads(ids), force), [ids]);
  const scope = useCloudDisplayScope();
  const resource = useAsyncResource(ids && scope ? loader : null, {
    initialData: () => getCachedGpuHistoryGroup(dailyReads(ids)), clearOnError: isAccessDenied, keepPreviousData: scope,
  });
  return useMemo(() => resource.data ? new Map(ids.split("\n").map((id, index) => {
    const points = (resource.data!.histories[index]?.payload.points ?? [])
      .filter((point) => `${point.source}:${point.skuKey}` === id)
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
      .map((point) => ({ date: new Date(point.observedAt), close: point.pricePerGpuHr }));
    return [id, points] as const;
  })) : EMPTY_HISTORY, [ids, resource.data]);
}

/** The name column on a pane 140 cells wide or more; a narrower one grows to it where the board leaves the cells. */
const WIDE_NAME_CELLS = 32;

function boardColumns(width: number, options: {
  windows: GpuChangeKey[]; trend: boolean; range: boolean; availability: boolean;
  /** What the widest name with its sample count needs. */
  nameCells: number;
}): DataTableColumn[] {
  const wide = width >= 140, medium = width >= 100;
  const changes: DataTableColumn[] = options.windows.length
    ? options.windows.map((key) => ({ id: key, label: CHANGE_LABELS[key], width: medium ? 7 : 6, align: "right" }))
    : [{ id: "unavailableChange", label: "Change", width: medium ? 7 : 6, align: "right" }];
  const columns: DataTableColumn[] = [
    { id: "source", label: "Provider", width: wide ? WIDE_NAME_CELLS : medium ? 24 : 16, flexGrow: medium ? 0 : 1, align: "left" },
    // A narrow pane writes the variant as text (`PCIe  141GB`), which is eleven cells at its widest.
    { id: "variant", label: "Variant", width: medium ? 13 : 11, align: "left" },
    { id: "price", label: "$/GPU-hr", width: medium ? 9 : 7, align: "right" },
    ...(options.range && medium ? [{ id: "range", label: "Range", width: 12, align: "right" as const }] : []),
    ...changes,
    ...(options.trend && medium ? [{ id: "trend", label: "Trend", width: wide ? 14 : 10, align: "left" as const }] : []),
    // On a wide pane the spare width opens before the time, not between the name and its price.
    ...(options.availability ? [{ id: "availability", label: medium ? "Availability" : "Avail", width: medium ? 14 : 9, flexGrow: medium ? 1 : 0, align: "left" as const }] : []),
    ...(medium ? [{ id: "asof", label: "Updated (UTC)", clockLabel: "Updated", width: 13, flexGrow: options.availability ? 0 : 1, align: "right" as const }] : []),
  ];
  // A narrow pane's name column already takes what is left (flexGrow).
  return medium ? growGpuNameColumn(columns, width, options.nameCells, WIDE_NAME_CELLS) : columns;
}

/** The name cell as wide as the column is drawn, which CSS may stretch past its set cells, with its first line on top. */
const NAME_CELL_STYLE = { width: "100%", minWidth: 0, alignContent: "flex-start" };

/** What follows a name: how many providers or offers a headline row's price is taken over, or what a reserved rate commits to. */
function sourceSample(row: GpuBoardRow): string {
  if (row.term) return gpuTermText(row);
  if (!gpuHeadline(row) || !row.stats) return "";
  const unit = row.providerClass === "aggregate" ? "provider" : "offer";
  return `${row.stats.n} ${unit}${row.stats.n === 1 ? "" : "s"}`;
}

/** What a settle row's name says of its price: a correction, a settle, or none for the day. */
function settleNote(settle: GpuSettle): string {
  return settle.kind === "correction" ? "corrected" : settle.status === "settled" && settle.pricePerGpuHr != null ? "settled" : "no settle";
}

export function GpuBoard({ rows, settles, models, asOf, model, setModel, selectedId, select, emptyTitle, width, height, focused, pending = false }: {
  rows: GpuBoardRow[]; settles?: readonly GpuSettle[]; models: readonly string[]; asOf: string | null; model: string; setModel: (value: string) => void; selectedId: string;
  /** Opening a settle row selects it: its history is the GPU pages', not the History tab's. */
  select: (row: GpuBoardItem, open?: boolean) => void;
  emptyTitle: string; width: number; height: number; focused: boolean;
  /** The picked GPU's free preview is still loading. */
  pending?: boolean;
}) {
  const colors = useThemeColors();
  const sections = useMemo(() => gpuBoardSections(rows, model), [rows, model]);
  // A GPU nobody quotes has no board to lead.
  const settleRows = useMemo(() => sections.length ? gpuSettleRows(settles, model) : [], [sections, settles, model]);
  const items = useMemo(() => buildSectionedRows<GpuBoardItem>([
    ...(settleRows.length ? [{ label: GPU_SETTLE_SECTION, items: settleRows }] : []),
    ...sections.map((section) => ({ label: section.label, items: section.rows })),
  ], (row) => row.id), [settleRows, sections]);
  const visible = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  const windows = useMemo(() => gpuChangeWindows([...visible, ...settleRows.map((row) => row.settle)]), [visible, settleRows]);
  const history = useHeadlineHistory(rows, model);
  const trend = [...history.values()].some((points) => points.length >= MIN_TREND_POINTS);
  const ladder = useMemo(() => model ? gpuPriceLadder(rows, model) : [], [rows, model]);
  const selectedSettle = settleRows.find((row) => row.id === selectedId) ?? null;
  // The widest settle row's model and note, so every settle row reads in one form.
  const settleNameCells = Math.max(0, ...settleRows.map((row) => displayWidth(`${row.settle.gpuModel} ${settleNote(row.settle)}`)));
  const selected = selectedSettle ? null : visible.find((row) => row.id === selectedId) ?? visible[0] ?? null;
  const medium = width >= 100;
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const nameCells = Math.max(0, "Gloom ".length + settleNameCells, ...visible.map((row) => {
    const sample = sourceSample(row);
    return displayWidth(gpuShortSource(row)) + (sample ? 2 + displayWidth(sample) : 0);
  }));
  const columns = boardColumns(width, {
    windows, trend, range: visible.some((row) => row.stats), availability: visible.some((row) => row.availability), nameCells,
  });
  // A free preview row's moves are Pro's; the cell says so, and the footer's upgrade hint unlocks them.
  const lockedCell: DataTableCell = { text: "Pro", value: null, color: colors.textDim };

  const renderCell = (item: BoardRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    if (!isSectionedItemRow(item)) return EMPTY_TABLE_CELL;
    const ink = state.selected ? colors.selectedText : undefined;
    if (isGpuSettleRow(item.item)) return settleCell(item.item.settle, column, ink);
    const row = item.item;
    const headline = gpuHeadline(row);
    switch (column.id) {
      case "source": {
        const name = gpuShortSource(row);
        const sample = medium ? sourceSample(row) : "";
        const nameText = <Text fg={ink ?? (headline ? colors.textBright : colors.text)} attributes={headline ? TextAttributes.BOLD : 0}
          wrapMode={sample ? "none" : undefined}>{name}</Text>;
        if (!sample) return { text: name, content: <Box flexDirection="row" height={1} overflow="hidden">{nameText}</Box> };
        // The sample is drawn whole or not at all: where the column has no room for it after the name it wraps
        // to a second line, which the one-line cell does not show. A count is never cut mid-word (`4 provic`).
        return { text: name, content: <Box flexDirection="row" flexWrap="wrap" height={1} overflow="hidden"
          {...(desktop ? { style: NAME_CELL_STYLE } : { width: column.width })}>
          {nameText}
          <Text fg={colors.textDim} wrapMode="none">{`  ${sample}`}</Text>
        </Box> };
      }
      case "variant": return { text: gpuVariant(row).join(" "), content: <GpuVariantChips row={row} width={column.width} selected={state.selected} plain={!medium} /> };
      case "price": return { text: gpuPrice(row.pricePerGpuHr), value: row.pricePerGpuHr, color: headline ? colors.textBright : colors.text,
        attributes: headline ? TextAttributes.BOLD : 0 };
      case "range": {
        const stats = row.stats;
        if (!stats) return { text: "" };
        const quartiles = stats.p25 !== undefined && stats.p75 !== undefined;
        if (!quartiles && stats.min === stats.max) return { text: "" };
        return { text: quartiles ? `${gpuPrice(stats.p25)}–${gpuPrice(stats.p75)}` : `${gpuPrice(stats.min)}–${gpuPrice(stats.max)}`, color: colors.textDim };
      }
      case "unavailableChange": return gpuChangesLocked(row) ? lockedCell : { text: MISSING_VALUE, value: null, color: colors.textMuted };
      case "change1d": case "change7d": case "change30d": {
        if (gpuChangesLocked(row)) return lockedCell;
        const value = row[column.id];
        return value == null ? { text: MISSING_VALUE, value: null, color: colors.textMuted } : { text: gpuChange(value), value, color: gpuChangeColor(value, colors) };
      }
      case "trend": {
        const points = history.get(row.id);
        return points && points.length >= MIN_TREND_POINTS
          ? { text: "", content: <PriceSparkline priceHistory={points} width={column.width} period="1M" /> }
          : { text: "" };
      }
      case "availability": {
        const availability = gpuAvailability(row.availability);
        if (!availability) return { text: "" };
        const tone = availability.tone === "positive" ? colors.positive : availability.tone === "warning" ? colors.warning : colors.textMuted;
        return { text: availability.label, content: <Box flexDirection="row" height={1} overflow="hidden">
          <Text fg={tone}>●</Text>
          {medium ? <Text fg={ink ?? (availability.tone === "muted" ? colors.textDim : colors.text)}>{` ${availability.label}`}</Text> : null}
        </Box> };
      }
      // The board's own day goes without saying; an older observation names its day.
      case "asof": return { text: row.stale ? "stale" : gpuSameDay(row.observedAt, asOf, row.provenance) ? formatReaderClock(parseInstant(row.observedAt)) : gpuTime(row.observedAt, true, row.provenance), value: row.observedAt,
        color: row.stale ? colors.warning : colors.textDim, keepColorWhenSelected: row.stale };
      default: return EMPTY_TABLE_CELL;
    }
  };

  /**
   * A settle draws as the board's lead rows do (bold name and price), on the
   * same columns: its moves are against earlier settles, and its time is the
   * settle time.
   */
  const settleCell = (settle: GpuSettle, column: DataTableColumn, ink: string | undefined): DataTableCell => {
    const settled = settle.status === "settled" && settle.pricePerGpuHr != null;
    switch (column.id) {
      case "source": {
        const full = `Gloom ${settle.gpuModel}`;
        const note = settleNote(settle);
        // The model says which settle the price is and never gives way; the section above already names
        // Gloom, so a narrow column drops that from every settle row first, and the note is cut after the model,
        // never wrapped under it.
        const name = "Gloom ".length + settleNameCells <= column.width ? full : settle.gpuModel;
        return { text: `${full} ${note}`, content: <Box flexDirection="row" height={1} overflow="hidden">
          <Text fg={ink ?? colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>{name}</Text>
          <Text fg={ink ?? colors.textDim} wrapMode="none" truncate flexShrink={1} minWidth={0}>{` ${note}`}</Text>
        </Box> };
      }
      case "variant": return { text: gpuVariant(settle).join(" "), content: <GpuVariantChips row={settle} width={column.width} selected={!!ink} plain={!medium} /> };
      case "price": return settled ? { text: gpuPrice(settle.pricePerGpuHr), value: settle.pricePerGpuHr, color: colors.textBright, attributes: TextAttributes.BOLD }
        : { text: MISSING_VALUE, value: null, color: colors.textMuted };
      case "unavailableChange": return { text: MISSING_VALUE, value: null, color: colors.textMuted };
      case "change1d": case "change7d": case "change30d": {
        const value = settle[column.id];
        return value == null ? { text: MISSING_VALUE, value: null, color: colors.textMuted } : { text: gpuChange(value), value, color: gpuChangeColor(value, colors) };
      }
      case "asof": return { text: gpuSameDay(settle.settleAt, asOf) ? formatReaderClock(parseInstant(settle.settleAt)) : gpuTime(settle.settleAt, true),
        value: settle.settleAt, color: colors.textDim };
      default: return EMPTY_TABLE_CELL;
    }
  };

  const query = <GpuModelQuery models={models} model={model} setModel={setModel} width={width} />;
  return <DataTableView<BoardRow> columns={columns} items={items} rootWidth={width} rootHeight={height} focused={focused}
    status={pending && !items.length ? { loading: true, subject: "GPU rental prices" } : undefined}
    rootBefore={ladder.length ? <ChartTableHeader width={width} height={height} tableRows={items.length} tableColumns={columns} query={query}
      chart={{ maxRows: ladder.length + 1, minRows: Math.min(3, ladder.length + 1), strip: null,
        render: (size) => <GpuPriceLadder rows={ladder} width={size.width} height={size.height}
          selected={selected && selected.gpuModel === model && selected.providerClass !== "aggregate" ? { basis: selected.basis, price: selected.pricePerGpuHr } : null} /> }} />
      : query}
    selection={{ kind: "id", selectedId: selectedSettle?.id ?? selected?.id ?? null, getId: rowKey,
      onChange: (_id, row) => { if (row && isSectionedItemRow(row)) select(row.item); } }}
    isNavigable={isSectionedItemRow} renderSectionHeader={renderSectionedRowHeader}
    getItemKey={rowKey} onActivate={(row) => { if (isSectionedItemRow(row)) select(row.item, !isGpuSettleRow(row.item)); }} sortColumnId={null} sortDirection="asc"
    selectedTextOverridesCellColor renderCell={renderCell} emptyStateTitle={emptyTitle} />;
}
