import { useCallback, useMemo, useState } from "react";
import type { CloudAltStoreBoardRow, CloudAltStoreBranch } from "../../../api-client/altdata";
import {
  DataTableStackView,
  PaneStatusBody,
  QueryBar,
  StatGrid,
  usePaneNoticeFooter,
  usePaneStatusLinkFooter,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
  type QueryBarFilter,
} from "../../../components";
import { useAsyncResource, useAutoRefresh, usePluginPaneState, useShortcut } from "../../../public/react";
import { usePaneInstance } from "../../../state/app/context";
import { usePaneTickerIdentity } from "../../../state/hooks/pane-ticker";
import { colors } from "../../../theme/colors";
import type { PaneProps } from "../../../types/plugin";
import { Box, ScrollBox, Text, useUiCapabilities } from "../../../ui";
import { isPlainKey } from "../../../utils/keyboard";
import { useCloudAccessFooter } from "../shared/cloud-upgrade";
import { listingIdentity } from "../shared/ticker-request";
import { loadAltStores } from "./client";
import {
  STORE_BOARD_COLUMNS,
  STORE_BRANCH_COLUMNS,
  STORE_COUNTRY_OPTIONS,
  boardTotals,
  formatRating,
  formatSignedDelta,
  formatStoreCount,
  sortStoreBoard,
  sortStoreBranches,
  type StoreBoardSort,
  type StoreBranchSort,
} from "./model";

function renderBoardCell(row: CloudAltStoreBoardRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell {
  const text =
    column.id === "entityName" ? row.entityName
      : column.id === "primarySymbol" ? (row.primarySymbol ?? "-")
      : column.id === "topCountry" ? (row.topCountry ?? "-")
      : column.id === "totalOpen" ? formatStoreCount(row.totalOpen)
      : column.id === "listedStoreCount" ? formatStoreCount(row.listedStoreCount)
      : column.id === "netChange30d" ? formatSignedDelta(row.netChange30d)
      : column.id === "avgRating" ? formatRating(row.avgRating)
      : formatStoreCount(row.totalReviews);
  if (state.selected) return { text, color: colors.selectedText };
  if (column.id === "netChange30d") {
    return { text, color: row.netChange30d > 0 ? colors.positive : row.netChange30d < 0 ? colors.negative : colors.textMuted };
  }
  return { text, color: column.id === "primarySymbol" || column.id === "topCountry" ? colors.textMuted : colors.text };
}

function renderBranchCell(row: CloudAltStoreBranch, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell {
  const text =
    column.id === "name" ? row.name
      : column.id === "country" ? row.country
      : column.id === "city" ? (row.city ?? "-")
      : column.id === "status" ? row.status
      : column.id === "rating" ? formatRating(row.rating)
      : column.id === "firstSeenDate" ? row.firstSeenDate
      : row.lastSeenDate;
  if (state.selected) return { text, color: colors.selectedText };
  if (column.id === "status") {
    return { text, color: row.status === "open" ? colors.positive : colors.negative };
  }
  return { text, color: column.id === "firstSeenDate" || column.id === "lastSeenDate" ? colors.textMuted : colors.text };
}

function BranchDetail({ branch, width, height }: { branch: CloudAltStoreBranch; width: number; height: number }) {
  const { nativePaneChrome } = useUiCapabilities();
  const lineWidth = Math.max(1, width - 2);
  return (
    <Box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      <StatGrid
        width={width}
        items={[
          { id: "status", label: "Status", value: branch.status },
          { id: "market", label: "Market", value: branch.country, detail: branch.city ?? undefined },
          { id: "rating", label: "Rating", value: formatRating(branch.rating), detail: branch.reviewCount ? `${formatStoreCount(branch.reviewCount)} reviews` : undefined },
          { id: "seen", label: "Observed", value: branch.lastSeenDate, detail: `since ${branch.firstSeenDate}` },
        ]}
      />
      <ScrollBox scrollY width={width} height={nativePaneChrome ? undefined : Math.max(1, height - 3)} flexGrow={1} flexBasis={0} minHeight={0} contentOptions={{ paddingX: 1 }}>
        <Box flexDirection="column" gap={1} width={lineWidth}>
          <Text fg={colors.text} wrapMode="word" wrapText>{branch.name}</Text>
          {branch.brand ? <Text fg={colors.textMuted} wrapMode="word" wrapText>{`Brand: ${branch.brand}`}</Text> : null}
          {branch.address ? <Text fg={colors.textMuted} wrapMode="word" wrapText>{`Address: ${branch.address}`}</Text> : null}
          {branch.lat != null && branch.lon != null ? (
            <Text fg={colors.textMuted} wrapMode="none">{`Coordinates: ${branch.lat.toFixed(5)}, ${branch.lon.toFixed(5)}`}</Text>
          ) : null}
        </Box>
      </ScrollBox>
    </Box>
  );
}

export function StoreFootprintsPane({ width, height, focused }: Pick<PaneProps, "width" | "height" | "focused">) {
  const { ticker } = usePaneTickerIdentity();
  const listing = listingIdentity(ticker?.metadata.ticker);
  const paneParams = usePaneInstance()?.params;
  const initialQuery = typeof paneParams?.query === "string" ? paneParams.query : "";
  const [query, setQuery] = usePluginPaneState<string>("stores:query", initialQuery);
  const [country, setCountry] = usePluginPaneState<string>("stores:country", "");
  const [drilledEntity, setDrilledEntity] = useState<string | null>(null);
  const [boardSort, setBoardSort] = usePluginPaneState<StoreBoardSort>("stores:boardSort", { column: "totalOpen", direction: "desc" });
  const [branchSort, setBranchSort] = usePluginPaneState<StoreBranchSort>("stores:branchSort", { column: "lastSeenDate", direction: "desc" });
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("stores:selected", null);
  const [openBranchId, setOpenBranchId] = usePluginPaneState<string | null>("stores:openBranch", null);

  const search = useQueryBarSearch();
  const activeTerm = drilledEntity ?? (query.trim() || listing?.symbol || "");
  const loader = useCallback(
    (force: boolean) => loadAltStores({
      ...(activeTerm ? { q: activeTerm } : {}),
      ...(country ? { country } : {}),
      limit: 100,
    }, force),
    [activeTerm, country],
  );
  const resource = useAsyncResource(loader);
  const data = resource.data?.payload ?? null;

  useAutoRefresh(resource.updatedAt, resource.load);
  useShortcut((event) => {
    if (!focused || search.active) return;
    if (isPlainKey(event, "r")) { event.preventDefault(); void resource.reload(); }
    if (isPlainKey(event, "b") && drilledEntity) { event.preventDefault(); setDrilledEntity(null); setOpenBranchId(null); }
  });

  const filters = useMemo<QueryBarFilter[]>(() => [
    {
      id: "country",
      label: "Market",
      value: country,
      defaultValue: "",
      options: STORE_COUNTRY_OPTIONS,
      onChange: (value: string) => { setCountry(value); setOpenBranchId(null); },
    },
  ], [country, setCountry, setOpenBranchId]);

  const accessFooter = useCloudAccessFooter({
    delayLabel: "preview",
    showDelayLabel: false,
    focused,
    degraded: (data?.locked ?? 0) > 0,
    segmentId: "stores-access",
    placement: "stores-footer",
  });

  usePaneNoticeFooter({
    registrationId: "stores:notices",
    focused,
    notices: resource.data?.refreshError ? [resource.data.refreshError] : [],
  });

  const sortedBoard = useMemo(() => (data?.mode === "board" ? sortStoreBoard(data.summaries, boardSort) : []), [data, boardSort]);
  const sortedBranches = useMemo(() => (data?.mode === "entity" ? sortStoreBranches(data.branches, branchSort) : []), [data, branchSort]);
  const openBranch = useMemo(() => sortedBranches.find((b) => b.id === openBranchId) ?? null, [sortedBranches, openBranchId]);
  const totals = useMemo(() => boardTotals(data), [data]);

  const mapUrl = openBranch?.lat != null && openBranch?.lon != null
    ? `https://www.openstreetmap.org/?mlat=${openBranch.lat}&mlon=${openBranch.lon}#map=16/${openBranch.lat}/${openBranch.lon}`
    : null;

  const todayUtc = new Date().toISOString().slice(0, 10);
  const asOfDay = data?.asOf?.slice(0, 10) ?? null;

  usePaneStatusLinkFooter({
    registrationId: "stores",
    focused,
    loading: resource.loading,
    error: resource.error,
    url: mapUrl,
    showOpenHint: Boolean(mapUrl),
    hints: drilledEntity ? [{ id: "stores-board", key: "b", label: "oard" }] : [],
    info: [
      ...(asOfDay && asOfDay !== todayUtc ? [{ id: "asof", parts: [{ text: `as of ${asOfDay}`, tone: "muted" as const }] }] : []),
      ...(accessFooter.segment ? [accessFooter.segment] : []),
    ],
  });

  const queryBar = (
    <QueryBar
      width={width}
      search={{
        value: query,
        onChange: (val) => { setQuery(val); setDrilledEntity(null); setOpenBranchId(null); },
        placeholder: ["Filter ticker or brand", "Brand or ticker"],
        focused,
        ...search.searchProps,
      }}
      filters={filters}
    />
  );

  if (data?.mode === "entity") {
    const fp = data.footprint;
    const selectedIndex = Math.max(0, sortedBranches.findIndex((b) => b.id === selectedId));
    return (
      <Box flexDirection="column" width={width} height={height}>
        {queryBar}
        <PaneStatusBody
          loading={resource.loading && !data}
          error={!data ? resource.error : null}
          subject="store footprints"
          empty={!resource.loading && !resource.error && !data.entity}
          emptyTitle="No store footprint tracked for this query."
        >
          <DataTableStackView<CloudAltStoreBranch, DataTableColumn>
            focused={focused && !search.active}
            rootWidth={width}
            rootHeight={Math.max(4, height - 1)}
            emptyStateTitle="No branches matched this filter."
            columns={STORE_BRANCH_COLUMNS}
            items={sortedBranches}
            freezeFirstColumn
            getItemKey={(row) => row.id}
            renderCell={renderBranchCell}
            resetScrollKey={`${activeTerm}:${country}`}
            selection={{
              kind: "index",
              selectedIndex: sortedBranches.length ? selectedIndex : -1,
              onChange: (idx) => setSelectedId(sortedBranches[idx]?.id ?? null),
            }}
            onActivate={(row) => setOpenBranchId(row.id)}
            detailOpen={Boolean(openBranch)}
            onBack={() => setOpenBranchId(null)}
            detailTitle={openBranch?.name}
            detailContent={openBranch ? <BranchDetail branch={openBranch} width={width} height={Math.max(4, height - 3)} /> : null}
            sortColumnId={branchSort.column}
            sortDirection={branchSort.direction}
            onHeaderClick={(col) => setBranchSort((cur) => ({
              column: col as StoreBranchSort["column"],
              direction: cur.column === col && cur.direction === "desc" ? "asc" : "desc",
            }))}
            rootBefore={fp ? (
              <StatGrid
                width={width}
                items={[
                  { id: "open", label: "Open stores", value: formatStoreCount(fp.totalOpen), detail: fp.listedStoreCount != null ? `${formatStoreCount(fp.listedStoreCount)} listed` : undefined },
                  { id: "net", label: "30D net", value: formatSignedDelta(fp.netChange30d), detail: `+${fp.opened30d} / -${fp.closed30d}` },
                  { id: "rating", label: "Avg rating", value: formatRating(fp.avgRating), detail: fp.totalReviews ? `${formatStoreCount(fp.totalReviews)} reviews` : undefined },
                  { id: "top", label: "Top markets", value: fp.byCountry.slice(0, 3).map((c) => `${c.country} ${formatStoreCount(c.count)}`).join(" · ") || "-" },
                ]}
              />
            ) : undefined}
          />
        </PaneStatusBody>
      </Box>
    );
  }

  const boardIndex = Math.max(0, sortedBoard.findIndex((r) => r.entitySlug === selectedId));
  return (
    <Box flexDirection="column" width={width} height={height}>
      {queryBar}
      <PaneStatusBody
        loading={resource.loading && !data}
        error={!data ? resource.error : null}
        subject="store footprints"
        empty={!resource.loading && !resource.error && !!data && sortedBoard.length === 0}
        emptyTitle="No store footprints match this market."
      >
        {data ? (
          <DataTableStackView<CloudAltStoreBoardRow, DataTableColumn>
            focused={focused && !search.active}
            rootWidth={width}
            rootHeight={Math.max(4, height - 1)}
            emptyStateTitle="No store footprints."
            columns={STORE_BOARD_COLUMNS}
            items={sortedBoard}
            freezeFirstColumn
            getItemKey={(row) => row.entitySlug}
            renderCell={renderBoardCell}
            resetScrollKey={`board:${country}`}
            selection={{
              kind: "index",
              selectedIndex: sortedBoard.length ? boardIndex : -1,
              onChange: (idx) => setSelectedId(sortedBoard[idx]?.entitySlug ?? null),
            }}
            onActivate={(row) => { setDrilledEntity(row.entitySlug); setOpenBranchId(null); }}
            detailOpen={false}
            onBack={() => undefined}
            detailContent={null}
            sortColumnId={boardSort.column}
            sortDirection={boardSort.direction}
            onHeaderClick={(col) => setBoardSort((cur) => ({
              column: col as StoreBoardSort["column"],
              direction: cur.column === col && cur.direction === "desc" ? "asc" : "desc",
            }))}
            rootBefore={totals ? (
              <StatGrid
                width={width}
                items={[
                  { id: "open", label: "Tracked stores", value: formatStoreCount(totals.open), detail: totals.listedCoverage ? `${formatStoreCount(totals.listed)} listed (${totals.listedCoverage}/${totals.brands})` : undefined },
                  { id: "net", label: "30D net", value: formatSignedDelta(totals.net30d), detail: `+${totals.opened30d} / -${totals.closed30d}` },
                  { id: "market", label: "Market", value: country || "Pan-Asia & Global" },
                ]}
              />
            ) : undefined}
          />
        ) : null}
      </PaneStatusBody>
    </Box>
  );
}
