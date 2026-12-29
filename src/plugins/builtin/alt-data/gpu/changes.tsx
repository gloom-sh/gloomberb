import { MISSING_VALUE, displayWidth } from "../../../../utils/format";
import { useCallback, useMemo } from "react";
import type { GpuEvent } from "../../../../api-client/gpu";
import {
  Badge, buildSectionedRows, DataTableView, EMPTY_TABLE_CELL, isSectionedItemRow, renderSectionedRowHeader,
  usePaneNoticeFooter, usePaneStatusFooter, type DataTableCell, type DataTableColumn, type SectionedRow,
} from "../../../../components";
import { usePluginPaneState } from "../../../../public/react";
import { usePaneResource } from "../../shared/pane-resource";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import { GpuModelQuery, GpuVariantChips, growGpuNameColumn } from "./board";
import { getCachedGpuEvents, loadGpuEvents } from "./client";
import { isAccessDenied } from "../../../../api-client/errors";
import { gpuAvailability, gpuBasisLabel, gpuChange, gpuEventDate, gpuEventSections, gpuPrice, gpuShortSource, gpuVariant } from "./model";
import { formatReaderClockLabel, parseInstant } from "../../../../utils/utc-time";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";

/** What the tab lists. Capacity notes flip all day, so the price moves come first and apart. */
const VIEWS = [{ value: "price", label: "Prices" }, { value: "availability", label: "Availability" }, { value: "all", label: "All" }];
const viewKind = (view: string): GpuEvent["kind"] | undefined => view === "all" ? undefined : view === "availability" ? "availability" : "price";
const EMPTY_TITLES: Record<string, string> = { price: "No price changes recorded yet.", availability: "No availability changes recorded yet." };

type ChangeRow = SectionedRow<GpuEvent>;
const rowKey = (row: ChangeRow) => row.key;
const availabilityMove = (event: GpuEvent) => `${event.oldAvailability ?? MISSING_VALUE} → ${event.newAvailability ?? MISSING_VALUE}`;
/** A capacity note in the board's short words (`gpuAvailability`), without the word every offer note repeats. */
const shortAvailability = (text: string | null | undefined) => (gpuAvailability(text)?.label ?? MISSING_VALUE).replace(/\brentable /, "");
/**
 * An availability change for a pane too narrow for both notes in full (a phone, where the full text left the
 * column out): the board's short words, and a unit both sides share said once (`0 → 1 offers`, `low → medium`).
 */
function shortAvailabilityMove(event: Pick<GpuEvent, "oldAvailability" | "newAvailability">): string {
  const [from, to] = [shortAvailability(event.oldAvailability), shortAvailability(event.newAvailability)];
  const [count, unit] = [from.match(/^(\d+) (\D+)$/), to.match(/^\d+ (\D+)$/)];
  return count && unit && count[2] === unit[1] ? `${count[1]} → ${to}` : `${from} → ${to}`;
}

/** The provider column on a pane 140 cells wide or more; a narrower one grows to it where the table leaves the cells. */
const WIDE_NAME_CELLS = 24;
/** The GPU column as set, and the most it grows to where the table leaves the cells. */
const GPU_CELLS = 8;
const LONGEST_GPU_CELLS = 12;
/**
 * What a pane too narrow for every column leaves out first: how the change was recorded, then its basis, then
 * its size as a percent. Old to new, the change itself, is the last to go.
 */
const CHANGE_COLUMN_DROP_ORDER = ["kind", "basis", "change"];

function changeColumns(width: number, allModels: boolean, availabilityWidth: number, nameCells: number, gpuCells: number): DataTableColumn[] {
  const wide = width >= 140, medium = width >= 100;
  const columns: DataTableColumn[] = [
    ...(allModels ? [{ id: "gpu", label: "GPU", width: GPU_CELLS, align: "left" as const }] : []),
    // On a phone the provider gives way to ten cells before the change beside it is left out.
    { id: "source", label: "Provider", width: wide ? WIDE_NAME_CELLS : 16, flexGrow: medium ? 0 : 1, fitFloor: 10, align: "left" },
    ...(medium ? [{ id: "variant", label: "Variant", width: 13, align: "left" as const }] : []),
    { id: "basis", label: "Basis", width: wide ? 22 : 5, align: "left" },
    { id: "move", label: availabilityWidth ? "Old → new" : medium ? "$/GPU-hr" : "$/h", width: Math.max(availabilityWidth, medium ? 15 : 13), align: "right" },
    { id: "change", label: "Change", width: 9, align: "right" },
    { id: "kind", label: "Event", width: wide ? 18 : medium ? 15 : 10, flexGrow: medium ? 1 : 0, align: "left" },
  ];
  // A narrow pane's provider column already takes what is left (flexGrow).
  if (!medium) return columns;
  // The provider first, then the one GPU eight cells cut (`RTX PRO 6000`), each from the cells still left over.
  return growGpuNameColumn(growGpuNameColumn(columns, width, nameCells, WIDE_NAME_CELLS), width, gpuCells, LONGEST_GPU_CELLS, "gpu");
}

/** Dated price moves, newest day first: provider, old to new, and the move as a chip coloured by its sign. */
export function GpuChanges({ models, model, setModel, reloadBoard, width, height, focused }: {
  models: readonly string[]; model: string; setModel: (value: string) => void; reloadBoard: () => void; width: number; height: number; focused: boolean;
}) {
  const colors = useThemeColors();
  const [view, setView] = usePluginPaneState<string>("changesView", "price");
  const kind = viewKind(view);
  const loader = useCallback((force: boolean) => loadGpuEvents(model || undefined, force, kind), [model, kind]);
  const resource = usePaneResource(loader, {
    focused,
    initialData: () => getCachedGpuEvents(model || undefined, kind),
    clearOnError: isAccessDenied,
    refreshKey: { onReload: (reload) => { reloadBoard(); reload(); } },
  });
  const [selected, setSelected] = usePluginPaneState<string | null>("eventSelected", null);
  usePaneStatusFooter({ registrationId: "gpu:changes", loading: resource.loading, error: resource.error, stale: resource.data?.stale });
  usePaneNoticeFooter({ registrationId: "gpu:change-notices", focused, notices: resource.data?.refreshError ? [resource.data.refreshError] : [] });
  const events = resource.data?.payload.events;
  // Observed changes list under the reader's day, so a change of zone regroups them.
  const clockZone = useReaderClockZone();
  const items = useMemo(() => buildSectionedRows(gpuEventSections(events ?? []), (event) => event.id), [events, clockZone]);
  const firstId = items.find(isSectionedItemRow)?.key ?? null;
  const wide = width >= 140, medium = width >= 100;
  const availabilityText = (event: GpuEvent) => medium ? availabilityMove(event) : shortAvailabilityMove(event);
  const availabilityWidth = (events ?? []).reduce((size, event) => event.kind === "availability" ? Math.max(size, displayWidth(availabilityText(event))) : size, 0);
  const nameCells = (events ?? []).reduce((size, event) => Math.max(size, displayWidth(gpuShortSource(event))), 0);
  const gpuCells = (events ?? []).reduce((size, event) => Math.max(size, displayWidth(event.gpuModel)), 0);
  const columns = changeColumns(width, !model, availabilityWidth, nameCells, gpuCells);

  const renderCell = (row: ChangeRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    if (!isSectionedItemRow(row)) return EMPTY_TABLE_CELL;
    const event = row.item;
    const membership = event.kind === "membership";
    const availability = event.kind === "availability";
    switch (column.id) {
      case "gpu": return { text: event.gpuModel, color: colors.textBright };
      case "source": return { text: gpuShortSource(event), color: colors.text };
      case "variant": return { text: gpuVariant(event).join(" "), content: <GpuVariantChips row={event} width={column.width} selected={state.selected} /> };
      case "basis": return { text: gpuBasisLabel(event.basis, !wide), color: colors.textDim };
      // A narrow pane draws the short form as plain text, so a provider cut beside it reads on into its blank;
      // an export keeps the full notes.
      case "move": if (availability) return medium ? { text: availabilityMove(event), color: colors.text }
        : { text: shortAvailabilityMove(event), reportText: availabilityMove(event), color: colors.text };
        return { text: `${gpuPrice(event.oldPrice)} → ${gpuPrice(event.newPrice)}`, value: event.newPrice,
        content: <Box flexDirection="row" justifyContent="flex-end" width={column.width} height={1} overflow="hidden">
          <Text fg={state.selected ? colors.selectedText : colors.textDim}>{`${gpuPrice(event.oldPrice)} → `}</Text>
          <Text fg={state.selected ? colors.selectedText : colors.textBright} attributes={TextAttributes.BOLD}>{gpuPrice(event.newPrice)}</Text>
        </Box> };
      case "change": {
        if (availability) return EMPTY_TABLE_CELL;
        const text = gpuChange(event.changePct);
        const tone = event.changePct > 0 ? "marketUp" : event.changePct < 0 ? "marketDown" : "neutral";
        return { text, value: event.changePct, content: <Box flexDirection="row" justifyContent="flex-end" width={column.width} height={1}>
          <Badge label={text} tone={tone} />
        </Box> };
      }
      case "kind": {
        const at = gpuEventDate(event);
        const text = membership ? `Basket ${event.oldMembers?.length ?? 0} → ${event.newMembers?.length ?? 0}`
          : availability ? "Availability" : event.provenance === "archive" ? "Archived" : event.provenance === "official-history" ? "Published history" : event.origin === "published" ? medium ? "Published rate" : "Published" : `Observed ${formatReaderClockLabel(parseInstant(event.observedAt))}`;
        return { text, value: at, color: colors.textDim };
      }
      default: return EMPTY_TABLE_CELL;
    }
  };

  // A GPU picked from the filter loads under it; the filter stays.
  return <DataTableView<ChangeRow> columns={columns} columnDropOrder={CHANGE_COLUMN_DROP_ORDER} items={items} rootWidth={width} rootHeight={height} focused={focused}
    rootBefore={<GpuModelQuery models={models} model={model} setModel={setModel} width={width} view={{ value: view, options: VIEWS, onChange: setView, label: "Changes" }} />}
    status={resource.data ? undefined : { loading: resource.loading, error: resource.error, subject: "GPU price changes" }}
    selection={{ kind: "id", selectedId: selected && items.some((item) => item.key === selected) ? selected : firstId, getId: rowKey,
      onChange: (id) => setSelected(String(id)) }}
    isNavigable={isSectionedItemRow} renderSectionHeader={renderSectionedRowHeader}
    getItemKey={rowKey} onActivate={(row) => setSelected(row.key)} sortColumnId={null} sortDirection="desc"
    selectedTextOverridesCellColor renderCell={renderCell} emptyStateTitle={resource.data?.payload.access?.locked ? "Full change history is available with Pro." : EMPTY_TITLES[view] ?? "No price or availability changes recorded yet."} />;
}
