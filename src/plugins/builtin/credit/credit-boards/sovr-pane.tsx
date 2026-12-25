import { useCallback, useMemo } from "react";
import { formatBpAxis, type StatItem } from "../../../../components";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { signedMoveColor, StatChartDetail } from "../../../../components/market-board";
import { useAsyncResource } from "../../../../react/async-resource";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { useAssetData, usePluginPaneState } from "../../../runtime";
import { FIXED_INCOME_PANE_ID } from "../fixed-income/model";
import { useCommandValue } from "../../shared/command-tab";
import { reportFooterInfo } from "../../shared/source-footer";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeContractMonth,
  fixedIncomeDate,
  fixedIncomeError,
  fixedIncomePercentile,
  fixedIncomeRange,
  fixedIncomeSovereignContractDetail,
  fixedIncomeText,
  localizeFixedIncomeColumn,
} from "../fixed-income/display";
import { CreditBoardView, CreditHistoryChart, creditFooterInfo, type CreditHistoryTarget } from "./board-shared";
import { getCachedSovrBoard, loadCurrencyMoves, loadSovrBoard } from "./client";
import { sovrHeadless } from "./headless";
import { readsInBatches } from "../../../../market-data/batched-reads";
import {
  findSovereign,
  formatContract,
  formatCurrencyMove,
  formatLevel,
  formatMove,
  SETTLEMENT_TEXT,
  sovrRows,
  type SovrRow,
} from "./model";

const EMPTY_ROWS: SovrRow[] = [];
const NO_MOVES = new Map<string, number | null>();
const historyTarget = (row: SovrRow): CreditHistoryTarget => ({
  id: row.id, label: row.label, points: row.sovereign.points, quote: "spread",
  formatAxisValue: formatBpAxis, remoteKind: "sovr-history",
});

function SovereignDetail({ row, width, height, focused }: { row: SovrRow; width: number; height: number; focused: boolean }) {
  const language = useAppLanguage();
  const { sovereign, year } = row;
  const items: StatItem[] = [
    { id: "level", label: fixedIncomeText("5Y spread", language), value: formatLevel("spread", sovereign.level),
      detail: [fixedIncomePercentile(year.percentile, "1Y", language), fixedIncomeDate(sovereign.date, language),
        ...(sovereign.kind === "settlement" ? [fixedIncomeText(SETTLEMENT_TEXT, language)] : [])].join(" · ") },
    { id: "1m", label: fixedIncomeText("1M", language), value: formatMove("spread", sovereign.change1M) },
    { id: "1w", label: fixedIncomeText("1W", language), value: formatMove("spread", sovereign.change1W) },
    { id: "fx", label: fixedIncomeText("Currency 1M", language), value: formatCurrencyMove(sovereign.currency, row.currencyMove) },
    { id: "range", label: fixedIncomeText("1Y range", language), value: fixedIncomeRange(formatLevel("spread", year.low), formatLevel("spread", year.high), language) },
    { id: "contract", label: fixedIncomeText("Contract", language), value: fixedIncomeContractMonth(sovereign.maturity, formatContract(sovereign.maturity), language),
      detail: fixedIncomeSovereignContractDetail(sovereign.prints, sovereign.reported, language) },
  ];
  const target = useMemo(() => historyTarget(row), [row]);
  return (
    <StatChartDetail items={items} width={width} height={height} empty={sovereign.points.length < 3}
      emptySubject={fixedIncomeText("spread history", language)} emptyTitle={fixedIncomeText("No history available.", language)}
      renderChart={(chartHeight) => <CreditHistoryChart target={target} width={width} height={chartHeight} focused={focused} />} />
  );
}

export function SovrPane({ focused, width, height }: PaneProps) {
  const theme = useThemeColors();
  const provider = useAssetData();
  const resource = useAsyncResource(loadSovrBoard, { initialData: getCachedSovrBoard });
  const { loading, load: refresh, reload } = resource;
  const payload = resource.data?.payload ?? null;
  // `SOVR Brazil` opens on that country, named as `fn SOVR Brazil` names it; a later `SOVR Chile` replaces it.
  const [selectedId, setSelectedId] = useCommandValue<string | null>(
    FIXED_INCOME_PANE_ID,
    "sovr:selected",
    (params) => params.view === "sovereign" && params.country ? params.country : null,
    null,
  );
  const [openId, setOpenId] = usePluginPaneState<string | null>("sovr:open", null);
  useAutoRefresh(resource.updatedAt, refresh);

  // Each currency's month against the dollar, from the same daily closes the FX panes use.
  const currencies = useMemo(() => [...new Set(payload?.sovereigns.map((row) => row.currency) ?? [])].sort().join(","),
    [payload]);
  const movesLoader = useCallback(async () => {
    if (!provider || !currencies) return NO_MOVES;
    // Every currency at once, in batch requests, from a source that batches them; a few at a time otherwise.
    const batch = await readsInBatches(provider, "getPriceHistory");
    return loadCurrencyMoves(currencies.split(","), (symbol) => provider.getPriceHistory(symbol, "", "3M", batch ? { batch } : undefined), batch);
  }, [currencies, provider]);
  const moves = useAsyncResource(movesLoader, { keepPreviousData: true });
  const rows = useMemo(() => payload ? sovrRows(payload.sovereigns, payload.asOf, moves.data ?? NO_MOVES) : EMPTY_ROWS,
    [moves.data, payload]);
  usePaneRefreshKey(() => {
    reload();
    moves.reload();
  }, { focused, enabled: !loading });

  const language = useAppLanguage();
  // Its source and the newest day the rows carry, not when the response was put together, as `fn SOVR` ends.
  const sourceLine = useMemo(() => payload
    ? reportFooterInfo(sovrHeadless, { rows: payload.sovereigns.map((sovereign) => ({ date: sovereign.date })) })
    : [], [language, payload]);
  const info = useMemo(() => creditFooterInfo(sourceLine, !!payload, resource.data?.stale, [], language), [language, payload, sourceLine, resource.data?.stale]);
  const rawError = resource.error ?? resource.data?.refreshError ?? null;
  usePaneStatusFooter({
    registrationId: "sovr",
    loading: loading || moves.loading,
    error: rawError ? fixedIncomeError(rawError, language) : null,
    info,
  });

  const movesPending = moves.loading && !moves.data;
  const extraColumns = useMemo(() => [{
    column: localizeFixedIncomeColumn({ id: "currency", label: "CCY 1M", width: 11, align: "right" as const }, language),
    sortValue: (row: SovrRow) => row.currencyMove,
    renderCell: (row: SovrRow) => ({
      text: movesPending ? `${row.sovereign.currency} ...` : formatCurrencyMove(row.sovereign.currency, row.currencyMove),
      // A weaker local currency is the adverse move.
      color: signedMoveColor(row.currencyMove, "down", theme),
    }),
  }], [language, movesPending, theme]);

  // A country the command named that the board does not have leaves the board on its first.
  const named = selectedId ? findSovereign(payload?.sovereigns ?? [], selectedId) : null;
  return (
    <CreditBoardView rows={rows} width={width} height={height} focused={focused} loading={loading} error={resource.error}
      loadingLabel={fixedIncomeText("Loading sovereign CDS...", language)} subject={fixedIncomeText("Sovereign CDS", language)}
      selectedId={selectedId} namedId={named?.id} onSelectedIdChange={setSelectedId} openId={openId} onOpenIdChange={setOpenId}
      labelHeader={fixedIncomeText("SOVEREIGN", language)} labelWidth={18}
      valueLabel={fixedIncomeText("5Y", language)} valueWidth={9}
      changeLabel={fixedIncomeText("1M", language)} extraColumns={extraColumns} historyTarget={historyTarget}
      renderDetail={(row, detailHeight) => <SovereignDetail row={row} width={width} height={detailHeight} focused={focused} />} />
  );
}
