import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, useUiCapabilities } from "../../../../ui";
import { useShortcut } from "../../../../react/input";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { colors } from "../../../../theme/colors";
import {
  EmptyState,
  FieldGrid,
  KeyValueRow,
  QueryBar,
  StatGrid,
  fieldGridColumns,
  fieldGridRows,
  statGridRows,
  usePaneFooter,
  usePaneTabs,
  useQueryBarSearch,
  type GridField,
  type QueryBarFilter,
} from "../../../../components";
import type { PaneProps } from "../../../../types/plugin";
import { useChartQueries, useFxRatesMap, useResolvedEntryValue } from "../../../../market-data/hooks";
import { buildChartKey } from "../../../../market-data/selectors";
import { useLiveTickerFinancials, useLiveTickerFinancialsMap } from "../../../../state/hooks/live-ticker-financials";
import { buildPortfolioFinancialsMap } from "../../../../market-data/portfolio-financials";
import { convertCurrency } from "../../../../utils/format";
import { formatReaderTime } from "../../../../utils/utc-time";
import {
  useAppDispatch,
  getFocusedCollectionId,
  getFocusedTickerSymbol,
  useAppSelector,
  usePaneInstance,
  usePaneSettingValue,
  usePaneStateValue,
  usePaneAppConfig,
} from "../../../../state/app/context";
import { usePortfolioAccountState } from "../portfolio-list/summary/live-accounts";
import { getSharedRegistry } from "../../../registry";
import { resolveTickerOpenTarget } from "../../../../tickers/open-target";
import { calculatePortfolioSummaryTotals } from "../portfolio-list/metrics";
import { resolvePortfolioNetLiquidation } from "../portfolio-list/account-metrics";
import { resolvePortfolioCash } from "../../../../portfolio/allocation";
import {
  buildTrackedCurrencies,
  getCollectionTickersFromConfig,
} from "../portfolio-list/pane/data";
import {
  applyKellyCommonAssumptions,
  buildKellyCurvePoints,
  buildSensitivityGrid,
  calculateExpectedLogGrowthAtFraction,
  calculateKellySizing,
  cloneKellyDrafts,
  getKellyCurveMaxFraction,
} from "./model";
import {
  DEFAULT_KELLY_DRAFTS,
  KELLY_PANE_MODES,
  type KellyPaneMode,
  type KellySizerDraft,
  type KellySizerModeDrafts,
  type PredictionMarketKellyAssumptions,
} from "./types";
import {
  clampKellyHistoryYears,
  estimateKellyHistoryInputs,
  KELLY_HISTORY_DEFAULT_YEARS,
  KELLY_HISTORY_MIN_PERIODS,
  kellyHistoryRequest,
  kellyTrailingHistoryRequest,
} from "./history";
import { historyReadUnanswered } from "../../../../time-series/calendar-month-returns";
import { formatKellySizingPrice, kellyCount, kellyCountMultiplier, kellyFxRate, kellySizingPrice } from "./units";
import { KELLY_PANE_ID } from "./constants";
import {
  buildKellyCurveXAxisLabels,
  isPlainShortcut,
} from "./view";
import {
  buildCommonFields,
  buildModeFields,
} from "./fields";
import type { StaticChartXMarker } from "../../../../components/chart/static";
import {
  KellyCurveSection,
  KellySensitivitySection,
  buildKellyHistoryItems,
  buildKellyResultItems,
} from "./sections";
import { resolveActivePortfolioId, resolveKellyBankroll } from "./portfolio";
import { getPortfolioPositionValue } from "../../../../portfolio/position-value";
import { useKellyCommonAssumptions } from "./state";
import { tf } from "../../../../i18n";

export function KellySizerPane({ focused, width, height }: PaneProps) {
  const paneInstance = usePaneInstance();
  const dispatch = useAppDispatch();
  const config = usePaneAppConfig();
  const activeCollectionId = useAppSelector((state) => getFocusedCollectionId(state));
  const focusedSymbol = useAppSelector((state) => getFocusedTickerSymbol(state));
  const [symbolOverride, setSymbolOverride] = usePaneStateValue<string | null>("symbol", null);
  const requestedSymbol = symbolOverride || paneInstance?.params?.symbol || focusedSymbol;
  const ticker = useAppSelector((state) => (requestedSymbol ? state.tickers.get(requestedSymbol) ?? null : null));
  const cachedFinancials = useAppSelector((state) => (requestedSymbol ? state.financials.get(requestedSymbol) ?? null : null));
  // Sizes are derived from the price; about one update a second keeps them
  // current without redrawing the curve and grid on every tick.
  const liveFinancials = useLiveTickerFinancials(requestedSymbol ?? null, ticker, { surface: "detail", visible: false, weight: 50 });
  const financials = liveFinancials ?? cachedFinancials;
  const tickersBySymbol = useAppSelector((state) => state.tickers);
  const cachedPortfolioFinancials = useAppSelector((state) => state.financials);
  const brokerAccounts = useAppSelector((state) => state.brokerAccounts);
  const commandBarOpen = useAppSelector((state) => state.commandBarOpen);
  const { nativePaneChrome } = useUiCapabilities();

  // A pane opened from a KELLY report (fn, shot) sizes from the ticker's own history, as the report does.
  const [reportYears] = usePaneSettingValue<number | null>("historyYears", null);
  const [reportBankroll] = usePaneSettingValue<number | null>("bankroll", null);
  const [mode, setMode] = usePaneStateValue<KellyPaneMode>("mode", reportYears != null ? "history" : "binary");
  const [historyYears, setHistoryYears] = usePaneStateValue<number>("historyYears", clampKellyHistoryYears(reportYears ?? KELLY_HISTORY_DEFAULT_YEARS));
  // History reads inputs off the ticker's monthly returns and sizes them as a binary bet.
  const sizingMode = mode === "history" ? "binary" : mode;
  // A narrow terminal bar has no room for the view switch beside the ticker,
  // price and account (plus the Side and Portfolio filters when shown), so
  // there `s` stays a footer hint.
  const viewInBar = nativePaneChrome || width >= 100
    + (mode === "prediction-market" ? 16 : 0)
    + (config.portfolios.length > 1 ? 12 : 0);
  const [drafts, setDrafts] = usePaneStateValue<KellySizerModeDrafts>("drafts", cloneKellyDrafts());
  const [showSensitivity, setShowSensitivity] = usePaneStateValue<boolean>("showSensitivity", false);
  const [selectedPortfolioId, setSelectedPortfolioId] = usePaneStateValue<string | null>("portfolioId", null);
  const [bankrollOverride, setBankrollOverride] = usePaneStateValue<number | null>(
    "bankrollOverride",
    typeof reportBankroll === "number" && reportBankroll > 0 ? reportBankroll : null,
  );
  const [currentValueOverride, setCurrentValueOverride] = usePaneStateValue<number | null>("currentValueOverride", null);
  const [selectedFieldIndex, setSelectedFieldIndex] = useState(0);
  const [activeInputId, setActiveInputId] = useState<string | null>(null);
  const { active: tickerSearchActive, focus: focusSearch, searchProps: tickerSearchProps } = useQueryBarSearch();
  const [tickerSearchQuery, setTickerSearchQuery] = useState(requestedSymbol ?? "");
  const [tickerSearchStatus, setTickerSearchStatus] = useState<string | null>(null);

  useEffect(() => {
    if (!tickerSearchActive) {
      setTickerSearchQuery(requestedSymbol ?? "");
    }
  }, [requestedSymbol, tickerSearchActive]);

  const activateInput = useCallback((inputId: string | null, fieldIndex?: number) => {
    if (typeof fieldIndex === "number") setSelectedFieldIndex(fieldIndex);
    setActiveInputId(inputId);
  }, []);

  const focusTickerSearch = useCallback(() => {
    focusSearch();
    activateInput(null);
  }, [activateInput, focusSearch]);

  const resolveTickerQuery = useCallback(async (query: string) => {
    const normalizedQuery = query.trim().toUpperCase();
    setTickerSearchQuery(normalizedQuery);
    if (!normalizedQuery || normalizedQuery === requestedSymbol) {
      setTickerSearchStatus(null);
      return;
    }

    const registry = getSharedRegistry();
    if (!registry) {
      setTickerSearchStatus("lookup unavailable");
      return;
    }

    setTickerSearchStatus("checking...");
    let target: Awaited<ReturnType<typeof resolveTickerOpenTarget>>;
    try {
      target = await resolveTickerOpenTarget({
        query: normalizedQuery,
        tickers: tickersBySymbol,
        dataProvider: registry.marketData,
        tickerRepository: registry.tickerRepository,
      });
    } catch (error) {
      // Without this the status is stuck on "checking..." and the rejection is unhandled.
      setTickerSearchStatus(error instanceof Error ? error.message : "lookup failed");
      return;
    }

    if (!target) {
      setTickerSearchStatus("not found");
      return;
    }

    dispatch({ type: "UPDATE_TICKER", ticker: target.ticker });
    if (target.created) {
      registry.events.emit("ticker:added", { symbol: target.symbol, ticker: target.ticker });
    }
    setSymbolOverride(target.symbol);
    setBankrollOverride(null);
    setCurrentValueOverride(null);
    setTickerSearchQuery(target.symbol);
    setTickerSearchStatus(null);
  }, [
    dispatch,
    requestedSymbol,
    setBankrollOverride,
    setCurrentValueOverride,
    setSymbolOverride,
    tickersBySymbol,
  ]);

  const activePortfolioId = resolveActivePortfolioId({
    requestedPortfolioId: selectedPortfolioId ?? paneInstance?.params?.portfolioId ?? null,
    activeCollectionId,
    symbol: requestedSymbol ?? null,
    ticker,
    config,
  });
  const activePortfolio = useMemo(
    () => config.portfolios.find((portfolio) => portfolio.id === activePortfolioId) ?? null,
    [activePortfolioId, config.portfolios],
  );
  const portfolioTickers = useMemo(
    () => activePortfolioId ? getCollectionTickersFromConfig(config, tickersBySymbol, activePortfolioId) : [],
    [activePortfolioId, config, tickersBySymbol],
  );
  const instrumentOptions = useMemo(() => ({ portfolioId: activePortfolioId }), [activePortfolioId]);
  // The bankroll is a sum, so the other positions stream in the background.
  const livePortfolioFinancials = useLiveTickerFinancialsMap(portfolioTickers, {
    surface: "portfolio",
    visible: false,
    weight: 20,
    instrumentOptions,
  });
  const portfolioFinancials = useMemo(
    () => buildPortfolioFinancialsMap(portfolioTickers, cachedPortfolioFinancials, livePortfolioFinancials, instrumentOptions),
    [portfolioTickers, cachedPortfolioFinancials, livePortfolioFinancials, instrumentOptions],
  );
  const hasPortfolioPosition = activePortfolioId && ticker?.metadata.positions.some(
    (position) => position.portfolio === activePortfolioId && position.shares !== 0,
  );
  const positionFinancials = hasPortfolioPosition
    ? portfolioFinancials.get(requestedSymbol!) ?? null
    : financials;
  const { accountState } = usePortfolioAccountState(activePortfolio, { brokerAccounts, config });
  // Cash entered by hand, in every currency it is held in, counts toward a manual portfolio's bankroll; a broker's is in its Net Liq.
  const manualCash = accountState ? null : resolvePortfolioCash(activePortfolio, null);
  const manualCashKey = manualCash?.balances.map((balance) => balance.currency).join(",") ?? "";
  const manualCashCurrencies = useMemo(() => (manualCashKey ? manualCashKey.split(",") : []), [manualCashKey]);
  // The sized ticker's own currency too: its units are counted at the base currency's rate to it.
  const sizedCurrency = positionFinancials?.quote?.currency || ticker?.metadata.currency || null;
  const trackedCurrencies = useMemo(
    () => [...buildTrackedCurrencies(portfolioTickers, portfolioFinancials, accountState, config.baseCurrency, manualCashCurrencies), sizedCurrency],
    [accountState, config.baseCurrency, manualCashCurrencies, portfolioFinancials, portfolioTickers, sizedCurrency],
  );
  const exchangeRates = useFxRatesMap(trackedCurrencies);
  const portfolioSummary = useMemo(
    () => calculatePortfolioSummaryTotals(
      portfolioTickers,
      portfolioFinancials,
      config.baseCurrency,
      exchangeRates,
      true,
      activePortfolioId,
    ),
    [activePortfolioId, config.baseCurrency, exchangeRates, portfolioFinancials, portfolioTickers],
  );
  // The broker's Net Liq in the base currency, moving with live quotes as in the portfolio header and PORT.
  const netLiquidation = resolvePortfolioNetLiquidation(
    portfolioSummary,
    accountState?.account,
    (value) => convertCurrency(value, accountState?.account.currency ?? "", config.baseCurrency, exchangeRates),
    accountState?.snapshotBasis,
  );
  const sourceBankroll = resolveKellyBankroll({
    netLiquidation,
    brokerPortfolio: !!activePortfolio?.brokerInstanceId,
    holdings: portfolioSummary.allocationHoldings ?? [],
    // Each balance converted once; one without a rate leaves the sum, and so the bankroll, unknown.
    cashValue: manualCash
      ? manualCash.balances.reduce((sum, balance) => sum + convertCurrency(balance.amount, balance.currency, config.baseCurrency, exchangeRates), 0)
      : null,
  });
  const sourceCurrentValue = getPortfolioPositionValue({
    ticker,
    financials: positionFinancials,
    portfolioId: activePortfolioId,
    baseCurrency: config.baseCurrency,
    exchangeRates,
  });
  const bankroll = bankrollOverride ?? sourceBankroll;
  const currentValue = currentValueOverride ?? sourceCurrentValue;
  const priceCurrency = positionFinancials?.quote?.currency || ticker?.metadata.currency || config.baseCurrency;
  const instrumentType = positionFinancials?.quote?.instrumentType ?? ticker?.metadata.assetCategory;
  // A future or option is counted in contracts, each worth its price times the contract's multiplier.
  const count = ticker
    ? kellyCount(ticker.metadata.ticker, ticker.metadata.exchange ?? "", instrumentType)
    : "shares";
  const sizingPrice = kellySizingPrice(positionFinancials?.quote, count, instrumentType);
  const price = sizingPrice?.value ?? null;
  const [contractMultiplier, setContractMultiplier] = useState<{ symbol: string; value: number | null } | null>(null);
  const tickerSymbol = ticker?.metadata.ticker ?? null;
  const tickerExchange = ticker?.metadata.exchange ?? "";
  useEffect(() => {
    if (count !== "contracts" || !tickerSymbol) return;
    let cancelled = false;
    void kellyCountMultiplier(tickerSymbol, count, { exchange: tickerExchange, instrumentType, currency: priceCurrency }).then((value) => {
      if (!cancelled) setContractMultiplier({ symbol: tickerSymbol, value });
    });
    return () => { cancelled = true; };
  }, [count, instrumentType, priceCurrency, tickerExchange, tickerSymbol]);
  const multiplier = count !== "contracts" ? 1 : contractMultiplier?.symbol === tickerSymbol ? contractMultiplier.value : null;
  // Counts divide a base-currency size by one count's value in that currency, at the rate the portfolio values holdings at.
  const rate = convertCurrency(1, priceCurrency, config.baseCurrency, exchangeRates);
  const basePrice = price == null || multiplier == null ? null : price * rate * multiplier;
  const unitPrice = basePrice != null && Number.isFinite(basePrice) && basePrice > 0 ? basePrice : null;
  const fx = kellyFxRate(priceCurrency, config.baseCurrency, unitPrice != null && bankroll > 0 ? rate : null);
  // The same daily closes, through the same request, as the KELLY report reads.
  const historyRequest = useMemo(
    () => mode === "history" && ticker
      ? kellyHistoryRequest({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange ?? "" }, historyYears)
      : null,
    [historyYears, mode, ticker?.metadata.exchange, ticker?.metadata.ticker],
  );
  const historyEntries = useChartQueries(historyRequest ? [historyRequest] : []);
  const datedEntry = historyRequest ? historyEntries.get(buildChartKey(historyRequest)) ?? null : null;
  // A source with no dated history answers from its trailing range, as the KELLY report does.
  const datedUnanswered = historyReadUnanswered(datedEntry);
  const trailingRequest = useMemo(
    () => datedUnanswered && ticker
      ? kellyTrailingHistoryRequest({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange ?? "" }, historyYears)
      : null,
    [datedUnanswered, historyYears, ticker?.metadata.exchange, ticker?.metadata.ticker],
  );
  const trailingEntries = useChartQueries(trailingRequest ? [trailingRequest] : []);
  const historyEntry = trailingRequest ? trailingEntries.get(buildChartKey(trailingRequest)) ?? null : datedEntry;
  const historyPoints = useResolvedEntryValue(historyEntry);
  const historyInputs = useMemo(
    () => historyPoints
      ? estimateKellyHistoryInputs(historyPoints, historyYears, { exchange: ticker?.metadata.exchange ?? "", symbol: ticker?.metadata.ticker })
      : null,
    [historyPoints, historyYears, ticker?.metadata.exchange, ticker?.metadata.ticker],
  );
  const rawActiveDraft = drafts[sizingMode] ?? DEFAULT_KELLY_DRAFTS[sizingMode];
  const { commonAssumptions, updateCommon } = useKellyCommonAssumptions(rawActiveDraft);
  const activeDraft = useMemo(() => {
    const draft = applyKellyCommonAssumptions(rawActiveDraft, commonAssumptions);
    if (mode !== "history") return draft;
    // Until the history loads there is no edge to size.
    return {
      ...draft,
      winProbability: historyInputs?.winProbability ?? 0,
      upsideReturn: historyInputs?.upsideReturn ?? 0,
      downsideReturn: historyInputs?.downsideReturn ?? 0,
    };
  }, [commonAssumptions, historyInputs, mode, rawActiveDraft]);

  const updateDraft = useCallback((patch: Partial<KellySizerDraft>) => {
    setDrafts((current) => ({
      ...cloneKellyDrafts(current),
      [sizingMode]: {
        ...(current[sizingMode] ?? DEFAULT_KELLY_DRAFTS[sizingMode]),
        ...patch,
      } as KellySizerDraft,
    }));
  }, [sizingMode, setDrafts]);

  const fields = useMemo<GridField[]>(
    () => mode === "history"
      ? [{
        id: "history:years",
        label: "Years",
        value: historyYears,
        valueText: String(historyYears),
        onValue: (value) => setHistoryYears(clampKellyHistoryYears(value)),
      }]
      : buildModeFields({ mode: sizingMode, draft: activeDraft, updateDraft }),
    [activeDraft, historyYears, mode, setHistoryYears, sizingMode, updateDraft],
  );
  const commonFields = useMemo(
    () => buildCommonFields({ common: commonAssumptions, updateCommon }),
    [commonAssumptions, updateCommon],
  );
  const contextFields = useMemo<GridField[]>(() => [
    {
      id: "context:bankroll",
      label: "Bankroll",
      value: bankroll,
      suffix: config.baseCurrency,
      onValue: (value) => setBankrollOverride(Math.max(0, value)),
      onClear: () => setBankrollOverride(null),
    },
    {
      id: "context:current",
      label: "Current",
      value: currentValue,
      suffix: config.baseCurrency,
      onValue: (value) => setCurrentValueOverride(Math.max(0, value)),
      onClear: () => setCurrentValueOverride(null),
    },
  ], [bankroll, config.baseCurrency, currentValue, setBankrollOverride, setCurrentValueOverride]);
  // Every input in the order the grid draws it: the keyboard walks this ring.
  const gridFields = useMemo(
    () => [...contextFields, ...commonFields, ...fields],
    [commonFields, contextFields, fields],
  );
  const selectedField = gridFields[Math.min(selectedFieldIndex, Math.max(0, gridFields.length - 1))] ?? null;
  const result = useMemo(
    () => calculateKellySizing({
      mode: sizingMode,
      draft: activeDraft,
      bankroll,
      currentValue,
      price: unitPrice,
    }),
    [activeDraft, bankroll, currentValue, unitPrice, sizingMode],
  );
  const sensitivity = useMemo(() => buildSensitivityGrid(sizingMode, activeDraft), [activeDraft, sizingMode]);
  const curveMaxFraction = useMemo(
    () => getKellyCurveMaxFraction(sizingMode, activeDraft, [
      result.currentFraction ?? 0,
      result.clippedFraction,
      result.fullKellyFraction,
    ]),
    [activeDraft, sizingMode, result.clippedFraction, result.currentFraction, result.fullKellyFraction],
  );
  const curvePoints = useMemo(
    () => buildKellyCurvePoints(sizingMode, activeDraft, curveMaxFraction),
    [activeDraft, curveMaxFraction, sizingMode],
  );
  const curveXAxisLabels = useMemo(() => buildKellyCurveXAxisLabels(curveMaxFraction), [curveMaxFraction]);
  const currentGrowth = useMemo(
    () => result.currentFraction == null
      ? null
      : calculateExpectedLogGrowthAtFraction(sizingMode, activeDraft, result.currentFraction),
    [activeDraft, sizingMode, result.currentFraction],
  );
  const targetGrowth = useMemo(
    () => calculateExpectedLogGrowthAtFraction(sizingMode, activeDraft, result.clippedFraction),
    [activeDraft, sizingMode, result.clippedFraction],
  );
  const curveMarkers = useMemo<StaticChartXMarker[]>(() => {
    if (!Number.isFinite(curveMaxFraction) || curveMaxFraction <= 0) return [];
    // Caps apply in turn, so with both binding the last one set the target.
    const targetLabel = result.clipReasons.at(-1)?.replace(/^max /, "") ?? "target";
    const markers: StaticChartXMarker[] = [
      ...(result.currentFraction == null ? [] : [{
        id: "current",
        xRatio: result.currentFraction / curveMaxFraction,
        label: "current",
        color: colors.textDim,
        lineChar: "┊",
      }]),
      {
        id: "target",
        xRatio: result.clippedFraction / curveMaxFraction,
        label: targetLabel === "target" ? "target" : `${targetLabel} cap`,
        color: colors.positive,
        lineChar: "┃",
      },
      {
        id: "full",
        xRatio: result.fullKellyFraction / curveMaxFraction,
        label: "full",
        color: colors.textMuted,
        lineChar: "│",
      },
    ];
    // Anything past the window edge would be drawn on top of the axis, so drop it.
    return markers.filter((marker) => Number.isFinite(marker.xRatio) && marker.xRatio >= 0 && marker.xRatio <= 1);
  }, [
    curveMaxFraction,
    result.clipReasons,
    result.clippedFraction,
    result.currentFraction,
    result.fullKellyFraction,
  ]);

  const toggleSensitivity = useCallback(() => {
    setShowSensitivity((current) => !current);
  }, [setShowSensitivity]);

  const editSelectedField = useCallback(() => {
    if (selectedField) activateInput(selectedField.id);
  }, [activateInput, selectedField]);

  useShortcut((event) => {
    if (!focused) return;
    if (commandBarOpen || event.defaultPrevented || event.propagationStopped) return;
    if (event.ctrl || event.meta || event.super || event.alt || event.targetEditable) return;

    if (isPlainShortcut(event, "s")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      toggleSensitivity();
      return;
    }
    if (isPlainShortcut(event, "/")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      focusTickerSearch();
      return;
    }
    // With no ticker there is no form on screen to edit.
    if (ticker && !activeInputId && isPlainShortcut(event, "e", "return", "enter")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      editSelectedField();
    }
  }, { enabled: focused });

  // A report or shot of the History tab is as of the last daily close it read, not when it ran.
  useRemoteUiNode(mode === "history" && historyInputs ? {
    role: "report-freshness",
    label: "History freshness",
    getMetadata: () => ({ asOf: historyInputs.latest }),
  } : null);
  // History mode says what it is waiting for, or why it has no inputs, before any sizing warning.
  const historyStatus = mode !== "history" || historyInputs ? null
    : historyEntry?.error ? { text: historyEntry.error.message, notice: tf("Price history could not be loaded, so the History inputs are blank: {reason}", { reason: historyEntry.error.message }), tone: "negative" as const }
      : historyPoints ? { text: `need ${KELLY_HISTORY_MIN_PERIODS} months with a gain and a loss`, notice: tf("The History inputs need {count} months with a gain and a loss.", { count: KELLY_HISTORY_MIN_PERIODS }), tone: "warning" as const }
        : { text: "loading history", notice: null, tone: "muted" as const };
  usePaneFooter(KELLY_PANE_ID, () => ({
    info: historyStatus
      ? [{ id: "history", ...(historyStatus.notice ? { notice: historyStatus.notice } : {}), parts: [{ text: historyStatus.text, tone: historyStatus.tone }] }]
      : result.warnings.length > 0
        ? [{ id: "warning", notice: result.warnings.join(" "), parts: [{ text: result.warnings[0]!, tone: "warning" as const }] }]
        : result.clipReasons.length > 0
          ? [{ id: "clip", parts: [{ text: `Clipped by the ${result.clipReasons.map((reason) => reason === "max loss" ? "loss cap" : "name cap").join(" and the ")}`, tone: "muted" as const }] }]
          : [],
    hints: [
      // Names the cell Enter or `e` edits, which the grid does not mark.
      ...(ticker && !activeInputId && selectedField ? [{ id: "edit", key: "e", label: `dit ${selectedField.label}`, onPress: editSelectedField }] : []),
      { id: "search", key: "/", label: "search", onPress: focusTickerSearch },
      ...(viewInBar ? [] : [{ id: "sensitivity", key: "s", label: showSensitivity ? "ensitivity off" : "ensitivity", onPress: toggleSensitivity }]),
    ],
  }), [activeInputId, editSelectedField, focusTickerSearch, historyStatus?.text, historyStatus?.tone, result.clipReasons, result.warnings, selectedField?.id, selectedField?.label, showSensitivity, ticker, toggleSensitivity, viewInBar]);

  const portfolioTabs = useMemo(
    () => config.portfolios.map((portfolio) => ({ label: portfolio.name, value: portfolio.id })),
    [config.portfolios],
  );
  const modeTabs = useMemo(() => KELLY_PANE_MODES.map((entry) => ({ label: entry.label, value: entry.id })), []);
  const selectMode = (nextMode: string) => {
    setMode(nextMode as KellyPaneMode);
    setSelectedFieldIndex(0);
    activateInput(null);
  };
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: modeTabs,
    activeValue: mode,
    onSelect: selectMode,
    focused: focused && !activeInputId,
    compact: true,
  });
  const gridColumns = fieldGridColumns(width);
  const gridRows = fieldGridRows(gridFields, gridColumns);
  const resultItems = [
    // History's inputs lead: the window and the monthly figures the sizes come from.
    ...(mode === "history" && historyInputs ? buildKellyHistoryItems(historyInputs) : []),
    ...buildKellyResultItems({
      result,
      count,
      baseCurrency: config.baseCurrency,
      currentGrowth,
      targetGrowth,
      width,
      columns: gridColumns,
    }),
  ];
  const resultRows = statGridRows(resultItems, width, gridColumns);
  const priceLine = sizingPrice ? formatKellySizingPrice(sizingPrice) : null;
  const splitPriceLine = sizingPrice?.asOf != null && priceLine != null && width < priceLine.length + 8;
  const priceRows = (priceLine ? splitPriceLine ? 2 : 1 : 0) + (fx ? 1 : 0);
  const bodyRows = Math.max(0, height - 1 - tabRows - gridRows - resultRows - priceRows);
  const chartHeight = showSensitivity ? 0 : bodyRows;
  const showChart = !showSensitivity && chartHeight >= 6 && curvePoints.length > 0;
  const meta = [
    portfolioTabs.length > 1 ? null : activePortfolio?.name ?? null,
    bankrollOverride != null || currentValueOverride != null ? "override" : null,
    tickerSearchStatus,
  ].filter(Boolean).join(" · ");
  const filters: QueryBarFilter[] = [];
  if (portfolioTabs.length > 1) {
    filters.push({
      id: "portfolio",
      label: "Portfolio",
      value: activePortfolioId ?? "",
      options: portfolioTabs,
      onChange: (portfolioId: string) => {
        setSelectedPortfolioId(portfolioId);
        setBankrollOverride(null);
        setCurrentValueOverride(null);
      },
    });
  }
  if (mode === "prediction-market") {
    // The contract side picks which payoff is sized, so it is a mode switch
    // beside the query rather than an input cell.
    const market = activeDraft as PredictionMarketKellyAssumptions;
    filters.push({
      id: "side",
      label: "Side",
      inline: true,
      value: market.side,
      options: [{ value: "yes", label: "YES" }, { value: "no", label: "NO" }],
      onChange: (side: string) => updateDraft({ side: side === "no" ? "no" : "yes" } as Partial<KellySizerDraft>),
    });
  }

  if (!requestedSymbol || !ticker) {
    return (
      <Box flexDirection="column" width={width} height={height} paddingX={1} paddingY={1}>
        <EmptyState title="No ticker selected." hint="Select a ticker or open with KELLY <ticker>." />
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
    >
      <QueryBar
        width={width}
        search={{
          value: tickerSearchQuery,
          onChange: (query) => {
            void resolveTickerQuery(query);
          },
          placeholder: "ticker",
          focused,
          ...tickerSearchProps,
          onActiveChange: (active) => {
            tickerSearchProps.onActiveChange(active);
            if (active) activateInput(null);
          },
          debounceMs: 500,
          normalizeValue: (value) => value.trim().toUpperCase(),
        }}
        filters={filters}
        view={viewInBar ? {
          value: showSensitivity ? "sensitivity" : "curve",
          options: [
            { value: "curve", label: "Curve" },
            { value: "sensitivity", label: "Sensitivity" },
          ],
          onChange: (value: string) => setShowSensitivity(value === "sensitivity"),
        } : undefined}
        meta={meta}
      />

      {tabStrip && <Box height={1} paddingX={1}>{tabStrip}</Box>}

      {sizingPrice && priceLine && (
        <Box flexDirection="column" paddingX={1} flexShrink={0}>
          <KeyValueRow label="Price" value={splitPriceLine ? formatKellySizingPrice({ ...sizingPrice, asOf: null }) : priceLine}
            labelWidth={6} width={width - 2} emphasis={false} />
          {splitPriceLine && sizingPrice.asOf != null && <KeyValueRow label="As of" value={formatReaderTime(sizingPrice.asOf)}
            labelWidth={6} width={width - 2} emphasis={false} />}
          {fx && <KeyValueRow label="FX rate" value={fx.text} labelWidth={7} width={width - 2} emphasis={false} />}
        </Box>
      )}

      <FieldGrid
        fields={gridFields}
        activeId={activeInputId}
        width={width}
        focused={focused}
        // Enter in a cell commits in place; the grid walks the cells with Tab.
        // Every cell is an input: the Side switch lives in the query bar.
        keyboard={!commandBarOpen}
        onActivate={(id) => {
          const index = gridFields.findIndex((field) => field.id === id);
          activateInput(id, index >= 0 ? index : undefined);
        }}
        onDeactivate={() => activateInput(null)}
      />

      <StatGrid items={resultItems} width={width} columns={gridColumns} />

      {showChart && (
        <KellyCurveSection
          width={width}
          height={chartHeight}
          points={curvePoints}
          xAxisLabels={curveXAxisLabels}
          curveMaxFraction={curveMaxFraction}
          markers={curveMarkers}
          focused={focused && !activeInputId}
        />
      )}

      {showSensitivity && (
        <KellySensitivitySection
          width={width}
          height={bodyRows}
          focused={focused && !activeInputId}
          sensitivity={sensitivity}
        />
      )}
    </Box>
  );
}
