import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DataTableStackView, KeyValueRow, PaneStatusBody, SectionHeading, usePaneFooter, type DataTableCell,
  type DataTableColumn
} from "../../../../components";
import type {
  ConnectionHealthState,
  ConnectionHealthStatus,
} from "../../../../core/connection-health";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, ScrollBox, Text, useUiCapabilities } from "../../../../ui";
import { ClippedText } from "../../../../components/ui/display";
import { MISSING_VALUE, truncateToDisplayWidth } from "../../../../utils/format";
import { formatRelativeAge } from "../../../../utils/datetime-format";
import { translatedHintLabel } from "../../../../components/ui/key-hint-words";
import { useAppLanguage } from "../../../../i18n/react";
import { useTableSort } from "../../../../components/data-table/table-pane";
import { cycleSortPreference } from "../../../../utils/sort-values";
import { useConnectionHealth, usePluginPaneState } from "../../../runtime";

interface ConnectionColumn extends DataTableColumn {
  id: "service" | "status" | "request" | "latency" | "last";
}

const SORT_COLUMNS: ConnectionColumn["id"][] = ["status", "service", "request", "latency", "last"];

const STATUS_ORDER: Record<ConnectionHealthStatus, number> = {
  error: 0,
  disconnected: 1,
  connecting: 2,
  connected: 3,
  idle: 4,
};

function connectionKindLabel(kind: string): string {
  if (kind === "asset-data") return "Market data";
  if (kind === "news") return "News";
  if (kind === "api") return "Request";
  if (kind === "websocket") return "Live feed";
  if (kind === "capability") return "Plugin";
  return "Connection";
}

function statusLabel(status: ConnectionHealthStatus): string {
  if (status === "connected") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "disconnected") return "Disconnected";
  if (status === "error") return "Error";
  return "Idle";
}

function statusColor(status: ConnectionHealthStatus): string {
  if (status === "connected") return colors.positive;
  if (status === "connecting") return colors.warning;
  if (status === "disconnected" || status === "error") return colors.negative;
  return colors.textMuted;
}

function formatLatency(latencyMs: number | null): string {
  if (latencyMs == null) return MISSING_VALUE;
  return latencyMs < 1000 ? `${Math.round(latencyMs)}ms` : `${(latencyMs / 1000).toFixed(1)}s`;
}

function columnsForWidth(width: number): ConnectionColumn[] {
  // SERVICE takes the room left over; the kit spreads it, so the fixed columns
  // (and the gaps between them) always fit.
  const showRequest = width >= 72;
  return [
    { id: "service", label: "SERVICE", width: 16, align: "left", flexGrow: 1 },
    { id: "status", label: "STATUS", width: 13, align: "left" },
    ...(showRequest ? [{ id: "request", label: "REQUEST", width: 18, align: "left" } as ConnectionColumn] : []),
    { id: "latency", label: "LATENCY", width: 8, align: "right" },
    { id: "last", label: "LAST", width: 9, align: "right" },
  ];
}

function ConnectionDetail({ source, width, now }: { source: ConnectionHealthState; width: number; now: number }) {
  const lineWidth = Math.max(24, width - 2);
  // The desktop's detail row cuts a long value where it ends, by CSS.
  const desktop = !!useUiCapabilities().nativePaneChrome;
  return (
    <ScrollBox scrollY focusable={false} flexGrow={1} paddingX={1}>
      <Box flexDirection="column" width={lineWidth}>
        <KeyValueRow labelWidth={16} emphasis={false} label="Status" value={statusLabel(source.status)} color={statusColor(source.status)} />
        <KeyValueRow labelWidth={16} emphasis={false} label="Type" value={connectionKindLabel(source.kind)} color={colors.textDim} />
        {source.socketState ? <KeyValueRow labelWidth={16} emphasis={false} label="Socket" value={source.socketState} color={statusColor(source.status)} /> : null}
        {source.lastTransitionAt ? (
          <KeyValueRow labelWidth={16} emphasis={false} label="Transition" value={formatRelativeAge(source.lastTransitionAt, now)} color={colors.textMuted} />
        ) : null}
        <KeyValueRow labelWidth={16} emphasis={false} label="Last request" value={source.lastRequestAt ? formatRelativeAge(source.lastRequestAt, now) : "never"} color={colors.textMuted} />
        <KeyValueRow labelWidth={16} emphasis={false} label="Operation" value={source.lastOperation ?? MISSING_VALUE} color={colors.textDim} />
        <KeyValueRow labelWidth={16} emphasis={false} label="Latency" value={formatLatency(source.lastLatencyMs)} color={colors.textMuted} />
        {source.currentDetail ? (
          <KeyValueRow labelWidth={16} emphasis={false} label="Detail" value={desktop ? source.currentDetail : truncateToDisplayWidth(source.currentDetail, Math.max(8, lineWidth - 16))} color={source.status === "error" ? colors.negative : colors.textDim} />
        ) : null}
        {source.lastSuccess ? (
          <KeyValueRow labelWidth={16} emphasis={false}
            label="Last success"
            value={`${formatRelativeAge(source.lastSuccess.at, now)} · ${formatLatency(source.lastSuccess.latencyMs)} · ${source.lastSuccess.operation}`}
            color={colors.positive}
          />
        ) : null}
        {source.lastError ? (
          <KeyValueRow labelWidth={16} emphasis={false}
            label="Last error"
            value={`${formatRelativeAge(source.lastError.at, now)} · ${source.lastError.error ?? source.lastError.operation}`}
            color={colors.negative}
          />
        ) : null}
        {source.recentRequests.length > 0 ? (
          <>
            <Box height={1} />
            <SectionHeading title="Recent requests" />
            {source.recentRequests.slice(0, 8).map((request, index) => (
              <Box key={`${request.at}:${index}`} height={1} flexDirection="row">
                <Box width={7}><Text fg={request.success ? colors.positive : colors.negative}>{request.success ? "ok" : "error"}</Text></Box>
                <Box width={9}><Text fg={colors.textMuted}>{formatLatency(request.latencyMs)}</Text></Box>
                <Box width={10}><Text fg={colors.textMuted}>{formatRelativeAge(request.at, now)}</Text></Box>
                <ClippedText fg={colors.textDim} text={request.error ?? request.operation} width={Math.max(8, lineWidth - 26)} />
              </Box>
            ))}
          </>
        ) : null}
      </Box>
    </ScrollBox>
  );
}

export function ConnectionsPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const health = useConnectionHealth();
  const [snapshot, setSnapshot] = useState(() => health.getSnapshot());
  // Selection and the open source are pane state, so a reload or a shared
  // layout comes back to the same connection.
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedId", null);
  const [detailOpen, setDetailOpen] = usePluginPaneState("detailOpen", false);
  const { sort, setSort, sortProps } = useTableSort<{ columnId: ConnectionColumn["id"]; direction: "asc" | "desc" }>({
    columnId: "status",
    direction: "asc",
  });
  const [now, setNow] = useState(Date.now());
  // Sources register asynchronously at boot, so an empty first snapshot is a load,
  // not an answer.
  const [settled, setSettled] = useState(() => health.getSnapshot().sources.length > 0);

  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => setSettled(true), 2000);
    return () => clearTimeout(timer);
  }, [settled]);

  useEffect(() => health.subscribe(() => {
    setSnapshot(health.getSnapshot());
    setSettled(true);
  }), [health]);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
      setSnapshot(health.getSnapshot());
    }, 5000);
    return () => clearInterval(timer);
  }, [health]);

  const sources = useMemo(() => [...snapshot.sources].sort((left, right) => {
    let comparison = 0;
    if (sort.columnId === "status") comparison = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
    else if (sort.columnId === "service") comparison = left.name.localeCompare(right.name);
    else if (sort.columnId === "request") comparison = (left.lastOperation ?? "").localeCompare(right.lastOperation ?? "");
    else if (sort.columnId === "latency") comparison = (left.lastLatencyMs ?? Number.POSITIVE_INFINITY) - (right.lastLatencyMs ?? Number.POSITIVE_INFINITY);
    else comparison = (left.lastRequestAt ?? 0) - (right.lastRequestAt ?? 0);
    return (sort.direction === "asc" ? comparison : -comparison)
      || (left.priority ?? 1000) - (right.priority ?? 1000)
      || left.name.localeCompare(right.name);
  }), [snapshot, sort]);
  const selected = sources.find((source) => source.id === selectedId) ?? sources[0] ?? null;
  const issues = sources.filter((source) => source.status === "error" || source.status === "disconnected").length;
  const connecting = sources.filter((source) => source.status === "connecting").length;

  useEffect(() => {
    if (!selectedId && sources[0]) setSelectedId(sources[0].id);
    if (selectedId && !sources.some((source) => source.id === selectedId)) {
      setSelectedId(sources[0]?.id ?? null);
      setDetailOpen(false);
    }
  }, [selectedId, sources]);

  const cycleSort = useCallback(() => {
    setSort((current) => cycleSortPreference(SORT_COLUMNS, current, 1) as typeof current);
  }, [setSort]);

  // The [s]ort hint is the binding: plain s only, and gone while a detail is open.
  usePaneFooter("connections", () => ({
    info: [
      ...(issues > 0 ? [{ id: "issues", parts: [{ text: `${issues} issue${issues === 1 ? "" : "s"}`, tone: "warning" as const }] }] : []),
      ...(connecting > 0 ? [{ id: "connecting", parts: [{ text: `${connecting} connecting`, tone: "muted" as const }] }] : []),
    ],
    hints: detailOpen ? [] : [{
      id: "sort",
      key: "s",
      label: language === "zh-CN" ? translatedHintLabel("Sort", "ort") : "ort",
      onPress: cycleSort,
    }],
  }), [connecting, cycleSort, detailOpen, issues, language]);

  const renderCell = useCallback((source: ConnectionHealthState, column: ConnectionColumn): DataTableCell => {
    if (column.id === "service") return { text: source.name, color: colors.text };
    if (column.id === "status") return { text: statusLabel(source.status), color: statusColor(source.status) };
    if (column.id === "request") return { text: source.lastOperation ?? MISSING_VALUE, color: colors.textDim };
    if (column.id === "latency") return { text: formatLatency(source.lastLatencyMs), color: source.status === "error" ? colors.negative : colors.textMuted };
    return { text: source.lastRequestAt ? formatRelativeAge(source.lastRequestAt, now) : MISSING_VALUE, color: colors.textMuted };
  }, [now]);

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <DataTableStackView<ConnectionHealthState, ConnectionColumn>
        focused={focused}
        detailOpen={detailOpen && !!selected}
        onBack={() => setDetailOpen(false)}
        detailTitle={selected?.name}
        detailContent={selected ? <ConnectionDetail source={selected} width={width} now={now} /> : <Box />}
        rootWidth={width}
        rootHeight={height}
        selection={{
          kind: "id",
          selectedId: selected?.id ?? null,
          getId: (source) => source.id,
          onChange: (id) => setSelectedId(id),
        }}
        onActivate={(source) => {
          setSelectedId(source.id);
          setDetailOpen(true);
        }}
        columns={columnsForWidth(width)}
        items={sources}
        {...sortProps}
        getItemKey={(source) => source.id}
        renderCell={renderCell}
        emptyContent={settled ? undefined : <PaneStatusBody loading loadingLabel="Waiting for services to register..." />}
        emptyStateTitle="No connection activity yet."
        emptyStateHint="Sources appear when providers and services register."
      />
    </Box>
  );
}
