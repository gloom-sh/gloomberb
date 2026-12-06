import { MISSING_VALUE } from "../../../../utils/format";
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
import { GpuModelQuery, GpuVariantChips } from "./board";
import { getCachedGpuEvents, loadGpuEvents } from "./client";
import { isAccessDenied } from "../../../../api-client/errors";
import { gpuBasisLabel, gpuChange, gpuEventDate, gpuEventSections, gpuPrice, gpuShortSource, gpuVariant } from "./model";
import { formatReaderClockLabel, parseInstant } from "../../../../utils/utc-time";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";

type ChangeRow = SectionedRow<GpuEvent>;
const rowKey = (row: ChangeRow) => row.key;
const availabilityMove = (event: GpuEvent) => `${event.oldAvailability ?? MISSING_VALUE} → ${event.newAvailability ?? MISSING_VALUE}`;

function changeColumns(width: number, allModels: boolean, availabilityWidth: number): DataTableColumn[] {
  const wide = width >= 140, medium = width >= 100;
  return [
    ...(allModels ? [{ id: "gpu", label: "GPU", width: 8, align: "left" as const }] : []),
    { id: "source", label: "Provider", width: wide ? 24 : 16, flexGrow: medium ? 0 : 1, align: "left" },
    ...(medium ? [{ id: "variant", label: "Variant", width: 13, align: "left" as const }] : []),
    { id: "basis", label: "Basis", width: wide ? 22 : 5, align: "left" },
    { id: "move", label: availabilityWidth ? "Old → new" : medium ? "$/GPU-hr" : "$/h", width: Math.max(availabilityWidth, medium ? 15 : 13), align: "right" },
    { id: "change", label: "Change", width: 9, align: "right" },
    { id: "kind", label: "Event", width: wide ? 18 : medium ? 15 : 10, flexGrow: medium ? 1 : 0, align: "left" },
  ];
}

/** Dated price moves, newest day first: provider, old to new, and the move as a chip coloured by its sign. */
export function GpuChanges({ models, model, setModel, reloadBoard, width, height, focused }: {
  models: readonly string[]; model: string; setModel: (value: string) => void; reloadBoard: () => void; width: number; height: number; focused: boolean;
}) {
  const colors = useThemeColors();
  const loader = useCallback((force: boolean) => loadGpuEvents(model || undefined, force), [model]);
  const resource = usePaneResource(loader, {
    focused,
    initialData: () => getCachedGpuEvents(model || undefined),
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
  const availabilityWidth = (events ?? []).reduce((size, event) => event.kind === "availability" ? Math.max(size, availabilityMove(event).length) : size, 0);
  const columns = changeColumns(width, !model, availabilityWidth);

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
      case "move": if (availability) return { text: availabilityMove(event), color: colors.text };
        return { text: `${gpuPrice(event.oldPrice)} → ${gpuPrice(event.newPrice)}`, value: event.newPrice,
        content: <Box flexDirection="row" justifyContent="flex-end" width={column.width} height={1} overflow="hidden">
          <Text fg={state.selected ? colors.selectedText : colors.textDim}>{`${gpuPrice(event.oldPrice)} → `}</Text>
          <Text fg={state.selected ? colors.selectedText : colors.textBright} attributes={TextAttributes.BOLD}>{gpuPrice(event.newPrice)}</Text>
        </Box> };
      case "change": {
        if (availability) return EMPTY_TABLE_CELL;
        const text = gpuChange(event.changePct);
        const tone = event.changePct > 0 ? "positive" : event.changePct < 0 ? "negative" : "neutral";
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
  return <DataTableView<ChangeRow> columns={columns} items={items} rootWidth={width} rootHeight={height} focused={focused}
    rootBefore={<GpuModelQuery models={models} model={model} setModel={setModel} width={width} />}
    status={resource.data ? undefined : { loading: resource.loading, error: resource.error, subject: "GPU price changes" }}
    selection={{ kind: "id", selectedId: selected && items.some((item) => item.key === selected) ? selected : firstId, getId: rowKey,
      onChange: (id) => setSelected(String(id)) }}
    isNavigable={isSectionedItemRow} renderSectionHeader={renderSectionedRowHeader}
    getItemKey={rowKey} onActivate={(row) => setSelected(row.key)} sortColumnId={null} sortDirection="desc"
    selectedTextOverridesCellColor renderCell={renderCell} emptyStateTitle={resource.data?.payload.access?.locked ? "Full change history is available with Pro." : "No price or availability changes recorded yet."} />;
}
