import { tf, t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { ccassCell, ccassDay, ccassParticipantCell, ccassStockCell, ccassText, useCcassColumns } from "./ccass-display";
import { useCallback, useMemo, useRef, useState } from "react";
import { apiClient } from "../../../../api-client";
import {
  HK_CCASS_BUCKET_SHORT,
  type HkCcassBigChangeRow,
  type HkCcassConcentrationRow,
  type HkCcassMovesScope,
  type HkCcassParticipantHoldingRow,
  type HkCcassSouthboundRow,
} from "../../../../api-client/hk-ccass";
import {
  DataTableView,
  PaneStatusBody,
  QueryBar,
  usePagedRows,
  usePaneFooter,
  usePaneTabs,
  useTableLoadMore,
  type DataTableCell,
  type DataTableColumn,
  type QueryBarFilter,
} from "../../../../components";
import { handleRefreshKey, loadingErrorFooterInfo, usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { usePaneSettingValue, usePluginPaneState } from "../../../../public/react";
import { useAsyncResource } from "../../../../react/async-resource";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { MISSING_VALUE, formatCompact, formatNumber } from "../../../../utils/format";
import { usePluginAppActions } from "../../../runtime";
import { useCommandTab, useCommandValue } from "../../shared/command-tab";
import {
  CCASS_DEFAULT_MIN_MOVE,
  CCASS_MIN_MOVE_OPTIONS,
  ccassCodeFilter,
  ccassMoveId,
  ccassSettlementFreshness,
  createCcassMovesLoader,
  isCcassMinMove,
  readLatestCcassSession,
  type CcassMinMove,
} from "./ccass-moves";

export const CCASS_MARKET_PANE_ID = "ccass-market";
export const CCASS_MARKET_TEMPLATE_ID = "ccass-market-pane";

type MarketTab = "changes" | "deposits" | "concentration" | "southbound" | "broker";
const MARKET_TABS: Array<{ label: string; value: MarketTab }> = [
  { label: "Big Changes", value: "changes" },
  { label: "Deposits", value: "deposits" },
  { label: "Concentration", value: "concentration" },
  { label: "Southbound", value: "southbound" },
  { label: "Broker", value: "broker" },
];
const TAB_IDS: readonly MarketTab[] = ["changes", "deposits", "concentration", "southbound", "broker"];

/** Which sessions Big Changes and Deposits show: the latest verified one, or every one on record. */
type SessionChoice = "latest" | "history";

const fmtPct = (v: number | null | undefined) => (v == null ? MISSING_VALUE : `${formatNumber(v, 2)}%`);
const fmtSignedPct = (v: number | null | undefined) =>
  v == null ? MISSING_VALUE : `${v > 0 ? "+" : ""}${formatNumber(v, 2)}%`;
const fmtSignedCompact = (v: number | null | undefined) =>
  v == null ? MISSING_VALUE : v === 0 ? "0" : `${v > 0 ? "+" : "-"}${formatCompact(Math.abs(v))}`;
const signColor = (v: number | null | undefined) =>
  v == null || v === 0 ? colors.textDim : v > 0 ? colors.marketUp : colors.marketDown;

export function CcassMarketPane({ width, height, focused }: Pick<PaneProps, "width" | "height" | "focused">) {
  const { nativePaneChrome } = useUiCapabilities();
  const language = useAppLanguage();
  const { createPaneFromTemplate } = usePluginAppActions();
  const [activeTab, setActiveTab] = useCommandTab<MarketTab>(
    CCASS_MARKET_PANE_ID,
    "ccassMarket:tab",
    TAB_IDS,
    "changes",
  );
  const [brokerId, setBrokerId] = useCommandValue<string>(
    CCASS_MARKET_PANE_ID,
    "ccassMarket:partId",
    (params) => params.partId?.trim().toUpperCase() || null,
    "B01955",
  );
  const [brokerDraft, setBrokerDraft] = useState(brokerId);
  const [brokerInputActive, setBrokerInputActive] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const openStockCcass = useCallback((symbol: string) => {
    createPaneFromTemplate("ccass-pane", { symbol });
  }, [createPaneFromTemplate]);

  const movesTab = activeTab === "changes" || activeTab === "deposits";
  // Every session on record is read only when asked for, here or with `fn CCASSM --all-history`:
  // the pane opens on the latest verified session and does not keep the choice.
  const [allHistorySetting] = usePaneSettingValue<unknown>("allHistory", false);
  const [sessionChoice, setSessionChoice] = useState<SessionChoice>(() => allHistorySetting === true ? "history" : "latest");
  const [storedMinMove, setMinMove] = usePluginPaneState<CcassMinMove>("ccassMarket:minPct", CCASS_DEFAULT_MIN_MOVE);
  const minMove = isCcassMinMove(storedMinMove) ? storedMinMove : CCASS_DEFAULT_MIN_MOVE;
  const [code, setCode] = usePluginPaneState<string | null>("ccassMarket:code", null);
  const [codeDraft, setCodeDraft] = useState(code ?? "");
  const [codeInputActive, setCodeInputActive] = useState(false);

  // The latest verified session is read when the moves are first shown, then kept while the pane is open:
  // the other tab, a filter or another page never moves it. `r` reads it again.
  const [sessionWanted, setSessionWanted] = useState(false);
  if (!sessionWanted && movesTab && sessionChoice === "latest") setSessionWanted(true);
  const loadSession = useCallback(() => readLatestCcassSession(apiClient), []);
  const sessionRes = useAsyncResource(sessionWanted ? loadSession : null);
  const sessionDate = sessionRes.data?.date ?? null;
  // A session's date, "history", or null while there is no session to ask for.
  const scopeKey = sessionChoice === "history" ? "history" : sessionDate;
  const depositsOnly = activeTab === "deposits";
  const loadMoves = useMemo(() => {
    if (!movesTab || !scopeKey) return null;
    const scope: HkCcassMovesScope = scopeKey === "history" ? "history" : { date: scopeKey };
    return createCcassMovesLoader(apiClient, scope, { depositsOnly, minMove, code });
  }, [movesTab, scopeKey, depositsOnly, minMove, code]);
  const moves = usePagedRows(loadMoves, { getId: ccassMoveId });
  const movesScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loadMoreMoves = useTableLoadMore(movesScrollRef, moves.hasMore, moves.loadMore);
  const { reload: reloadSession } = sessionRes;
  const { reload: reloadMovesPage } = moves;
  const reloadMoves = useCallback(() => {
    if (sessionChoice === "latest") reloadSession();
    reloadMovesPage();
  }, [reloadMovesPage, reloadSession, sessionChoice]);

  const loadConcentration = useCallback(
    () => apiClient.getHkCcassConcentration({ sortBy: "top10", limit: 150 }),
    [],
  );
  const loadSouthbound = useCallback(
    () => apiClient.getHkCcassSouthbound({ sortBy: "pct", limit: 150 }),
    [],
  );
  const loadBroker = useCallback(
    () => apiClient.getHkCcassParticipant(brokerId || "B01955", { sortBy: "pct", limit: 150 }),
    [brokerId],
  );

  const concRes = useAsyncResource(activeTab === "concentration" ? loadConcentration : null);
  const sbRes = useAsyncResource(activeTab === "southbound" ? loadSouthbound : null);
  const brokerRes = useAsyncResource(activeTab === "broker" ? loadBroker : null);

  const activeRes =
    activeTab === "concentration"
      ? concRes
      : activeTab === "southbound"
        ? sbRes
        : brokerRes;

  // What the body and the footer say. The moves fail as unavailable, never as an empty list or
  // another session's: no session to ask for is a failure too, unless none is on record yet.
  const latestScope = sessionChoice === "latest";
  const movesShown = moves.rows.length > 0;
  const noSessionOnRecord = latestScope && !!sessionRes.data && sessionDate === null;
  const body = movesTab
    ? latestScope && !sessionRes.data
      ? { loading: !sessionRes.error, error: sessionRes.error }
      : { loading: moves.loading && !movesShown, error: movesShown ? null : moves.error?.message ?? null }
    : { loading: activeRes.loading && !activeRes.data, error: activeRes.data ? null : activeRes.error };
  const footerLoading = movesTab ? (latestScope && sessionRes.loading) || moves.loading : activeRes.loading;
  const footerError = movesTab
    ? (latestScope && sessionRes.data ? sessionRes.error : null) ?? (movesShown ? moves.error?.message ?? null : null)
    : activeRes.data ? activeRes.error : null;
  const loadingMore = movesTab && moves.loadingMore;
  const moreFailed = movesTab && !!moves.moreError && !moves.loadingMore;

  const { strip: tabStrip } = usePaneTabs({
    tabs: MARKET_TABS.map(({ label, value }) => ({ label: ccassText(label), value })),
    activeValue: activeTab,
    onSelect: (value) => setActiveTab(value as MarketTab),
    focused: focused && !brokerInputActive && !codeInputActive,
    compact: true,
    variant: "bare",
    queryBarWidth: width,
  });

  // The settlement day the tab's holdings are of; Big Changes over every session has none.
  const settledOn = movesTab
    ? sessionChoice === "latest" ? sessionDate : null
    : activeTab === "concentration" ? concRes.data?.latestDate ?? null
      : activeTab === "southbound" ? sbRes.data?.latestDate ?? null
        : brokerRes.data?.asOfDate ?? null;
  const settlement = ccassSettlementFreshness(settledOn);
  useRemoteUiNode(settlement ? { role: "report-freshness", label: "CCASS settlement", getMetadata: () => ({ ...settlement }) } : null);

  usePaneFooter("ccass-market", () => ({
    info: [
      {
        id: "ccass-market-info",
        parts: [{
          text: activeTab === "broker" && brokerRes.data
            ? [`${brokerRes.data.participant.partId} ${brokerRes.data.participant.name}`, tf("{count} positions", { count: brokerRes.data.participant.positionsCount }),
              settledOn ? `CCASS ${settledOn}` : null].filter(Boolean).join(" · ")
            : [settledOn ? `HKEX CCASS ${settledOn}` : "HKEX CCASS", ccassText("Historical archive: Webb-site (CC BY 4.0)")].join(" · "),
          tone: "muted" as const,
        }],
      },
      ...loadingErrorFooterInfo(footerLoading, footerError),
      ...(loadingMore ? [{ id: "loading-more", progress: true, parts: [{ text: ccassText("loading more"), tone: "muted" as const }] }] : []),
      // The rows loaded stay; scrolling to the end asks for the page again.
      ...(moreFailed ? [{ id: "more-error", notice: t("More moves could not be loaded."), parts: [{ text: ccassText("More moves did not load"), tone: "warning" as const }] }] : []),
    ],
    hints: [{ id: "open", key: "Enter", label: ccassText("open CCASS") }],
  }), [activeTab, brokerRes.data, footerError, footerLoading, language, loadingMore, moreFailed, settledOn]);

  const sessionDay = sessionDate ? ccassDay(sessionDate).text : null;
  const filtered = minMove !== CCASS_DEFAULT_MIN_MOVE || code !== null;
  const movesEmptyTitle = filtered
    ? depositsOnly ? ccassText("No deposits match these filters.") : ccassText("No moves match these filters.")
    : sessionChoice === "history" || !sessionDay
      ? depositsOnly ? ccassText("No pre-placement deposits recorded.") : ccassText("No CCASS big changes recorded.")
      : depositsOnly ? tf("No pre-placement deposits on {date}.", { date: sessionDay }) : tf("No CCASS big changes on {date}.", { date: sessionDay });
  const movesFilters: QueryBarFilter[] = [
    {
      id: "session",
      label: ccassText("Session"),
      inline: true,
      value: sessionChoice,
      options: [
        { value: "latest", label: sessionDay ?? ccassText("Latest") },
        { value: "history", label: ccassText("All history") },
      ],
      onChange: (next: SessionChoice) => setSessionChoice(next),
    },
    {
      id: "minPct",
      label: ccassText("Move"),
      inline: true,
      value: minMove,
      defaultValue: CCASS_DEFAULT_MIN_MOVE,
      options: CCASS_MIN_MOVE_OPTIONS,
      onChange: (next: CcassMinMove) => setMinMove(next),
    },
    {
      id: "code",
      kind: "text",
      label: ccassText("Code"),
      value: codeDraft,
      placeholder: "0700",
      width: 8,
      focused,
      active: codeInputActive,
      onActiveChange: setCodeInputActive,
      onChange: (next) => {
        setCodeDraft(next);
        // Clearing the field (or its reset) shows every stock again at once.
        if (!next.trim()) setCode(null);
      },
      onSubmit: (next) => setCode(ccassCodeFilter(next)),
    },
  ];

  const changeColumns: DataTableColumn[] = useMemo(() => {
    const fixed = 11 + 9 + 9 + 8 + 10;
    const stockW = Math.max(14, Math.floor((width - 8 - fixed) * 0.42));
    const partW = Math.max(16, width - 8 - fixed - stockW);
    return [
      { id: "date", label: "DATE", width: 11, align: "left", omitWhenSame: true },
      { id: "symbol", label: "CODE", width: 9, align: "left" },
      { id: "stock", label: "STOCK", width: stockW, align: "left" },
      { id: "participant", label: "PARTICIPANT", width: partW, align: "left" },
      { id: "type", label: "TYPE", width: 9, align: "left" },
      { id: "deltaPct", label: "CHG%", width: 8, align: "right" },
      { id: "deltaShares", label: "SHARES Δ", width: 10, align: "right" },
    ];
  }, [width]);

  const concColumns: DataTableColumn[] = useMemo(() => {
    const fixed = 9 + 8 + 8 + 9 + 8 + 8 + 6;
    const stockW = Math.max(18, width - 8 - fixed);
    return [
      { id: "symbol", label: "CODE", width: 9, align: "left" },
      { id: "stock", label: "STOCK", width: stockW, align: "left" },
      { id: "top10Pct", label: "TOP10%", width: 8, align: "right" },
      { id: "top5Pct", label: "TOP5%", width: 8, align: "right" },
      { id: "top10Non", label: "+NON-CC", width: 9, align: "right" },
      { id: "ccassPct", label: "CCASS%", width: 8, align: "right" },
      { id: "sbPct", label: "SB%", width: 8, align: "right" },
      { id: "parts", label: "PARTS", width: 6, align: "right" },
    ];
  }, [width]);

  const sbColumns: DataTableColumn[] = useMemo(() => {
    const fixed = 9 + 9 + 9 + 10 + 10 + 8;
    const stockW = Math.max(18, width - 8 - fixed);
    return [
      { id: "symbol", label: "CODE", width: 9, align: "left" },
      { id: "stock", label: "STOCK", width: stockW, align: "left" },
      { id: "sbPct", label: "SB%", width: 9, align: "right" },
      { id: "deltaPct", label: "1D%", width: 9, align: "right" },
      { id: "deltaShares", label: "1D SH", width: 10, align: "right" },
      { id: "shares", label: "SB SH", width: 10, align: "right" },
      { id: "ccassPct", label: "CCASS%", width: 8, align: "right" },
    ];
  }, [width]);

  const brokerColumns: DataTableColumn[] = useMemo(() => {
    const fixed = 9 + 8 + 10 + 10 + 8 + 11;
    const stockW = Math.max(18, width - 8 - fixed);
    return [
      { id: "symbol", label: "CODE", width: 9, align: "left" },
      { id: "stock", label: "STOCK", width: stockW, align: "left" },
      { id: "pct", label: "HELD%", width: 8, align: "right" },
      { id: "shares", label: "SHARES", width: 10, align: "right" },
      { id: "deltaShares", label: "1D SH", width: 10, align: "right" },
      { id: "deltaPct", label: "1D%", width: 8, align: "right" },
      { id: "changed", label: "CHANGED", width: 11, align: "right" },
    ];
  }, [width]);

  type MarketRow = HkCcassBigChangeRow | HkCcassConcentrationRow | HkCcassSouthboundRow | HkCcassParticipantHoldingRow;
  const tableConfig: {
    focused: boolean;
    items: readonly MarketRow[];
    columns: DataTableColumn[];
    getId: (row: MarketRow) => string;
    resetScrollKey: string;
    onReload: () => void;
    emptyStateTitle: string;
    renderCell: (row: MarketRow, col: DataTableColumn) => DataTableCell;
  } = movesTab
    ? {
      focused: focused && !codeInputActive,
      items: moves.rows,
      columns: changeColumns,
      getId: (row) => ccassMoveId(row as HkCcassBigChangeRow),
      resetScrollKey: `${activeTab}:${scopeKey}:${minMove}:${code ?? ""}`,
      onReload: reloadMoves,
      emptyStateTitle: movesEmptyTitle,
      renderCell: (row, col) => {
        const r = row as HkCcassBigChangeRow;
        switch (col.id) {
          case "date": return { ...ccassDay(r.date), color: colors.textDim };
          case "participant":
            return { ...ccassParticipantCell(r.participantName, r.ccassId), color: colors.textMuted };
          case "type": return {
            ...ccassCell(r.isDeposit ? "DEPOSIT" : r.isWithdrawal ? "WITHDRAW" : "TRANSFER"),
            color: r.isDeposit ? colors.warning : r.isWithdrawal ? colors.borderFocused : colors.textDim,
          };
          case "deltaPct": return { text: fmtSignedPct(r.deltaPct), color: signColor(r.deltaPct) };
          case "deltaShares": return { text: fmtSignedCompact(r.deltaShares), color: signColor(r.deltaShares) };
          default: return { text: MISSING_VALUE };
        }
      },
    }
    : activeTab === "concentration"
      ? {
        focused,
        items: concRes.data?.rows ?? [],
        columns: concColumns,
        getId: (row) => row.code,
        resetScrollKey: "concentration",
        onReload: concRes.reload,
        emptyStateTitle: ccassText("No concentration rankings available."),
        renderCell: (row, col) => {
          const r = row as HkCcassConcentrationRow;
          switch (col.id) {
            case "top10Pct": return { text: fmtPct(r.top10Pct), color: colors.textBright };
            case "top5Pct": return { text: fmtPct(r.top5Pct), color: colors.text };
            case "top10Non": return { text: fmtPct(r.top10PlusNonCcassPct), color: colors.textMuted };
            case "ccassPct": return { text: fmtPct(r.ccassPct), color: colors.textDim };
            case "sbPct": return { text: fmtPct(r.southboundPct), color: colors.textMuted };
            case "parts": return { text: String(r.participants), color: colors.textDim };
            default: return { text: MISSING_VALUE };
          }
        },
      }
      : activeTab === "southbound"
        ? {
          focused,
          items: sbRes.data?.rows ?? [],
          columns: sbColumns,
          getId: (row) => row.code,
          resetScrollKey: "southbound",
          onReload: sbRes.reload,
          emptyStateTitle: ccassText("No Southbound holdings available."),
          renderCell: (row, col) => {
            const r = row as HkCcassSouthboundRow;
            switch (col.id) {
              case "sbPct": return { text: fmtPct(r.southboundPct), color: colors.textBright };
              case "deltaPct": return { text: fmtSignedPct(r.deltaPct), color: signColor(r.deltaPct) };
              case "deltaShares": return { text: fmtSignedCompact(r.deltaShares), color: signColor(r.deltaShares) };
              case "shares": return { text: formatCompact(r.southboundShares), color: colors.text };
              case "ccassPct": return { text: fmtPct(r.ccassPct), color: colors.textDim };
              default: return { text: MISSING_VALUE };
            }
          },
        }
        : {
          focused: focused && !brokerInputActive,
          items: brokerRes.data?.holdings ?? [],
          columns: brokerColumns,
          getId: (row) => row.code,
          resetScrollKey: `broker:${brokerId}`,
          onReload: brokerRes.reload,
          emptyStateTitle: tf("No CCASS positions found for {id}.", { id: brokerId }),
          renderCell: (row, col) => {
            const r = row as HkCcassParticipantHoldingRow;
            switch (col.id) {
              case "pct": return { text: fmtPct(r.pct), color: colors.textBright };
              case "shares": return { text: formatCompact(r.shares), color: colors.text };
              case "deltaShares": return { text: fmtSignedCompact(r.deltaShares), color: signColor(r.deltaShares) };
              case "deltaPct": return { text: fmtSignedPct(r.deltaPct), color: signColor(r.deltaPct) };
              case "changed": return { ...ccassDay(r.lastChanged), color: colors.textDim };
              default: return { text: MISSING_VALUE };
            }
          },
        };
  const columns = useCcassColumns(tableConfig.columns, width);
  // `r` asks again from a failed or empty state too, where no table is mounted to take it.
  usePaneRefreshKey(tableConfig.onReload, { focused, enabled: !brokerInputActive && !codeInputActive });

  return (
    <Box flexDirection="column" width={width} height={height}>
      {nativePaneChrome ? tabStrip : tabStrip && <Box height={1} paddingX={1}>{tabStrip}</Box>}

      {activeTab === "broker" ? (
        <QueryBar
          width={width}
          filters={[
            {
              id: "partId",
              kind: "text",
              label: ccassText("CCASS ID"),
              value: brokerDraft,
              placeholder: "B01955",
              width: 12,
              focused,
              active: brokerInputActive,
              onActiveChange: setBrokerInputActive,
              onChange: setBrokerDraft,
              onSubmit: (val) => {
                const next = val.trim().toUpperCase();
                if (next) setBrokerId(next);
              },
            },
          ]}
          meta={brokerRes.data ? ccassText(HK_CCASS_BUCKET_SHORT[brokerRes.data.participant.bucket]) : ccassText("e.g. B01955, A00003, C00019")}
        />
      ) : movesTab ? (
        <QueryBar width={width} filters={movesFilters} />
      ) : null}

      <PaneStatusBody
        loading={body.loading}
        error={body.error}
        subject={ccassText("Hong Kong CCASS market data")}
        empty={movesTab && noSessionOnRecord}
        emptyTitle={ccassText("No verified large moves on record yet.")}
        retry={{ onRetry: tableConfig.onReload }}
      >
        <DataTableView<MarketRow, DataTableColumn>
          focused={tableConfig.focused}
          rootWidth={width}
          items={[...tableConfig.items]}
          columns={columns}
          sortColumnId={null}
          sortDirection="desc"
          selection={{
            kind: "id",
            selectedId,
            getId: tableConfig.getId,
            onChange: setSelectedId,
          }}
          getItemKey={tableConfig.getId}
          resetScrollKey={tableConfig.resetScrollKey}
          scrollRef={movesTab ? movesScrollRef : undefined}
          onBodyScrollActivity={movesTab ? loadMoreMoves : undefined}
          onActivate={(row) => openStockCcass(row.symbol)}
          onRootKeyDown={(event) => handleRefreshKey(event, tableConfig.onReload, { stopPropagation: true })}
          selectedTextOverridesCellColor
          emptyStateTitle={tableConfig.emptyStateTitle}
          renderCell={(row, col): DataTableCell => {
            if (col.id === "symbol") return { text: row.symbol, color: colors.textBright, attributes: TextAttributes.BOLD };
            if (col.id === "stock") return { ...ccassStockCell(row), color: colors.text };
            return tableConfig.renderCell(row, col);
          }}
        />
      </PaneStatusBody>
    </Box>
  );
}
