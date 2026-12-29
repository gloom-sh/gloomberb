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
import { useTableSort } from "../../../../components/data-table/table-pane";
import { cycleSortPreference } from "../../../../utils/sort-values";
import { useConnectionHealth, usePluginPaneState } from "../../../runtime";
import { useAppLanguage } from "../../../../i18n/react";
import { displayCell } from "../../../../i18n/scoped-display";
import {
  connectionKindLabel,
  connectionStatusLabel,
  connectionSocketLabel,
  connectionsHint,
  connectionsTemplate,
  connectionsText,
  localizeConnectionColumns,
} from "./display";
import { t, tf } from "../../../../i18n";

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

function ConnectionDetail({ source, width, now, language }: {
  source: ConnectionHealthState;
  width: number;
  now: number;
  language: ReturnType<typeof useAppLanguage>;
}) {
  const lineWidth = Math.max(24, width - 2);
  // The desktop's detail row cuts a long value where it ends, by CSS.
  const desktop = !!useUiCapabilities().nativePaneChrome;
  return (
    <ScrollBox scrollY focusable={false} flexGrow={1} paddingX={1}>
      <Box flexDirection="column" width={lineWidth}>
        <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Status", language)} value={connectionStatusLabel(source.status, language)} color={statusColor(source.status)} />
        <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Type", language)} value={connectionKindLabel(source.kind, language)} color={colors.textDim} />
        {source.socketState ? <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Socket", language)} value={connectionSocketLabel(source.socketState, language)} color={statusColor(source.status)} /> : null}
        {source.lastTransitionAt ? (
          <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Transition", language)} value={formatRelativeAge(source.lastTransitionAt, now)} color={colors.textMuted} />
        ) : null}
        <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Last request", language)} value={source.lastRequestAt ? formatRelativeAge(source.lastRequestAt, now) : connectionsText("never", language)} color={colors.textMuted} />
        <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Operation", language)} value={source.lastOperation ?? MISSING_VALUE} color={colors.textDim} />
        <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Latency", language)} value={formatLatency(source.lastLatencyMs)} color={colors.textMuted} />
        {source.currentDetail ? (
          <KeyValueRow labelWidth={16} emphasis={false} label={connectionsText("Detail", language)} value={desktop ? source.currentDetail : truncateToDisplayWidth(source.currentDetail, Math.max(8, lineWidth - 16))} color={source.status === "error" ? colors.negative : colors.textDim} />
        ) : null}
        {source.lastSuccess ? (
          <KeyValueRow labelWidth={16} emphasis={false}
            label={connectionsText("Last success", language)}
            value={`${formatRelativeAge(source.lastSuccess.at, now)} · ${formatLatency(source.lastSuccess.latencyMs)} · ${source.lastSuccess.operation}`}
            color={colors.positive}
          />
        ) : null}
        {source.lastError ? (
          <KeyValueRow labelWidth={16} emphasis={false}
            label={connectionsText("Last error", language)}
            value={`${formatRelativeAge(source.lastError.at, now)} · ${source.lastError.error ?? source.lastError.operation}`}
            color={colors.negative}
          />
        ) : null}
        {source.recentRequests.length > 0 ? (
          <>
            <Box height={1} />
            <SectionHeading title={connectionsText("Recent requests", language)} />
            {source.recentRequests.slice(0, 8).map((request, index) => (
              <Box key={`${request.at}:${index}`} height={1} flexDirection="row">
                <Box width={7}><Text fg={request.success ? colors.positive : colors.negative}>{connectionsText(request.success ? "ok" : "error", language)}</Text></Box>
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
  // The list of what the app is connected to: a connection lost is what it is open for, so it is said in the row.
  usePaneFooter("connections", () => ({
    info: [
      ...(issues > 0 ? [{ id: "issues", inWords: "act-now" as const,
        title: issues === 1 ? t("1 service has a connection problem.") : tf("{count} services have a connection problem.", { count: issues }),
        parts: [{ text: connectionsTemplate(issues === 1 ? "{count} issue" : "{count} issues", { count: issues }, language), tone: "warning" as const }] }] : []),
      ...(connecting > 0 ? [{ id: "connecting", parts: [{ text: connectionsTemplate("{count} connecting", { count: connecting }, language), tone: "muted" as const }] }] : []),
    ],
    hints: detailOpen ? [] : [{ id: "sort", key: "s", label: connectionsHint("Sort", "ort", language), onPress: cycleSort }],
  }), [connecting, cycleSort, detailOpen, issues, language]);

  const renderCell = useCallback((source: ConnectionHealthState, column: ConnectionColumn): DataTableCell => {
    if (column.id === "service") return { text: source.name, color: colors.text };
    if (column.id === "status") return { ...displayCell(connectionStatusLabel(source.status, "en"), connectionStatusLabel(source.status, language)), color: statusColor(source.status) };
    if (column.id === "request") return { text: source.lastOperation ?? MISSING_VALUE, color: colors.textDim };
    if (column.id === "latency") return { text: formatLatency(source.lastLatencyMs), color: source.status === "error" ? colors.negative : colors.textMuted };
    return { text: source.lastRequestAt ? formatRelativeAge(source.lastRequestAt, now) : MISSING_VALUE, color: colors.textMuted };
  }, [language, now]);
  const columns = useMemo(() => localizeConnectionColumns(columnsForWidth(width), language), [language, width]);

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <DataTableStackView<ConnectionHealthState, ConnectionColumn>
        focused={focused}
        detailOpen={detailOpen && !!selected}
        onBack={() => setDetailOpen(false)}
        detailTitle={selected?.name}
        detailContent={selected ? <ConnectionDetail source={selected} width={width} now={now} language={language} /> : <Box />}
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
        columns={columns}
        items={sources}
        {...sortProps}
        getItemKey={(source) => source.id}
        renderCell={renderCell}
        emptyContent={settled ? undefined : <PaneStatusBody loading loadingLabel={connectionsText("Waiting for services to register...", language)} />}
        emptyStateTitle={connectionsText("No connection activity yet.", language)}
        emptyStateHint={connectionsText("Sources appear when providers and services register.", language)}
      />
    </Box>
  );
}
