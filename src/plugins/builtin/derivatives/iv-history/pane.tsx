import { daysInTextCell } from "../../../../components/ui/day-cell";
import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listingIdentity } from "../../shared/ticker-request";
import { DataTableView, EmptyState, PaneStatusBody, QueryBar, usePaneFooter, usePaneNoticeFooter, usePaneTicker, type DataTableColumn } from "../../../../components";
import { instrumentFromTicker } from "../../../../market-data/request-types";
import { fxVolatilityNote } from "../../../../market-data/options-alternatives";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { useShortcut } from "../../../../react/input";
import { usePaneSettingValue, usePluginAppActions } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { Box } from "../../../../ui";
import { isPlainKey } from "../../../../utils/keyboard";
import { usListingsOnlyNote } from "../../../../utils/sec";
import { usePaneResource } from "../../shared/pane-resource";
import { useLookbackKey } from "../../shared/lookback-key";
import { loadRealizedVolatilityHistory } from "../realized-vol/client";
import { IvHistoryChart } from "./charts";
import { loadIvHistory } from "./client";
import { formatRank, formatStat, statSource } from "./format";
import { HV_WINDOWS, type HvWindow, type IvLookback, type IvStatRow, projectIvHistory } from "./model";
import { footerDate, footerStamp } from "../../../../components/layout/pane/footer/freshness";
import { dailyBarQuoteKey } from "../../../../time-series/daily-bar-state";
import { t, tf } from "../../../../i18n";

/** Pane borders, the footer's padding and its [s]urface hint. */
const FOOTER_RESERVE = 16;
const LOOKBACKS = [{ value: "1Y", label: "1Y" }, { value: "2Y", label: "2Y" }, { value: "ALL", label: "All" }];
const HV_OPTIONS = HV_WINDOWS.map((window) => ({ value: String(window), label: `HV ${window}` }));
const STAT_COLUMNS: DataTableColumn[] = [
  { id: "label", label: "Measure", width: 16, align: "left" },
  { id: "value", label: "Current", width: 9, align: "right" },
  { id: "date", label: "As of", width: 21, align: "left" },
  { id: "low", label: "52w low", width: 9, align: "right" },
  { id: "high", label: "52w high", width: 9, align: "right" },
  { id: "rank", label: "Rank", width: 6, align: "right" },
  { id: "percentile", label: "Pctl", width: 6, align: "right" },
  { id: "samples", label: "Sessions", width: 9, align: "right", omitWhenSame: true },
];

export function IvHistoryPane({ width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const { symbol, ticker, financials, error: identityError } = usePaneTicker();
  const { createPaneFromTemplate } = usePluginAppActions();
  const [lookbackValue, setLookback] = usePaneSettingValue("lookback", "1Y");
  const [hvValue, setHvWindow] = usePaneSettingValue("hvWindow", "20");
  const lookback: IvLookback = lookbackValue === "2Y" || lookbackValue === "ALL" ? lookbackValue : "1Y";
  const hvWindow: HvWindow = Number(hvValue) === 30 ? 30 : 20;
  const instrument = instrumentFromTicker(ticker, symbol);
  const instrumentKey = JSON.stringify(instrument);
  const [statSelectionValue, setStatSelection] = useState<string | null>(null);
  const loader = useCallback(async (force: boolean, signal: AbortSignal) => {
    const [payload, prices] = await Promise.all([
      loadIvHistory(listingIdentity(instrument!.symbol)!.symbol, { signal }),
      loadRealizedVolatilityHistory({ instrument: instrument!, forceRefresh: force, signal }),
    ]);
    return { payload, prices };
  }, [instrumentKey]);
  // An FX pair has no implied volatility history: the pane says what stands in, and asks for nothing.
  const quote = financials?.quote;
  const exchange = instrument?.exchange || quote?.listingExchangeName || quote?.exchangeName;
  const coverageNote = symbol ? fxVolatilityNote(symbol, exchange) ?? usListingsOnlyNote("Implied volatility history", symbol, exchange) : null;
  const scope = useCloudDisplayScope();
  const resource = usePaneResource(scope && instrument && !coverageNote ? loader : null, {
    focused,
    savedCopy: scope && !instrument?.instrument ? { key: ["iv-history", scope, instrumentKey] } : null,
  });
  // The quote can verify a US cash close at the bell for HV; only what decides that is a dependency, not every tick.
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const barQuoteKey = dailyBarQuoteKey(quote);
  const model = useMemo(() => resource.data
    ? projectIvHistory(resource.data.payload, resource.data.prices.history, { lookback, hvWindow,
      listing: instrument ? { symbol: instrument.symbol, exchange: instrument.exchange, quote: quoteRef.current } : null, now: Date.now() }) : null,
  [resource.data, lookback, hvWindow, instrumentKey, barQuoteKey]);
  // A queued symbol backfills within minutes; check back while it does.
  useEffect(() => {
    if (!model || model.status === "ready" || model.status === "unavailable") return;
    const timer = setTimeout(() => { resource.reload(); }, 60_000);
    return () => clearTimeout(timer);
  }, [model?.status, resource.updatedAt]);
  const notices = [identityError, resource.error, resource.data?.prices.error, ...(model?.warnings ?? []), model?.staleNote, model?.offMarketNote]
    .filter((value): value is string => !!value);
  usePaneNoticeFooter({ registrationId: "iv-history-notices", notices, focused,
    states: [identityError, resource.error, resource.data?.prices.error, model?.staleNote] });
  const lookbackKey = useLookbackKey({ value: lookback, options: LOOKBACKS, onChange: setLookback });
  const toggleHv = () => setHvWindow(String(hvWindow === 20 ? 30 : 20));
  const openSurface = () => { if (symbol) createPaneFromTemplate("vol-surface-pane", { symbol, ticker, instrument: instrument?.instrument }); };
  // This answers in every state, including while the history backfills and
  // no table is on screen; the footer hints bind their own keys.
  useShortcut((event) => {
    if (event.defaultPrevented) return;
    if (isPlainKey(event, "w")) toggleHv();
    else return;
    event.preventDefault(); event.stopPropagation();
  }, { enabled: focused });
  // In a pane too narrow for the whole footer, the history start drops its prefix.
  const sinceDay = model?.since ? footerDate(model.since)?.day ?? model.since : null;
  // The latest close's date only when it is not today's, as every footer dates its data.
  const asOfDay = footerStamp(model?.asOf)?.day ?? null;
  const sinceText = sinceDay ? `trade closes since ${sinceDay}` : null;
  const footerText = [sinceText, model?.oneYearNote, asOfDay].filter(Boolean).join(" ");
  const since = sinceText && footerText.length + FOOTER_RESERVE > width ? `since ${sinceDay}` : sinceText;
  usePaneFooter("iv-history", () => ({ info: [
    ...(resource.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" as const }] }] : []),
    ...(since ? [{ id: "since", parts: [{ text: since, tone: "muted" as const }] }] : []),
    ...(model?.oneYearNote ? [{
      id: "one-year",
      // The day the series starts is the data's date; too little of it to rank is a limitation.
      ...(model.oneYearGap ? { notice: model.oneYearGap.since
        ? tf("1-year implied volatility starts on {date}, too recent to rank.", { date: model.oneYearGap.since })
        : t("There is no 1-year implied volatility history yet.") } : {}),
      parts: [{ text: model.oneYearNote, tone: "muted" as const }] }] : []),
    ...(asOfDay ? [{ id: "date", parts: [{ text: asOfDay, tone: "muted" as const }] }] : []),
  ], hints: [
    // The realized window (w) keeps its key; the query bar shows the window.
    ...(symbol ? [{ id: "surface", key: "s", label: "urface", onPress: openSurface }] : []),
    lookbackKey.hint,
  ] }), [resource.loading, since, model?.oneYearNote, asOfDay, lookback, hvWindow, symbol, lookbackKey.hint]);

  const statsHeight = model ? model.stats.length + 1 : 0;
  const statSelection = statSelectionValue ?? model?.stats[0]?.id ?? "";
  const statCell = (row: IvStatRow, id: string): { text: string; color?: string } => {
    // A level, not a move: the extremes of its range take the warning, either end,
    // so green and red keep meaning up and down.
    const tone = row.percentile != null && (row.percentile >= 80 || row.percentile <= 20) ? colors.warning : colors.text;
    switch (id) {
      case "label": return { text: row.label, color: colors.textBright };
      case "value": return { text: formatStat(row.value, row.unit), color: row.stale ? colors.textDim : row.id.startsWith("iv30") ? colors.warning : colors.textBright };
      // A stale reading says so in place of how it was taken: it is no current figure either way.
      // The export keeps the ISO day and the words: a stale reading never exports as a current one.
      case "date": return { ...row.date ? daysInTextCell(`${row.date} ${row.stale ? "stale" : statSource(row)}`) : { text: MISSING_VALUE },
        color: row.stale ? colors.warning : colors.textDim };
      case "low": return { text: formatStat(row.low, row.unit), color: colors.textDim };
      case "high": return { text: formatStat(row.high, row.unit), color: colors.textDim };
      case "rank": return { text: formatRank(row.rank), color: tone };
      case "percentile": return { text: formatRank(row.percentile), color: tone };
      case "samples": return { text: row.samples ? String(row.samples) : MISSING_VALUE, color: colors.textDim };
      default: return { text: "" };
    }
  };
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    <QueryBar width={width} filters={[
      { id: "lookback", label: "Lookback", controlRef: lookbackKey.controlRef, value: lookback, options: LOOKBACKS, onChange: setLookback },
      { id: "realized", label: "Realized", value: String(hvWindow), options: HV_OPTIONS, onChange: setHvWindow },
    ]} />
    {!symbol ? <EmptyState title="Select a ticker." /> : coverageNote ? <PaneStatusBody empty emptyTitle={coverageNote} /> : <PaneStatusBody subject="implied volatility history" loading={resource.loading && !model}
      error={!model ? resource.error ?? identityError ?? null : null} empty={!!model && !model.iv30.length && !model.quoteIv30.length}
      emptyTitle={model?.status === "queued" || model?.status === "backfilling" ? `Backfilling ${symbol} implied volatility history...` : undefined}>
      {model ? <>
        <DataTableView<IvStatRow> focused={focused} columns={STAT_COLUMNS} items={model.stats} rootWidth={width} rootHeight={statsHeight}
          getItemKey={(row) => row.id} emptyStateTitle="No statistics." sortColumnId={null} sortDirection="asc"
          selection={{ kind: "id", selectedId: statSelection, getId: (row) => row.id, onChange: (id) => setStatSelection(id) }}
          getExportMetadata={() => [["symbol", model.symbol], ["as of", model.asOf], ["history since", model.since],
            ...(model.oneYearNote ? [["IV1Y", model.oneYearNote]] : []),
            ["IV", "ATM, constant maturity, annualized"], ["HV", `${hvWindow}-session close-to-close`], ["warnings", ...notices]]}
          renderCell={(row, column) => statCell(row, column.id)} />
        <IvHistoryChart model={model} width={width} height={Math.max(6, height - 1 - statsHeight)} hvLabel={`HV ${hvWindow}`} focused={focused} />
      </> : null}
    </PaneStatusBody>}
  </Box>;
}
