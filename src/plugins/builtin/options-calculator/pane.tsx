import { unavailableText } from "../../../components/ui/status";
import { useCloudDisplayScope } from "../../../api-client/plan-access";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { delayedFooterSegment, FieldGrid, KeyValueRow, QueryBar, usePaneFooter, usePaneNoticeFooter, type GridField } from "../../../components";
import { CompositeChart } from "../../../components/chart/composite/composite-chart";
import { usePaneRefreshKey } from "../../../components/data-table/table-pane";
import { useAsyncResource, useInputCapture } from "../../../public/react";
import { useShortcut } from "../../../react/input";
import { useAppSelector, usePaneInstance, usePaneStateValue } from "../../../state/app/context";
import { colors } from "../../../theme/colors";
import type { PaneProps } from "../../../types/plugin";
import { Box, ScrollBox, Text } from "../../../ui";
import { MISSING_VALUE, formatNumber } from "../../../utils/format";
import { isPlainKey } from "../../../utils/keyboard";
import { OPTIONS_CALCULATOR_PANE_ID, describeDraftProblem, draftFromParams, reconcileOptionCalcDraft, updateOptionCalcDraft, type OptionCalcDraft } from "./model";
import { buildQuoteKey, resolveEntryData } from "../../../market-data/selectors";
import { liveQuoteFormatOptions } from "../../../market-data/market/format";
import { useLiveQuoteEntries } from "../../../state/hooks/quote-streaming";
import type { QuoteSubscriptionTarget } from "../../../types/data-provider";
import { buildOptionQuoteKey, freshOptionQuote, OPTIONS_QUOTE_EXCHANGE } from "../options/live-quotes";
import { useLiveStreamingSetting } from "../../../state/hooks/live-streaming";
import { daysToExpiryFrom, optionMid, solveImpliedVolatility, valueOption, type OptionSide } from "../shared/volatility";
import { useThrottledValue } from "../shared/volatility/live-session";
import { valueBinomialOption, solveBinomialImpliedVolatility, effectiveBinomialSteps } from "./binomial";
import { draftFromCalculatorInputs, parseCashDividends } from "./inputs";
import { calculatorSurfaceCopy, loadCalculatorSurfaceVol } from "./surface";
import { loadContractPremiumHistory, premiumSeries } from "./premium-history";
import type { ResolvedSeries } from "../../../time-series/types";
import { OptionQuoteContext, optionQuoteContextHeight } from "../options/quote-context";
import { useCalculatorEvidence, CALCULATOR_IGNORED_DIVIDENDS_NOTICE, type CalculatorScreenshotSnapshot } from "./evidence";
import { calculatorValuationText, chainIvText } from "./valuation";
import { timestampFooterSegment } from "../../../components/layout/pane/footer/freshness";

const SIDE_OPTIONS = [
  { label: "Call", value: "call" },
  { label: "Put", value: "put" },
];
const MODEL_OPTIONS = [
  { label: "European BS", short: "Euro BS", value: "european" },
  { label: "American CRR", short: "Amer CRR", value: "american" },
];
const IV_SOURCE_OPTIONS = [
  { label: "Input", value: "input" },
  { label: "Surface", value: "surface" },
];

function formatSigned(value: number | undefined, decimals: number): string {
  if (value == null) return MISSING_VALUE;
  return `${value > 0 ? "+" : ""}${formatNumber(value, decimals)}`;
}

export function OptionsCalculatorPane({ focused, width, height }: PaneProps) {
  const paneInstance = usePaneInstance();
  const displayScope = useCloudDisplayScope();
  const screenshotSnapshot = paneInstance?.settings?.calculatorSnapshot as CalculatorScreenshotSnapshot | undefined;
  const seedResult = useMemo(() => {
    if (screenshotSnapshot?.draft) return { draft: screenshotSnapshot.draft,
      dividendText: (screenshotSnapshot.draft.dividends ?? []).map(({ days, amount }) => `${days}:${amount}`).join(";"), error: null };
    const params = paneInstance?.params ?? {};
    const { dividends, ...inputs } = { model: params.model, steps: params.steps,
      volSource: params.volSource, dividends: params.dividends, ...paneInstance?.settings };
    // Keep the raw schedule editable even when invalid. Only the American
    // calculation consumes it, including when first opened from settings.
    const dividendText = dividends == null ? "" : String(dividends);
    try { return { draft: draftFromCalculatorInputs(inputs, draftFromParams(params)), dividendText, error: null }; }
    catch (error) { return { draft: draftFromParams(params), dividendText, error: error instanceof Error ? error.message : String(error) }; }
  }, [paneInstance?.params, paneInstance?.settings, screenshotSnapshot]);
  const seed = seedResult.draft;
  const [seedError, setSeedError] = useState(seedResult.error);
  const [storedDraft, setDraft] = usePaneStateValue<OptionCalcDraft>("draft", seed);
  const draft = useMemo(() => reconcileOptionCalcDraft(storedDraft, seed), [storedDraft, seed]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const commandBarOpen = useAppSelector((state) => state.commandBarOpen);
  const american = draft.pricingModel === "american";
  const surfaceSource = draft.volSource === "surface";
  const [dividendText, setDividendText] = usePaneStateValue("dividendText", seedResult.dividendText);
  const [symbolText, setSymbolText] = useState(draft.symbol);
  const dividendInput = useMemo(() => {
    try { return { dividends: parseCashDividends(dividendText, draft.daysToExpiry), error: null }; }
    catch (error) { return { dividends: [], error: error instanceof Error ? error.message : String(error) }; }
  }, [dividendText, draft.daysToExpiry]);
  useInputCapture(focused && (activeFieldId === "symbol" || activeFieldId === "dividends"));
  const surfaceRequest = { symbol: draft.symbol, spot: draft.spot, strike: draft.strike, daysToExpiry: draft.daysToExpiry };
  const controller = useRef<AbortController | null>(null);
  const loadSurface = useCallback(async (force: boolean) => {
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort;
    return loadCalculatorSurfaceVol({ symbol: draft.symbol, spot: draft.spot, strike: draft.strike, daysToExpiry: draft.daysToExpiry,
      signal: abort.signal, forceRefresh: force });
  }, [draft.symbol, draft.spot, draft.strike, draft.daysToExpiry]);
  const surfaceResource = useAsyncResource(surfaceSource && !!draft.symbol && !screenshotSnapshot && displayScope !== null ? loadSurface : null, {
    savedCopy: calculatorSurfaceCopy(displayScope, surfaceRequest),
    shouldSave: (surface) => surface.volatility !== null && surface.error === null,
  });
  useEffect(() => () => controller.current?.abort(), [loadSurface, surfaceSource]);
  const surface = screenshotSnapshot ? screenshotSnapshot.surface : surfaceResource.data;
  // A calculator opened on a chain contract follows that contract and its
  // underlying until the user edits the price, the contract or the spot:
  // any edit is theirs and ends the link for that input.
  const liveStreaming = useLiveStreamingSetting();
  const reference = draft.marketReference;
  const contractSymbol = screenshotSnapshot ? null : reference?.contractSymbol ?? null;
  const loadPremium = useCallback(async () => {
    if (!contractSymbol) return [];
    return loadContractPremiumHistory(contractSymbol);
  }, [contractSymbol]);
  const premiumResource = useAsyncResource(contractSymbol && displayScope !== null ? loadPremium : null, {
    savedCopy: displayScope === null ? null : { key: ["calculator-premium", displayScope, draft.symbol, OPTIONS_QUOTE_EXCHANGE, contractSymbol, "1day", 400] },
  });
  const priceLinked = !screenshotSnapshot && !!draft.marketPriceSource && !!reference && !!draft.symbol;
  const spotLinked = priceLinked && draft.spot === seed.spot;
  // One stable subscription while the price is linked: dropping the
  // underlying when only the spot is edited would restart the contract's
  // freshness window and briefly fall back to the saved observation.
  const liveTargets = useMemo<QuoteSubscriptionTarget[]>(() => !priceLinked ? [] : [
    { symbol: draft.symbol, exchange: "", route: "provider", surface: "options", visible: true, selected: true, weight: 90 },
    { symbol: reference!.contractSymbol, exchange: OPTIONS_QUOTE_EXCHANGE, surface: "options", visible: true, selected: true, weight: 90 },
  ], [priceLinked, draft.symbol, reference?.contractSymbol]);
  const { entries: liveEntries, freshnessNow, subscriptionStartedAt } = useLiveQuoteEntries(liveTargets, { liveStreaming });
  // American trees solve IV by repeated valuation, so their live inputs move at most twice a second.
  const liveInputs = useThrottledValue(useMemo(() => {
    if (!priceLinked || !reference) return null;
    const spotQuote = spotLinked ? resolveEntryData(liveEntries.get(buildQuoteKey({ symbol: draft.symbol, exchange: "" }))) : null;
    const spot = spotQuote && !spotQuote.stale && spotQuote.price > 0 && Number.isFinite(spotQuote.price) ? spotQuote.price : null;
    const quote = freshOptionQuote(liveEntries.get(buildOptionQuoteKey(reference.contractSymbol)),
      { now: Math.max(freshnessNow, Date.now()), subscriptionStartedAt });
    // The link needs a fresh contract quote: a live spot against the saved
    // option price would solve a wrong IV and present the snapshot as live.
    // A known stale spot likewise keeps the whole calculator on the snapshot.
    if (!quote || (spotQuote != null && spot == null)) return null;
    const mid = quote.bid != null && quote.ask != null ? optionMid({ bid: quote.bid, ask: quote.ask }) : null;
    const trade = quote.lastTradePrice != null && quote.lastTradePrice > 0 && quote.lastTradeTime != null
      && quote.lastTradeTime >= reference.lastTradeDate * 1000 ? { price: quote.lastTradePrice, time: quote.lastTradeTime } : null;
    const price = draft.marketPriceSource === "mid" ? mid : trade?.price ?? null;
    return { spot, price, delayed: (spotQuote != null && spotQuote.dataSource !== "live") || quote.dataSource !== "live",
      reference: { ...reference, bid: quote.bid ?? reference.bid, ask: quote.ask ?? reference.ask,
        lastPrice: trade?.price ?? reference.lastPrice, lastTradeDate: trade ? trade.time / 1000 : reference.lastTradeDate,
        ...(trade && trade.time > reference.lastTradeDate * 1000 ? { lastStale: undefined } : {}),
        lastUpdated: quote.lastUpdated } };
  }, [priceLinked, spotLinked, reference, liveEntries, draft.symbol, draft.marketPriceSource, freshnessNow, subscriptionStartedAt]),
  draft.pricingModel === "american" ? 500 : 0, `${draft.symbol}|${reference?.contractSymbol ?? ""}`);
  const linkedDraft = useMemo(() => !liveInputs ? draft : { ...draft,
    spot: liveInputs.spot ?? draft.spot,
    marketPrice: liveInputs.price ?? draft.marketPrice,
    // The contract's remaining time runs with the clock while its price is live.
    daysToExpiry: liveInputs.price != null && reference ? daysToExpiryFrom(reference.expiration, Date.now()) : draft.daysToExpiry,
    marketReference: liveInputs.reference }, [draft, liveInputs, reference]);
  // A spot that follows the underlying keeps the underlying's decimals, so a
  // tick on a whole dime shows 910.10 rather than 910.1. A typed spot shows as typed.
  const underlyingQuote = spotLinked ? resolveEntryData(liveEntries.get(buildQuoteKey({ symbol: draft.symbol, exchange: "" }))) : null;
  const spotText = spotLinked
    ? linkedDraft.spot.toFixed(liveQuoteFormatOptions(underlyingQuote, underlyingQuote?.currency ?? reference?.currency).fixedFractionDigits ?? 2)
    : String(linkedDraft.spot);
  const daysRunning = liveInputs?.price != null && !!reference;
  const effectiveDraft = useMemo(() => ({ ...linkedDraft, dividends: dividendInput.dividends,
    volatility: surfaceSource && surface?.volatility != null ? surface.volatility : linkedDraft.volatility }), [linkedDraft, dividendInput.dividends, surfaceSource, surface?.volatility]);

  const updateDraft = useCallback((patch: Partial<OptionCalcDraft>) => {
    setSeedError(null);
    setDraft((current) => updateOptionCalcDraft(reconcileOptionCalcDraft(current, seed), patch));
  }, [seed, setDraft]);

  const fields = useMemo<GridField[]>(() => [
    { id: "spot", label: "Spot", value: linkedDraft.spot, valueText: spotText, onValue: (value) => updateDraft({ spot: value }) },
    { id: "strike", label: "Strike", value: draft.strike, valueText: String(draft.strike), onValue: (value) => updateDraft({ strike: value }) },
    {
      id: "days",
      label: "Days",
      value: linkedDraft.daysToExpiry,
      // Keep intraday expiry visible; rounding six hours to "0 d" makes a
      // live contract appear expired while its time value is still priced.
      // Days that run with the clock keep all four decimals from tick to tick.
      valueText: linkedDraft.daysToExpiry > 0 && linkedDraft.daysToExpiry < 0.0001
        ? "<0.0001"
        : daysRunning
          ? linkedDraft.daysToExpiry.toFixed(4)
          : Number.isInteger(linkedDraft.daysToExpiry)
            ? String(linkedDraft.daysToExpiry)
            : String(Number(linkedDraft.daysToExpiry.toFixed(4))),
      suffix: "d",
      onValue: (value) => updateDraft({ daysToExpiry: Math.max(0, value) }),
    },
    { id: "volatility", label: surfaceSource ? "Fit IV" : "Vol", value: effectiveDraft.volatility, valueText: surfaceSource && surface?.volatility == null ? MISSING_VALUE : undefined, percent: true, onValue: (value) => updateDraft({ volatility: Math.max(0, value), volSource: "input" }) },
    { id: "rate", label: "Rate", value: draft.rate, percent: true, allowNegative: true, onValue: (value) => updateDraft({ rate: value }) },
    { id: "dividendYield", label: "Div yld", value: draft.dividendYield, percent: true, onValue: (value) => updateDraft({ dividendYield: value }) },
    {
      id: "marketPrice",
      label: draft.marketPriceSource === "mid" ? "Mid" : draft.marketPriceSource === "last" ? "Last" : draft.marketPrice > 0 ? "Input" : "Market",
      value: linkedDraft.marketPrice,
      // A linked mid or last streams, so it keeps fixed decimals; a mid of two
      // penny quotes can land on a half cent, so it keeps three.
      valueText: draft.marketPriceSource === "mid" ? linkedDraft.marketPrice.toFixed(3)
        : draft.marketPriceSource === "last" ? linkedDraft.marketPrice.toFixed(2)
          : String(Number(linkedDraft.marketPrice.toPrecision(12))),
      // Clearing the field is how a standalone user says "no market price".
      onValue: (value) => updateDraft({ marketPrice: Math.max(0, value), marketPriceSource: undefined }),
      onClear: () => updateDraft({ marketPrice: 0, marketPriceSource: undefined }),
    },
    ...(american ? [{ id: "steps", label: "Steps", value: draft.steps ?? 400, valueText: String(draft.steps ?? 400),
      onValue: (value: number) => updateDraft({ steps: value }) }] : []),
  ], [draft, linkedDraft, spotText, daysRunning, updateDraft, american, surfaceSource, effectiveDraft.volatility, surface?.volatility]);

  const calculation = useMemo(() => {
    const unavailable = seedError ?? (american ? dividendInput.error : null)
      ?? (surfaceSource && !draft.symbol ? "Choose an underlying ticker for surface IV." : null)
      ?? (surfaceSource && !surfaceResource.loading && surface?.volatility == null ? surface?.error ?? surfaceResource.error ?? unavailableText("Surface IV") : null);
    if (unavailable || surfaceSource && surface?.volatility == null) {
      return { valuation: null, implied: { volatility: null, note: null }, problem: unavailable };
    }
    try {
      const options = { exercise: "american" as const, steps: draft.steps ?? 400, dividends: dividendInput.dividends };
      return { valuation: american ? valueBinomialOption(effectiveDraft, options) : valueOption(effectiveDraft),
        effectiveSteps: american ? effectiveBinomialSteps(effectiveDraft, options) : null,
        implied: american ? solveBinomialImpliedVolatility(effectiveDraft, effectiveDraft.marketPrice, options)
          : solveImpliedVolatility(effectiveDraft, effectiveDraft.marketPrice), problem: describeDraftProblem(effectiveDraft) };
    } catch (error) {
      return { valuation: null, implied: { volatility: null, note: null }, problem: error instanceof Error ? error.message : String(error) };
    }
  }, [effectiveDraft, american, draft.steps, dividendInput, surfaceSource, surface,
    surfaceResource.loading, surfaceResource.error, seedError]);
  const { valuation, implied, problem, effectiveSteps } = calculation;
  const notices = useMemo(() => [...(surfaceSource ? surface?.warnings ?? [] : []),
    ...(!american && dividendInput.dividends.length ? [CALCULATOR_IGNORED_DIVIDENDS_NOTICE] : [])],
  [surfaceSource, surface?.warnings, american, dividendInput.dividends]);
  useCalculatorEvidence({ draft: effectiveDraft, valuation, implied, surface: surfaceSource ? surface : null,
    effectiveSteps, loading: surfaceSource && surfaceResource.loading, error: problem, notices });
  const setModel = (model: string) => { updateDraft({ pricingModel: model as "european" | "american" }); setActiveFieldId(null); };
  const setVolSource = (source: string) => {
    updateDraft({ volSource: source as "input" | "surface" });
    if (source === "surface" && !draft.symbol) setActiveFieldId("symbol");
  };
  const commitSymbol = (symbol: string) => { updateDraft({ symbol: symbol.trim().toUpperCase() }); setActiveFieldId(null); };
  // Leaving the underlying cell by any route (click, Tab, Esc) applies it.
  const previousActiveField = useRef(activeFieldId);
  useEffect(() => {
    const previous = previousActiveField.current;
    previousActiveField.current = activeFieldId;
    if (previous === "symbol" && activeFieldId !== "symbol") {
      const next = symbolText.trim().toUpperCase();
      if (next !== draft.symbol) updateDraft({ symbol: next });
    }
  }, [activeFieldId, draft.symbol, symbolText, updateDraft]);


  const setSide = useCallback((side: OptionSide) => updateDraft({ side }), [updateDraft]);
  const selectedField = fields[Math.min(selectedIndex, fields.length - 1)] ?? null;
  const editSelectedField = useCallback(() => setActiveFieldId(selectedField?.id ?? null), [selectedField?.id]);
  const editSymbol = useCallback(() => { setSymbolText(draft.symbol); setActiveFieldId("symbol"); }, [draft.symbol]);

  // Enter or `e` starts editing, Enter in a cell commits and keeps the exact
  // number in view. While a cell is being edited the grid has the keyboard:
  // Tab walks the number cells, and Tab or Esc leaves (and commits) any cell.
  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped) return;
    if (activeFieldId !== null || event.targetEditable) return;
    const consume = () => { event.preventDefault(); event.stopPropagation(); };
    if (isPlainKey(event, "left", "right")) {
      consume();
      setSide(event.name === "left" ? "call" : "put");
    } else if (isPlainKey(event, "enter", "return", "e")) {
      consume();
      editSelectedField();
    } else if (isPlainKey(event, "m")) {
      consume();
      setModel(american ? "european" : "american");
    } else if (isPlainKey(event, "v")) {
      consume();
      setVolSource(surfaceSource ? "input" : "surface");
    } else if (isPlainKey(event, "t")) {
      consume();
      editSymbol();
    } else if (american && isPlainKey(event, "d")) {
      consume();
      setActiveFieldId("dividends");
    }
  }, {
    allowEditable: true,
    enabled: focused && !commandBarOpen,
    phase: "before",
    scope: "options-calculator:fields",
  });

  usePaneRefreshKey(() => { surfaceResource.reload(); }, { focused: focused && !commandBarOpen && surfaceSource && activeFieldId === null });
  usePaneFooter(OPTIONS_CALCULATOR_PANE_ID, () => ({
    info: [
      ...(problem ? [{ id: "input", parts: [{ text: problem, tone: "warning" as const }] }] : []),
      ...(implied.note ? [{ id: "iv", parts: [{ text: implied.note, tone: "warning" as const }] }] : []),
      ...(surfaceSource && surfaceResource.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading surface", tone: "muted" as const }] }] : []),
      ...[surfaceSource ? timestampFooterSegment("surface-asof", "surface as of", surface?.asOf) : null].filter((segment) => segment !== null),
      ...(effectiveSteps && effectiveSteps !== (draft.steps ?? 400) ? [{ id: "refined", parts: [{ text: `tree refined to ${effectiveSteps} steps`, tone: "muted" as const }] }] : []),
      ...(liveInputs?.delayed ? [delayedFooterSegment({ id: "market", detail: "Delayed market inputs" })] : []),
    ],
    hints: activeFieldId ? [] : [
      // Names the cell Enter or `e` edits, which the grid does not mark.
      ...(selectedField ? [{ id: "edit", key: "e", label: `dit ${selectedField.label}`, onPress: editSelectedField }] : []),
      { id: "model", key: "m", label: "odel", onPress: () => setModel(american ? "european" : "american") },
      { id: "vol-source", key: "v", label: "ol source", onPress: () => setVolSource(surfaceSource ? "input" : "surface") },
      // Not `u`: that installs an app update.
      { id: "underlying", key: "t", label: "icker", title: "Edit Underlying", onPress: editSymbol },
      ...(american ? [{ id: "dividends", key: "d", label: "ividends", onPress: () => setActiveFieldId("dividends") }] : []),
    ],
  }), [implied.note, problem, american, surfaceSource, surfaceResource.loading, surface, activeFieldId, draft.symbol, draft.steps, effectiveSteps, liveInputs?.delayed, !!liveInputs, selectedField?.id, selectedField?.label, editSelectedField, editSymbol]);

  const gridFields: GridField[] = [
    // The text cells are not Tab stops: Tab leaves them, applying what was typed.
    { id: "symbol", kind: "text", label: "Underlying", valueText: symbolText, placeholder: "ticker", tabStop: false,
      onText: (value) => setSymbolText(value.toUpperCase()) },
    ...fields,
    ...(american ? [{ id: "dividends", kind: "text" as const, label: "Dividends", wide: true, tabStop: false, valueText: dividendText,
      placeholder: "day:amount; e.g. 30:0.25;90:0.25", onText: setDividendText }] : []),
  ];
  // Each paired metric needs room for its label, value and complete unit.
  const pairMetrics = width >= 82;
  // Leave a column for the native scrollbar beside the result body's padding.
  const resultWidth = Math.max(1, width - 3);
  const metricWidth = pairMetrics ? Math.floor(resultWidth / 2) : resultWidth;
  const trailingMetricWidth = pairMetrics ? Math.max(1, resultWidth - metricWidth) : metricWidth;
  // A snapshot is valued at the time its quotes were taken, and says so; a live price runs the days with the clock instead.
  // The chain's IV is said beside the one this mid gives when they differ, with why.
  const valuationNotes = [
    ...(draft.valuation && !daysRunning ? [calculatorValuationText(draft.valuation, linkedDraft.spot)] : []),
    ...(draft.chainIv && !liveInputs ? [chainIvText(draft.chainIv, draft.strike, implied.volatility, !american)] : []),
  ].filter((line): line is string => !!line);
  const referenceHeight = optionQuoteContextHeight(linkedDraft.marketReference, resultWidth, Number.POSITIVE_INFINITY, !liveInputs, valuationNotes);

  return (
    <Box flexDirection="column" width={width} height={height}>
      <SurfaceNotices notices={notices} focused={focused} />
      <QueryBar
        width={width}
        filters={[
          { id: "side", label: "Type", inline: true, value: draft.side, options: SIDE_OPTIONS, onChange: (value: string) => setSide(value as OptionSide) },
          { id: "model", label: "Model", inline: true, value: american ? "american" : "european", options: MODEL_OPTIONS, onChange: setModel },
          { id: "iv", label: "IV", inline: true, value: surfaceSource ? "surface" : "input", options: IV_SOURCE_OPTIONS, onChange: setVolSource },
        ]}
      />
      <FieldGrid
        fields={gridFields}
        activeId={activeFieldId}
        width={width}
        focused={focused}
        keyboard={!commandBarOpen}
        onActivate={(id) => {
          const index = fields.findIndex((field) => field.id === id);
          if (index >= 0) setSelectedIndex(index);
          if (id === "symbol" && activeFieldId !== "symbol") setSymbolText(draft.symbol);
          setActiveFieldId(id);
        }}
        onDeactivate={() => activeFieldId === "symbol" ? commitSymbol(symbolText) : setActiveFieldId(null)}
      />
      <Box height={1} />

      <ScrollBox id="options-calculator-results" flexGrow={1} flexBasis={0} minHeight={0} scrollY focusable={false}>
        {referenceHeight > 0 && <Box paddingX={1} height={referenceHeight} flexShrink={0}>
          <OptionQuoteContext reference={linkedDraft.marketReference} width={resultWidth} height={referenceHeight} snapshot={!liveInputs}
            scrollable={false} notes={valuationNotes} />
        </Box>}
        {contractSymbol ? (
          <ContractPremiumChart
            series={premiumSeries(premiumResource.data ?? [], colors.positive)}
            loading={premiumResource.loading && !premiumResource.data}
            unavailable={premiumResource.error != null && !premiumResource.data}
            width={resultWidth}
            focused={focused}
          />
        ) : null}

        <Box flexDirection={pairMetrics ? "row" : "column"} paddingX={1}>
          <KeyValueRow
            label="Model"
            value={valuation ? formatNumber(valuation.price, 4) : MISSING_VALUE}
            detail="per unit"
            color={colors.textBright}
            width={metricWidth}
          />
          <KeyValueRow
            label="Implied IV"
            value={implied.volatility != null ? `${formatNumber(implied.volatility * 100, 2)}%` : MISSING_VALUE}
            detail={implied.volatility != null ? draft.marketPriceSource === "mid" ? "from mid"
              : draft.marketPriceSource === "last" ? "from last" : "from input" : undefined}
            color={implied.volatility != null ? colors.positive : colors.textDim}
            width={trailingMetricWidth}
          />
        </Box>

        <Box flexDirection="column" paddingX={1}>
          <Box flexDirection={pairMetrics ? "row" : "column"}>
            <KeyValueRow label="Delta" value={formatSigned(valuation?.delta, 4)} width={metricWidth} />
            <KeyValueRow label="Gamma" value={valuation ? formatNumber(valuation.gamma, 4) : MISSING_VALUE} width={trailingMetricWidth} />
          </Box>
          <Box flexDirection={pairMetrics ? "row" : "column"}>
            <KeyValueRow label="Theta" value={formatSigned(valuation?.thetaPerDay, 4)} detail="per day" width={metricWidth} />
            <KeyValueRow label="Vega" value={valuation ? formatNumber(valuation.vegaPerPoint, 4) : MISSING_VALUE} detail="per vol pt" width={trailingMetricWidth} />
          </Box>
          <KeyValueRow label="Rho" value={formatSigned(valuation?.rhoPerPoint, 4)} detail="per rate pt" width={metricWidth} />
        </Box>
      </ScrollBox>
    </Box>
  );
}

const PREMIUM_CHART_ROWS = 8;

function ContractPremiumChart({
  series,
  loading,
  unavailable,
  width,
  focused,
}: {
  series: ResolvedSeries[];
  loading: boolean;
  unavailable: boolean;
  width: number;
  focused: boolean;
}) {
  const empty = unavailable ? unavailableText("Premium history") : series.length < 1 ? "No premium history." : undefined;
  return (
    <Box flexDirection="column" paddingX={1} height={PREMIUM_CHART_ROWS} flexShrink={0}>
      {empty && !loading ? (
        <Text fg={colors.textDim}>{empty}</Text>
      ) : (
        <CompositeChart
          series={series}
          panels={[{ id: "main" }]}
          width={width}
          height={PREMIUM_CHART_ROWS}
          focused={focused}
          navigable={false}
          remoteKind="option-premium-history"
          formatValue={(value) => formatNumber(value, 2)}
          emptyMessage={loading ? "Loading..." : "No premium history."}
        />
      )}
    </Box>
  );
}

function SurfaceNotices({ notices, focused }: { notices: string[]; focused: boolean }) {
  usePaneNoticeFooter({ registrationId: "ovme-surface-notices", notices, focused });
  return null;
}
