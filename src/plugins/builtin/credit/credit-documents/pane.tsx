import { formatDay, isoDay } from "../../../../utils/day-format";
import { useCallback, useMemo } from "react";
import { isAccessDenied } from "../../../../api-client/errors";
import type { CreditDocumentsPayload, CreditHeadroom, CreditInstrument, CreditScreenPayload, CreditScreenRow } from "../../../../api-client/credit-documents";
import { ChartTableHeader, DataTableView, EmptyState, Notice, PageStackView, QueryBar, useChartTableSelection, usePaneFooter, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs, type DataTableCell, type DataTableColumn, type PaneHint } from "../../../../components";
import { formatCompactAxis } from "../../../../components/chart-table";
import { usePaneSettingValue, usePluginAppActions, usePluginPaneState } from "../../../../public/react";
import { usePaneResource, useSeededPaneState } from "../../shared/pane-resource";
import { sortRowsBy } from "../../../../utils/sort-values";
import { displayWidth } from "../../../../utils/format";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps, TickerResearchTabProps } from "../../../../types/plugin";
import { useInResearchTab } from "../../equities/ticker-detail/research-tab-keys";
import { Box, Text, useUiCapabilities } from "../../../../ui";
import { SignInWall, proUpgradeHints, useCloudUpgradeAction, Blurred, LockedOverlay, UpgradeLabel } from "../../../cloud-ui";
import { useOpenDescription } from "../../shared/open-description";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { cachedCredit, creditIssuerSymbol, CREDIT_UNAVAILABLE, fetchCreditScreen, loadCredit, validateCreditDocuments } from "./client";
import { CreditInstrumentDetail } from "./detail";
import { useCreditEvidence } from "./evidence";
import { HeadroomGauge } from "./gauge";
import { capitalCell, capitalColumns, capitalFigures, comparatorSymbol, covenantColumns, covenantFact, covenantReason, covenantUsage, CREDIT_EMPTY_TITLE, creditEmptyCause, CREDIT_TABS, creditAmount, creditFigure, covenantNumber, creditCurrencies, creditMaturityRows, creditPercent, creditTab, fieldLabel, headroomTone, instrumentOutstanding, isClosed, maturityAxis, maturityColumns, maturitySeries, maturityShares, NO_VALUE, screenColumns, screenRowId, screenSignal, sentence } from "./model";
import { logFailure } from "../../../../utils/log-failure";
import { timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeCovenantReason,
  fixedIncomeCountOfTotal,
  fixedIncomeError,
  fixedIncomeHint,
  fixedIncomeHintWords,
  fixedIncomeMonths,
  fixedIncomeNotice,
  fixedIncomeScreenSignal,
  fixedIncomeTemplate,
  fixedIncomeText,
  localizeFixedIncomeColumns,
} from "../fixed-income/display";

type Row = { numbers?: Record<string, number | null>; id: string; values: Record<string, string>; instrumentId?: string; covenant?: CreditHeadroom; screen?: CreditScreenRow; year?: number; locked?: boolean; closed?: boolean };
const rowId = (row: Row) => row.id;
/** Cells a footer hint takes: `[k]label` and the space before it. */
const hintCells = (hint: PaneHint) => displayWidth(hint.key) + displayWidth(hint.label) + 3;

export function CreditDocumentsPane({ width, height, focused }: PaneProps | TickerResearchTabProps) {
  const { symbol } = usePaneTickerIdentity();
  const session = useResearchCloudSession();
  const { accessKey } = session;
  return <CreditView key={`${symbol}:${accessKey}`} width={width} height={height} focused={focused} symbol={symbol} accessKey={accessKey} needsVerification={session.needsVerification} />;
}
function CreditView({ symbol, width, height, focused, accessKey, needsVerification }: Pick<PaneProps, "width" | "height" | "focused"> & { symbol: string | null; accessKey: string; needsVerification: boolean }) {
  const colors = useThemeColors(), desktop = !!useUiCapabilities().nativePaneChrome;
  const language = useAppLanguage();
  const { createPaneFromTemplate } = usePluginAppActions();
  const openDescription = useOpenDescription();
  const openUpgrade = useCloudUpgradeAction("crdoc");
  const [savedTab, setTab] = useSeededPaneState<string>("tab", "credit:tab", "capital");
  const tab = creditTab(savedTab);
  const [openId, setOpen] = useSeededPaneState<string | null>("instrument", "credit:instrument", null);
  const [view, setView] = useSeededPaneState<string>("view", "credit:view", "terms");
  const [headroom, setHeadroom] = useSeededPaneState<number>("headroom", "credit:headroom", 20);
  const [months, setMonths] = useSeededPaneState<number>("months", "credit:months", 12);
  const [currency, setCurrency] = usePluginPaneState<string>("credit:currency", "");
  const [sort, setSort] = usePluginPaneState<{column: string | null; direction: "asc" | "desc"}>(`credit:sort:${tab}`, {column: tab === "maturities" ? "year" : null, direction: "asc"});
  const [selectedId, setSelected] = usePluginPaneState<string | null>(`credit:selected:${tab}`, null);
  const [snapshotSetting] = usePaneSettingValue<CreditDocumentsPayload | null>("creditSnapshot", null);
  const [screenSnapshot] = usePaneSettingValue<CreditScreenPayload | null>("creditScreenSnapshot", null);
  const [instrumentSnapshot] = usePaneSettingValue<CreditInstrument | null>("creditInstrumentSnapshot", null);
  const snapshot = useMemo(() => { try { return snapshotSetting ? validateCreditDocuments(snapshotSetting, symbol ? creditIssuerSymbol(symbol) : undefined) : null; } catch (error) { return logFailure("credit-documents.pane", "Validate credit documents snapshot failed", null)(error); } }, [snapshotSetting, symbol]);
  const loader = useCallback((force: boolean) => snapshot ? Promise.resolve({ payload: snapshot, stale: false, refreshError: null }) : loadCredit(symbol!, accessKey, force), [symbol, accessKey, snapshot]);
  const screenLoader = useCallback(() => screenSnapshot ? Promise.resolve(screenSnapshot) : fetchCreditScreen({ headroomBelow: headroom, springingWithinMonths: months, limit: 100 }), [screenSnapshot, headroom, months, accessKey]);
  const screen = usePaneResource(tab === "screen" ? screenLoader : null, { focused, clearOnError: isAccessDenied, refreshKey: false });
  const resource = usePaneResource(symbol ? loader : null, {
    focused,
    initialData: () => symbol ? cachedCredit(symbol, accessKey) : null,
    clearOnError: isAccessDenied,
    refreshKey: { onReload: () => { resource.reload(); if (tab === "screen") screen.reload(); } },
  });
  const data = resource.data?.payload ?? null;
  const screenData = screen.data;
  const currencies = data ? creditCurrencies(data) : [];
  const selectedCurrency = currencies.includes(currency) ? currency : currencies[0] ?? "";
  const maturityRows = useMemo(() => data ? creditMaturityRows(data, selectedCurrency) : [], [data, selectedCurrency]);
  const series = useMemo(() => maturitySeries(maturityRows, selectedCurrency, colors.warning).map((entry) => ({
    ...entry,
    label: fixedIncomeTemplate("Principal due ({currency})", { currency: selectedCurrency }, language),
  })), [language, maturityRows, selectedCurrency, colors.warning]);
  const preview = data?.access === "preview";
  const columns = useMemo<DataTableColumn[]>(() => localizeFixedIncomeColumns(
    tab === "capital" ? data ? capitalColumns(data, width) : [] : tab === "covenants" ? covenantColumns(width)
      : tab === "maturities" ? maturityColumns(width, preview) : screenColumns(width),
    language,
  ), [language, tab, data, width, preview]);
  const figures = useMemo(() => tab === "capital" && data ? capitalFigures(data).map((item) => ({
    ...item,
    label: fixedIncomeText(item.label, language),
    detail: item.detail === "breach"
      ? fixedIncomeText("breach", language)
      : item.detail?.startsWith("of ")
        ? fixedIncomeTemplate("of {amount}", { amount: item.detail.slice(3) }, language)
        : item.detail?.startsWith("final ")
          ? fixedIncomeTemplate("final {year}", { year: item.detail.slice(6) }, language)
          : item.detail?.startsWith("at ")
            ? fixedIncomeTemplate("at {percent}", { percent: item.detail.slice(3) }, language)
            : item.detail && /^\d+ of \d+$/.test(item.detail)
              ? fixedIncomeCountOfTotal(item.detail.split(" ")[0]!, item.detail.split(" ")[2]!, language)
              : item.detail,
  })) : [], [language, tab, data]);
  const unsortedRows = useMemo<Row[]>(() => {
    if (tab === "screen") return (screenData?.rows ?? []).map((row) => ({ id: screenRowId(row), instrumentId: row.instrumentId, screen: row, numbers: {value:row.value}, values: { symbol: row.symbol, kind: screenSignal(row), value: creditPercent(row.value), date: row.date ?? NO_VALUE, instrument: row.instrumentName, reason: sentence(row.reason) } }));
    if (!data) return [];
    if (tab === "capital") return data.instruments.map((row) => ({ id: row.id, instrumentId: row.id, closed: isClosed(row), numbers: {principal:instrumentOutstanding(row),commitment:row.commitment}, values: Object.fromEntries(["name", "facility", "coupon", "margin", "maturity", "principal", "commitment", "currency", "ranking", "control"].map((id) => [id, capitalCell(row, id, data)])) }));
    if (tab === "covenants") return data.covenants.map((row) => { const fact=covenantFact(data, row); return ({ id: row.id, instrumentId: row.instrumentId, covenant: row, numbers: {headroom:row.headroomPercent,usage:covenantUsage(row),threshold:row.threshold,current:row.current}, values: { metric: sentence(row.metric), headroom: creditPercent(row.headroomPercent), usage: "", threshold: `${comparatorSymbol(row.comparator, row.inclusive)} ${covenantNumber(row.threshold,fact)}`, current: covenantNumber(row.current,fact), status: fieldLabel(row.status), date: row.asOf, instrument: row.instrumentName } }); });
    const shares = preview ? new Map() : maturityShares(maturityRows);
    return maturityRows.flatMap((row) => row.instruments.map((instrument) => { const id = `${row.year}:${instrument.id}`, share = shares.get(id); return { id, instrumentId: instrument.id, year: row.year, numbers: {year:row.year,principal:instrument.principal,share:share?.share ?? null,cumulative:share?.cumulative ?? null}, values: { year: String(row.year), principal: creditFigure(instrument.principal), share: creditPercent(share?.share), cumulative: creditPercent(share?.cumulative), instruments: instrument.name } }; }));
  }, [data, language, screenData, tab, maturityRows, preview]);
  const rows = useMemo(() => {
    if (!sort.column) return unsortedRows;
    const column = sort.column;
    return sortRowsBy(unsortedRows, sort.direction, (row) => (row.numbers && column in row.numbers ? row.numbers[column] : row.values[column]?.toLowerCase()));
  }, [unsortedRows, sort]);
  const selected = rows.find((row) => row.id === selectedId) ?? rows[0] ?? null;
  // The status says Uncomputable; the selected row says why, on the row, as the detail does.
  const selectedCovenant = tab === "covenants" ? selected?.covenant : undefined;
  const rawNoHeadroom = selectedCovenant
    ? covenantReason(selectedCovenant, data?.instruments.find((row) => row.id === selectedCovenant.instrumentId)?.facts ?? [])
    : null;
  const whyNoHeadroom = rawNoHeadroom ? fixedIncomeCovenantReason(rawNoHeadroom, language) : null;
  const screenOpen = rows.find((row) => row.id === openId)?.screen;
  const openInstrument = data?.instruments.find((row) => row.id === openId) ?? (screenOpen ? { id: screenOpen.instrumentId, key: screenOpen.instrumentId, name: screenOpen.instrumentName, currency: screenOpen.currency, facilityType: null, principal: null, commitment: null, drawn: null, maturity: null, facts: screenOpen.evidence } : null);
  const [openFactId, setOpenFact] = useSeededPaneState<string | null>("fact", `credit:fact:open:${openInstrument?.id ?? "none"}`, null);
  const activeSymbol = screenOpen?.symbol ?? symbol;
  // An issuer with nothing in any section says why once, in each tab, instead of a different empty line per tab.
  const emptyCause = data ? creditEmptyCause(data) : null;
  const nothingOnFile = emptyCause ? fixedIncomeText(CREDIT_EMPTY_TITLE[emptyCause], language) : null;
  const activeCovenant = tab === "covenants" ? data?.covenants.find((row) => row.id === selected?.id && row.instrumentId === openInstrument?.id) ?? null : null;
  const locked = tab === "screen" ? screenData?.lockedRows ?? 0 : data?.lockedRows ?? 0;
  const items = useMemo<Row[]>(() => [...rows, ...Array.from({ length: Math.min(3, locked) }, (_, index) => ({ id: `locked:${index}`, values: {}, locked: true }))], [rows, locked]);
  // As a research tab, h/l move between research tabs.
  const inResearchTab = useInResearchTab();
  const localizedTabs = useMemo(() => CREDIT_TABS.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language]);
  const { strip, rows: tabRows } = usePaneTabs({ tabs: localizedTabs, activeValue: tab, onSelect: (value) => { setTab(value); setOpen(null); }, focused: focused && !openInstrument, dense: true,
    keyboardNavigation: !inResearchTab, queryBarWidth: inResearchTab ? width : undefined });
  const bodyHeight = Math.max(3, height - tabRows);
  const link = useChartTableSelection({ rows: rows.filter((row) => row.year !== undefined), getId: rowId, getDate: (row) => new Date(Date.UTC(row.year!, 0, 1)), selectedId: selected?.id ?? null, onSelect: setSelected, focused: focused && !openInstrument, enabled: tab === "maturities" });
  const currentError = tab === "screen" ? screen.error : resource.error;
  const displayError = currentError ? fixedIncomeError(currentError, language) : null;
  const available = tab === "screen" ? !!screenData : !!data;
  const loading = tab === "screen" ? screen.loading : resource.loading;
  const target = activeSymbol ?? symbol ?? "";
  // Ticker Research has the company's own views as tabs; another company's, off the Screen, still open from here.
  const allHints: PaneHint[] = [
    ...(symbol && !(inResearchTab && target === symbol) ? [
      { id: "credit:des", key: "d", label: fixedIncomeHint("Description (DES)", "es", language), words: fixedIncomeHintWords("overview", language), title: fixedIncomeText("Description (DES)", language), onPress: () => openDescription(target) },
      { id: "credit:fa", key: "f", label: fixedIncomeHint("Financial analysis (FA)", "a", language), words: fixedIncomeHintWords("financials", language), title: fixedIncomeText("Financial analysis (FA)", language), onPress: () => createPaneFromTemplate("financial-analysis-pane", { symbol: target }) },
      { id: "credit:graph", key: "g", label: fixedIncomeHint("Price chart (G)", "raph", language), title: fixedIncomeText("Price chart (G)", language), onPress: () => createPaneFromTemplate("chart-composer-pane", { arg: target }) },
      { id: "credit:ddis", key: "m", label: fixedIncomeHint("DDIS maturity schedule", "aturities", language), title: fixedIncomeText("DDIS maturity schedule", language), onPress: () => createPaneFromTemplate("debt-maturities-pane", { symbol: target }) },
      { id: "credit:cds", key: "c", label: fixedIncomeHint("CDS trades", "ds", language), words: "CDS", title: fixedIncomeText("CDS trades", language), onPress: () => createPaneFromTemplate("cds-pane", { symbol: target }) },
    ] : []),
    ...proUpgradeHints(locked || preview, openUpgrade, { id: "credit:upgrade" }),
  ];
  const asOf = tab === "screen" ? screenData?.asOf : data?.asOf;
  const notices = [
    ...(data?.warnings ?? []).map((notice) => fixedIncomeNotice(notice, language)),
    ...(resource.data?.refreshError ? [fixedIncomeError(resource.data.refreshError, language)] : []),
    ...(screenData?.truncated ? [fixedIncomeNotice("Screen results reached the result limit; narrow the thresholds.", language)] : []),
  ];
  // A narrow footer keeps the upgrade and the first links; the rest stay bound
  // and move to the pane menu, so the status on the left never gets cut.
  const footerBudget = width - 2 - (asOf ? 17 : 0) - (notices.length ? 5 : 0) - (openInstrument ? 14 : 0);
  const { shown: hints, folded } = useMemo(() => {
    const keep = new Set(allHints.map((hint) => hint.id));
    let used = allHints.reduce((total, hint) => total + hintCells(hint), 0);
    for (const hint of [...allHints].reverse()) {
      if (used <= footerBudget) break;
      if (hint.id === "credit:upgrade") continue;
      keep.delete(hint.id);
      used -= hintCells(hint);
    }
    return { shown: allHints.filter((hint) => keep.has(hint.id)), folded: allHints.filter((hint) => !keep.has(hint.id)) };
  }, [allHints.map((hint) => hint.id).join(), footerBudget, language, target, openUpgrade, createPaneFromTemplate]);
  usePaneStatusFooter({ registrationId: "credit-documents", loading, error: available ? displayError : null, stale: resource.data?.stale,
    info: [timestampFooterSegment("as-of", "as of", asOf?.slice(0, 10))].filter((segment) => segment !== null), hints });
  usePaneFooter("credit:folded", () => folded.length ? { keys: folded, menu: folded.map((hint) => ({ id: `credit:menu:${hint.id}`, label: hint.title ?? hint.label, accelerator: hint.key, onSelect: () => hint.onPress?.() })) } : null, [folded]);
  usePaneNoticeFooter({ registrationId: "credit:notices", focused, notices });
  useCreditEvidence(data, screenData ?? null, instrumentSnapshot, tab, view, rows.map(rowId), openInstrument?.id ?? null, openFactId);
  if (!symbol) return <EmptyState title={fixedIncomeText("Select an issuer ticker.", language)} />;
  if (!available && isCloudSessionRequired(currentError)) return <SignInWall placement="credit-documents-signin" action="view credit documents" needsVerification={needsVerification} />;
  const query = tab === "screen" ? <QueryBar width={width} filters={[
    { id: "headroom", label: fixedIncomeText("Headroom below", language), value: String(headroom), options: [0, 10, 20, 30, 50, 100].map((value) => ({ value: String(value), label: `${value}%` })), onChange: (value) => setHeadroom(Number(value)) },
    { id: "springing", label: fixedIncomeText("Springing within", language), value: String(months), options: [3, 6, 12, 24, 36].map((value) => ({ value: String(value), label: fixedIncomeMonths(value, language) })), onChange: (value) => setMonths(Number(value)) },
  ]} /> : tab === "maturities" ? <QueryBar width={width} filters={currencies.length ? [{ id: "currency", label: fixedIncomeText("Currency", language), value: selectedCurrency, options: currencies.map((value) => ({ value, label: value })), onChange: setCurrency }] : []} /> : undefined;
  const rootBefore = tab === "maturities" ? <ChartTableHeader width={width} height={bodyHeight} tableRows={rows.length} tableColumns={columns} query={query}
    chart={series.length ? { series, formatValue: creditAmount, formatAxisValue: formatCompactAxis, cursorDate: link.cursorDate, onCursorDateChange: link.onCursorDateChange, remoteKind: "credit-maturity-wall", xAxis: maturityAxis(maturityRows), onActivate: link.onActivate } : null} />
    : tab === "capital" && figures.length ? <ChartTableHeader width={width} height={bodyHeight} tableRows={items.length} tableColumns={columns} figures={figures} /> : query;
  const lockedText = fixedIncomeText(tab === "screen" ? "Upgrade to see every signal" : "Upgrade to see all terms", language);
  // The terminal prompt sits in the widest column so it is never cut.
  const lockedColumn = columns.find((column) => column.flexGrow)?.id ?? columns[0]?.id;
  const renderCell = (row: Row, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    if (row.locked) return desktop ? { text: "", content: <Blurred><Text fg={colors.textDim}>{column.id === lockedColumn ? fixedIncomeText(tab === "screen" ? "Additional signal" : "Additional credit document", language) : fixedIncomeText("Hidden", language)}</Text></Blurred> }
      : { text: column.id === lockedColumn && row.id === "locked:0" ? lockedText : "░░░░", color: colors.textDim, ...(column.id === lockedColumn && row.id === "locked:0" ? { content: <UpgradeLabel text={lockedText} onPress={openUpgrade} /> } : {}) };
    if (column.id === "usage" && row.covenant) return { text: "", content: <HeadroomGauge covenant={row.covenant} width={column.width} selected={state.selected} /> };
    const raw = row.values[column.id] ?? "";
    // A day sorts and exports as its ISO date and reads day first.
    const day = column.id === "maturity" || column.id === "date" ? isoDay(raw) : null;
    let text = day ? formatDay(day) : raw;
    if (column.id === "kind" && row.screen) text = fixedIncomeScreenSignal(raw, language);
    else if (column.id === "status" && row.covenant) text = fixedIncomeText(raw, language);
    else if (column.id === "control" && raw === "Trigger") text = fixedIncomeText(raw, language);
    const number = row.numbers?.[column.id];
    const value = day ?? (column.align === "right" && row.numbers && column.id in row.numbers ? number ?? null : text !== raw ? raw : undefined);
    const reportText = text !== raw ? raw : undefined;
    if (text === NO_VALUE) return { text, value, ...(reportText ? { reportText } : {}), color: colors.textMuted };
    if (row.closed) return { text, value, ...(reportText ? { reportText } : {}), color: colors.textDim };
    if (column.id === "headroom" && row.covenant) {
      const tone = headroomTone(row.covenant);
      return { text, value, ...(reportText ? { reportText } : {}), color: tone ? colors[tone] : colors.textBright, keepColorWhenSelected: !!tone };
    }
    if (column.id === "value" && row.screen?.kind === "headroom") {
      const tone = row.screen.value == null ? undefined : headroomTone({ headroomPercent: row.screen.value, status: row.screen.value < 0 ? "breach" : "compliant" });
      return { text, value, ...(reportText ? { reportText } : {}), color: tone ? colors[tone] : colors.text, keepColorWhenSelected: !!tone };
    }
    if (column.id === "status" && row.covenant) {
      const breach = row.covenant.status === "breach";
      return { text, ...(reportText ? { reportText, value } : {}), color: breach ? colors.negative : colors.textDim, keepColorWhenSelected: breach };
    }
    return { text, value, ...(reportText ? { reportText } : {}), color: column.id === columns[0]!.id ? colors.textBright : colors.text };
  };
  return <Box width={width} height={height} flexDirection="column">{strip}
    <PageStackView focused={focused && !openFactId} detailOpen={!!openInstrument} onBack={() => setOpen(null)} detailTitle={openInstrument?.name}
        detailContent={openInstrument && activeSymbol ? <CreditInstrumentDetail key={`${activeSymbol}:${openInstrument.id}`} symbol={activeSymbol} instrument={openInstrument} width={width} height={bodyHeight - 1} focused={focused} accessKey={accessKey} view={view} setView={setView} covenant={activeCovenant} openId={openFactId} setOpen={setOpenFact} captured={instrumentSnapshot?.id === openInstrument.id ? instrumentSnapshot : null} pro={data?.access === "full"} onUpgrade={openUpgrade} /> : null}
        rootContent={<DataTableView<Row> columns={columns} items={available ? items : []}
          // The Screen tab and its thresholds load under the query bar, which stays.
          status={available ? undefined : { loading, error: currentError !== CREDIT_UNAVAILABLE ? displayError : null,
            empty: currentError === CREDIT_UNAVAILABLE, emptyTitle: fixedIncomeText(CREDIT_UNAVAILABLE, language), subject: fixedIncomeText("credit documents", language) }}
          sortColumnId={sort.column} sortDirection={sort.direction} onHeaderClick={(column) => setSort((current) => ({column,direction:current.column === column && current.direction === "asc" ? "desc" : "asc"}))} focused={focused && !openInstrument} rootWidth={width} rootHeight={bodyHeight} rootBefore={rootBefore}
          getItemKey={rowId} selection={{ kind: "id", selectedId: selected?.id ?? null, getId: rowId, onChange: setSelected }}
          onActivate={(row) => row.locked ? openUpgrade() : setOpen(row.screen ? row.id : row.instrumentId ?? null)}
          renderCell={renderCell}
          emptyStateTitle={tab === "screen"
            ? fixedIncomeText("No supported credit signals match these thresholds.", language)
            : nothingOnFile ?? fixedIncomeText(
              tab === "covenants" ? "No financial maintenance covenants documented."
                : tab === "maturities" ? "No supported instrument maturity amounts." : CREDIT_EMPTY_TITLE.instruments,
              language,
            )}
          rootAfter={whyNoHeadroom ? <Box paddingX={1} flexShrink={0}><Notice tone="muted">{whyNoHeadroom}</Notice></Box> : undefined}
          emptyStateHint={tab === "screen" && (headroom < 100 || months < 36) ? fixedIncomeText("Raise either threshold to widen the screen.", language) : undefined}
          selectedTextOverridesCellColor showHorizontalScrollbar freezeFirstColumn resetScrollKey={`${symbol}:${tab}:${selectedCurrency}`}
          bodyAfter={locked > 0 && desktop ? <LockedOverlay rows={Math.min(3, locked)} text={lockedText} onPress={openUpgrade} /> : undefined} />} />
  </Box>;
}
