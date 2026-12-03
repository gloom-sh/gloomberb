import { useCallback, useMemo } from "react";
import type { CloudAltLocalNewsItem } from "../../../api-client/altdata";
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
import { loadAltLocalNews } from "./client";
import {
  LOCAL_NEWS_COLUMNS,
  LOCAL_NEWS_COUNTRY_OPTIONS,
  formatNewsDate,
  sortLocalNews,
  type LocalNewsSort,
} from "./model";

function renderCell(row: CloudAltLocalNewsItem, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell {
  const text =
    column.id === "publishedAt" ? formatNewsDate(row.publishedAt)
      : column.id === "country" ? row.country
      : column.id === "symbol" ? (row.symbol ?? "-")
      : column.id === "language" ? (row.language ?? "-")
      : row.title;
  if (state.selected) return { text, color: colors.selectedText };
  return {
    text,
    color: column.id === "publishedAt" || column.id === "country" || column.id === "language" || column.id === "symbol"
      ? colors.textMuted
      : colors.text,
  };
}

function ArticleDetail({ item, width, height }: { item: CloudAltLocalNewsItem; width: number; height: number }) {
  const { nativePaneChrome } = useUiCapabilities();
  const lineWidth = Math.max(1, width - 2);
  return (
    <Box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      <StatGrid
        width={width}
        items={[
          { id: "date", label: "Published", value: formatNewsDate(item.publishedAt) },
          { id: "market", label: "Market", value: item.country, detail: item.exchange ?? undefined },
          { id: "ticker", label: "Company", value: item.symbol ?? "-", detail: item.companyName ?? undefined },
          { id: "lang", label: "Language", value: item.language ?? "-" },
        ]}
      />
      <ScrollBox scrollY width={width} height={nativePaneChrome ? undefined : Math.max(1, height - 3)} flexGrow={1} flexBasis={0} minHeight={0} contentOptions={{ paddingX: 1 }}>
        <Box flexDirection="column" gap={1} width={lineWidth}>
          <Text fg={colors.text} wrapMode="word" wrapText>{item.title}</Text>
          {item.titleOriginal ? (
            <Text fg={colors.textMuted} wrapMode="word" wrapText>{item.titleOriginal}</Text>
          ) : null}
          {item.summary ? (
            <Text fg={colors.textMuted} wrapMode="word" wrapText>{item.summary}</Text>
          ) : null}
          {item.url ? (
            <Text fg={colors.borderFocused} wrapMode="word" wrapText>{item.url}</Text>
          ) : null}
        </Box>
      </ScrollBox>
    </Box>
  );
}

export function LocalNewsPane({ width, height, focused }: Pick<PaneProps, "width" | "height" | "focused">) {
  const { ticker } = usePaneTickerIdentity();
  const listing = listingIdentity(ticker?.metadata.ticker);
  const paneParams = usePaneInstance()?.params;
  const initialQuery = typeof paneParams?.query === "string" ? paneParams.query : "";
  const [query, setQuery] = usePluginPaneState<string>("local-news:query", initialQuery);
  const [country, setCountry] = usePluginPaneState<string>("local-news:country", "");
  const [sort, setSort] = usePluginPaneState<LocalNewsSort>("local-news:sort", { column: "publishedAt", direction: "desc" });
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("local-news:selected", null);
  const [openId, setOpenId] = usePluginPaneState<string | null>("local-news:open", null);

  const search = useQueryBarSearch();
  const trimmedQuery = query.trim();
  const loader = useCallback(
    (force: boolean) => loadAltLocalNews({
      ...(trimmedQuery ? { q: trimmedQuery } : listing?.symbol ? { symbol: listing.symbol } : {}),
      ...(country ? { country } : {}),
      limit: 80,
    }, force),
    [trimmedQuery, listing?.symbol, country],
  );
  const resource = useAsyncResource(loader);
  const data = resource.data?.payload ?? null;

  useAutoRefresh(resource.updatedAt, resource.load);
  useShortcut((event) => {
    if (!focused || search.active) return;
    if (isPlainKey(event, "r")) { event.preventDefault(); void resource.reload(); }
  });

  const filters = useMemo<QueryBarFilter[]>(() => [
    {
      id: "country",
      label: "Market",
      value: country,
      defaultValue: "",
      options: LOCAL_NEWS_COUNTRY_OPTIONS,
      onChange: (value: string) => { setCountry(value); setOpenId(null); },
    },
  ], [country, setCountry, setOpenId]);

  const accessFooter = useCloudAccessFooter({
    delayLabel: "preview",
    showDelayLabel: false,
    focused,
    degraded: (data?.locked ?? 0) > 0,
    segmentId: "local-news-access",
    placement: "local-news-footer",
  });

  usePaneNoticeFooter({
    registrationId: "local-news:notices",
    focused,
    notices: resource.data?.refreshError ? [resource.data.refreshError] : [],
  });

  const rows = useMemo(() => (data ? sortLocalNews(data.items, sort) : []), [data, sort]);
  const selectedIndex = Math.max(0, rows.findIndex((r) => r.id === selectedId));
  const openItem = rows.find((r) => r.id === openId) ?? null;
  const selectedItem = openItem ?? rows[selectedIndex] ?? null;

  usePaneStatusLinkFooter({
    registrationId: "local-news",
    focused,
    loading: resource.loading,
    error: resource.error,
    url: selectedItem?.url ?? null,
    showOpenHint: Boolean(selectedItem?.url),
    info: accessFooter.segment ? [accessFooter.segment] : [],
  });

  return (
    <Box flexDirection="column" width={width} height={height}>
      <QueryBar
        width={width}
        search={{
          value: query,
          onChange: (val) => { setQuery(val); setOpenId(null); },
          placeholder: ["Search Asian press headlines or tickers", "Search headlines"],
          focused,
          ...search.searchProps,
        }}
        filters={filters}
      />
      <PaneStatusBody
        loading={resource.loading && !data}
        error={!data ? resource.error : null}
        subject="local financial press"
        empty={!resource.loading && !resource.error && !!data && rows.length === 0}
        emptyTitle="No local financial press stories matched this filter."
      >
        {data ? (
          <DataTableStackView<CloudAltLocalNewsItem, DataTableColumn>
            focused={focused && !search.active}
            rootWidth={width}
            rootHeight={Math.max(4, height - 1)}
            emptyStateTitle="No stories."
            columns={LOCAL_NEWS_COLUMNS}
            items={rows}
            freezeFirstColumn
            getItemKey={(row) => row.id}
            renderCell={renderCell}
            resetScrollKey={`${trimmedQuery}:${listing?.symbol ?? ""}:${country}`}
            selection={{
              kind: "index",
              selectedIndex: rows.length ? selectedIndex : -1,
              onChange: (idx) => setSelectedId(rows[idx]?.id ?? null),
            }}
            onActivate={(row) => setOpenId(row.id)}
            detailOpen={Boolean(openItem)}
            onBack={() => setOpenId(null)}
            detailTitle={openItem?.title}
            detailContent={openItem ? <ArticleDetail item={openItem} width={width} height={Math.max(4, height - 3)} /> : null}
            sortColumnId={sort.column}
            sortDirection={sort.direction}
            onHeaderClick={(col) => setSort((cur) => ({
              column: col as LocalNewsSort["column"],
              direction: cur.column === col && cur.direction === "desc" ? "asc" : "desc",
            }))}
          />
        ) : null}
      </PaneStatusBody>
    </Box>
  );
}
