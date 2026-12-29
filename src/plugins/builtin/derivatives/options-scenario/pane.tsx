import { dayCell, formatDay } from "../../../../components/ui/day-cell";
import { MISSING_VALUE, signedFixed, formatFixed } from "../../../../utils/format";
import { optionsListingCoverageTitle } from "../../../../market-data/options-alternatives";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { splitDelayedStatus, Button, ChoiceDialog, confirmDialog, DataTableView, EmptyState, PageStackView, PaneStatusBody, QueryBar, StatGrid, statGridRows,
  usePaneFooter, usePaneNoticeFooter, usePaneTabs, type DataTableColumn, type SelectControl, type StatItem } from "../../../../components";
import { useAsyncResource, useInputCapture, usePaneInstance, usePaneSettingValue, usePaneTicker,
  usePluginAppActions, usePluginPaneState, usePluginState, useShortcut } from "../../../../public/react";
import { usePaneAppConfig } from "../../../../state/app/context";
import { usePluginBrokerActions, usePluginTickerActions, useAssetData } from "../../../runtime";
import { brokerCanTrade, brokerCanTradeStrategy, openTradeTicket } from "../../broker/broker-trading/command";
import { MAX_STRATEGY_LEGS, strategyFromLegs } from "../../broker/broker-trading/strategy";
import { optionContractName, resolveOptionsTarget } from "../../../../utils/options";
import { Box, ScrollBox } from "../../../../ui";
import { useDialogState, useDialog, type PromptContext } from "../../../../ui/dialog";
import type { PaneProps } from "../../../../types/plugin";
import { useThemeColors } from "../../../../theme/theme-context";
import { blendHex } from "../../../../theme/color-utils";
import { buildQuoteKey, resolveEntryData } from "../../../../market-data/selectors";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import type { QuoteSubscriptionTarget } from "../../../../types/data-provider";
import { optionMid } from "../../shared/volatility";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { isPlainKey } from "../../../../utils/keyboard";
import { nextHeaderSort, type SortDirection } from "../../../../utils/sort-values";
import { buildOptionQuoteKey, freshOptionQuote, OPTIONS_QUOTE_EXCHANGE } from "../options/live-quotes";
import { liveScenarioPosition, scenarioLegContractSymbol } from "./live";
import { ScenarioPayoffChart } from "./charts";
import { ScenarioLegEditor, ScenarioSaveForm, ScenarioInputsForm } from "./editor";
import { alignedOptionQuoteTime, loadScenarioMarket, scenarioControlsFromSettings, scenarioPositionFromSettings, scenarioSpotBasis, scenarioSpotStamp, scenarioSpotStampVariants, suppliedScenarioInputs,
  type ScenarioMarketSnapshot } from "./client";
import { earlierOptionSession, scenarioFreshness, scenarioQuoteTime } from "./freshness";
import { loadScenarioFx, scenarioMoneyTotals, scenarioNeedsFx } from "./base-totals";
import { baseConversionLabel } from "../../../../cli/base-conversion-label";
import { cashSecuredPut, cspStatItems, loadNextEarningsDate } from "./csp";
import { collarStatItems, scenarioCollar } from "./collar";
import { isUsOptionsClosed } from "../../shared/volatility/live-session";
import { extendedSession, formatSpotTime, latestOptionSpot } from "../options/model-spot";
import { closeSurfaceTag } from "../vol-surface/stored";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { buildScenario, currencyLabel, EMPTY_POSITION_TITLE, formatCloseSurfaceLegsSummary, scenarioCurrency, scenarioDateLabels, scenarioDayText, scenarioValueUnit, UNKNOWN_CURRENCY, type ScenarioLeg, type ScenarioPosition,
  type ScenarioControls, validatePosition } from "./model";
import { EMPTY_SAVED_STRATEGIES, restoreSavedStrategies, scenarioVixExpiration, withScenarioLeg, type SavedScenarioStrategy } from "./state";
import { useScenarioEvidence } from "./evidence";
import { hedgeStatItems, scenarioHedgeBudget, seededLegQuotes, type HedgeQuote } from "./hedge";
import { expiryIsoDate, isLiveOptionExpiry, readOptionExpiration } from "../../../../utils/option-expiry";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { logFailure } from "../../../../utils/log-failure";
import { errorMessage } from "../../../../utils/errors";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { formatReaderClockLabel, readerDate } from "../../../../utils/utc-time";

const EMPTY_ERRORS: string[] = [];
const TABS = [{ value: "payoff", label: "Payoff" }, { value: "grid", label: "P&L grid" }, { value: "legs", label: "Legs" }];
const dateLabel = (value: number) => Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString().slice(0, 10) : MISSING_VALUE;
// Float noise at a flat origin reads as zero, not a red -0.00.
const cents = (value: number) => Math.abs(value) < 0.005 ? 0 : value;
const money = (value: number | null) => value == null || !Number.isFinite(value) ? MISSING_VALUE : cents(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function OptionsScenarioPane({ width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const displayScope = useCloudDisplayScope();
  const dialog = useDialog();
  const { notify } = usePluginAppActions();
  const { symbol, ticker } = usePaneTicker();
  const instance = usePaneInstance();
  const settings = instance?.settings ?? {};
  const [frozen] = usePaneSettingValue<ReturnType<typeof buildScenario> | null>("scenarioSnapshot", null);
  const [snapshotErrors] = usePaneSettingValue<string[]>("scenarioSnapshotErrors", EMPTY_ERRORS);
  const [frozenMarket] = usePaneSettingValue<ScenarioMarketSnapshot | null>("scenarioMarketSnapshot", null);
  const target = resolveOptionsTarget(ticker);
  // A listing is keyed "SPY:ARCX", both in the pane's binding and in the ticker record opened under it: split either.
  const listed = parsePublicTickerKey(target?.effectiveTicker ?? symbol ?? String(settings.symbol ?? ""));
  const underlying = listed.symbol;
  const exchange = listed.exchange || target?.effectiveExchange || undefined;
  // A strategy seeded for an expiry (`OSA SPY --strategy put --expiration 2027-01-15`) opens that expiry's chain.
  const [pickedExpiration, setExpiration] = usePluginPaneState<number | null>("chainExpiration", readOptionExpiration(settings.expiration));
  const [stored, setPosition] = usePluginPaneState<ScenarioPosition | null>("position", null);
  const currentPosition = stored?.symbol === underlying && (!exchange || stored.exchange === exchange) ? stored : null;
  const boundExpiry = useMemo(() => underlying === "^VIX" ? scenarioVixExpiration(settings, currentPosition) : null,
    [underlying, settings, currentPosition]);
  // Only an unbound picker can roll to the next live expiry.
  const expiration = boundExpiry ?? (pickedExpiration != null && isLiveOptionExpiry(pickedExpiration, Date.now(), exchange) ? pickedExpiration : null);
  const [tab, setTab] = usePluginPaneState("activeTabId", "payoff");
  const [detail, setDetail] = useState<"chain" | "leg" | "save" | "inputs" | null>(null);
  const [editingLeg, setEditingLeg] = useState<ScenarioLeg | null>(null);
  // When the leg being edited was priced off a chain, the time of that chain's quotes.
  const [editingQuotesAt, setEditingQuotesAt] = useState<number | null | undefined>(undefined);
  const [gridIndex, setGridIndex] = useState(0);
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedLegId", null);
  const [rawSaved, setSaved] = usePluginState<SavedScenarioStrategy[]>("osa-strategies", EMPTY_SAVED_STRATEGIES, { schemaVersion: 1 });
  const restored = useMemo(() => restoreSavedStrategies(rawSaved), [rawSaved]);
  const saved = restored.strategies;
  const [consumedSeed, setConsumedSeed] = usePluginPaneState<string | null>("consumedSeed", null);
  const [localError, setLocalError] = useState<string | null>(null);
  const brokerInstrument = target?.instrument ?? null;
  const coverageNote = !brokerInstrument ? optionsListingCoverageTitle(underlying, exchange) : null;
  // An option-chain handoff carries the underlying print. VIX needs the leg's VX price instead.
  const vixHandoff = underlying === "^VIX" && typeof settings.seedLeg === "string";
  const explicitSpot = vixHandoff || settings.spot == null || settings.spot === "" ? NaN : Number(settings.spot);
  const loadMarket = useCallback(async (force: boolean, signal: AbortSignal) => (
    // The chain OMON reads for this ticker, from its broker when it is linked to one: one chain, one source, one cache entry.
    loadScenarioMarket({ instrument: { symbol: underlying, exchange, brokerId: brokerInstrument?.brokerId,
      brokerInstanceId: brokerInstrument?.brokerInstanceId, instrument: brokerInstrument },
    expiration: expiration ?? undefined, forceRefresh: force, signal })
  ), [underlying, exchange, expiration, brokerInstrument]);
  // Fully specified calculations and screenshot snapshots never need a quote refresh.
  const needsMarket = !frozen && (vixHandoff || !["spot", "rate", "dividendYield"].every((key) => settings[key] != null && settings[key] !== "") || detail === "chain");
  const resource = useAsyncResource(underlying && needsMarket && displayScope !== null ? loadMarket : null, {
    savedCopy: displayScope === null || brokerInstrument ? null : { key: ["scenario-market", displayScope, underlying, exchange, expiration] },
    shouldSave: (market) => market.spot !== null || market.chain !== null,
  });
  const rawMarket = frozenMarket ?? resource.data;
  const market = rawMarket?.symbol === underlying ? rawMarket : null;
  const future = market?.modelSpot?.basis === "future" && market.modelSpot.futureExpiry
    && (boundExpiry == null || market.modelSpot.futureExpiry === expiryIsoDate(boundExpiry)) ? market.modelSpot : null;
  const seeded = useMemo(() => {
    try { return { value: scenarioPositionFromSettings({ ...settings, symbol: underlying, exchange }, market ?? undefined), error: null }; }
    catch (error) { return { value: null, error: errorMessage(error) }; }
  }, [settings, underlying, exchange, market]);
  // Removing the last leg releases its VX price without reapplying the original seed.
  const storedPosition = currentPosition?.futureExpiry && !currentPosition.legs.length ? null : currentPosition ?? seeded.value;
  // Following the market marks the position to the live spot and each leg's live midpoint on every applied quote batch.
  const liveStreaming = useLiveStreamingSetting();
  const [followState, setFollow] = usePluginPaneState<boolean | null>("followMarket", null);
  const follow = underlying !== "^VIX" && !frozen && !frozenMarket && (followState ?? !(settings.spot != null && settings.spot !== "" && typeof settings.seedLeg !== "string"));
  const legSymbols = useMemo(() => new Map((storedPosition?.legs ?? []).flatMap((leg) => {
    const symbol = scenarioLegContractSymbol(underlying, leg, market?.chain);
    return symbol ? [[leg.id, symbol] as const] : [];
  })), [storedPosition?.legs, underlying, market?.chain]);
  // Only the underlying and the position's own legs: the options stream budget is shared.
  const liveTargets = useMemo<QuoteSubscriptionTarget[]>(() => !follow || !underlying || !storedPosition ? [] : [
    { symbol: underlying, exchange: exchange ?? "", route: "provider", surface: "options", visible: true, selected: true, weight: 90 },
    ...[...new Set(legSymbols.values())].map((symbol) => ({ symbol, exchange: OPTIONS_QUOTE_EXCHANGE, surface: "options" as const,
      visible: true, weight: 90 })),
  ], [follow, underlying, exchange, !!storedPosition, legSymbols]);
  const { entries: liveEntries, freshnessNow, subscriptionStartedAt } = useLiveQuoteEntries(liveTargets, { liveStreaming });
  const live = useMemo(() => {
    if (!follow || !storedPosition) return null;
    const spotQuote = resolveEntryData(liveEntries.get(buildQuoteKey({ symbol: underlying, exchange: exchange ?? "" })));
    if (!spotQuote || spotQuote.stale || !(spotQuote.price > 0) || !Number.isFinite(spotQuote.price)
      || (spotQuote.currency && storedPosition.currency !== UNKNOWN_CURRENCY && spotQuote.currency !== storedPosition.currency)) return null;
    const freshness = { now: Math.max(freshnessNow, Date.now()), subscriptionStartedAt };
    const mids = new Map<string, number>();
    const quotes = new Map<string, HedgeQuote>();
    let delayed = spotQuote.dataSource !== "live";
    for (const [id, symbol] of legSymbols) {
      const quote = freshOptionQuote(liveEntries.get(buildOptionQuoteKey(symbol)), freshness);
      const mid = quote && quote.bid != null && quote.ask != null ? optionMid({ bid: quote.bid, ask: quote.ask }) : null;
      if (mid == null) continue;
      mids.set(id, mid);
      quotes.set(id, { bid: quote!.bid!, ask: quote!.ask! });
      delayed ||= quote!.dataSource !== "live";
    }
    const sessionInstrument = {
      symbol: underlying,
      exchange,
      instrumentType: spotQuote.instrumentType ?? market?.underlyingQuote?.instrumentType,
    };
    if (isUsOptionsClosed(freshness.now, exchange, market?.chain?.venue, sessionInstrument)) return null;
    const spot = latestOptionSpot(spotQuote);
    return { position: liveScenarioPosition(storedPosition, spot.price, Date.now(), mids), quotes,
      observedAt: spotQuote.lastUpdated, basis: delayed ? "delayed" : "real-time", session: spot.session };
  }, [follow, storedPosition, liveEntries, underlying, exchange, legSymbols, freshnessNow, subscriptionStartedAt, market?.chain?.venue, market?.underlyingQuote?.instrumentType]);
  const position = live?.position ?? storedPosition;
  const [controlState, setControls] = usePluginPaneState<ScenarioControls | null>("controls", null);
  const baseControls = useMemo(() => {
    try { return { value: position ? scenarioControlsFromSettings(settings, position) : null, error: null }; }
    catch (error) { return { value: null, error: errorMessage(error) }; }
  }, [settings, position]);
  const chosenControls = controlState ?? baseControls.value;
  // A scenario date the live origin has passed is now, not an error.
  const liveAsOf = live?.position.asOf ?? null;
  const controls = useMemo(() => liveAsOf != null && chosenControls
    ? { ...chosenControls, date: Math.max(chosenControls.date, liveAsOf) } : chosenControls, [chosenControls, liveAsOf]);
  const result = useMemo(() => {
    if (frozen) return { scenario: frozen, error: null };
    if (!controlState && baseControls.error) return { scenario: null, error: baseControls.error };
    if (!position?.legs.length) return { scenario: null, error: seeded.error };
    try { return { scenario: buildScenario(position, controls ?? {}), error: null }; }
    catch (error) { return { scenario: null, error: errorMessage(error) }; }
  }, [frozen, position, controls, seeded.error, controlState, baseControls.error]);
  const scenario = result.scenario;
  const error = localError ?? result.error;
  // A cash-secured put reads the earnings calendar for whether a report falls before it expires.
  const assetData = useAssetData();
  const cspStrategy = settings.strategy === "csp";
  const earningsLoader = useCallback(() => loadNextEarningsDate(assetData, underlying), [assetData, underlying]);
  // A screenshot keeps the date its report read.
  const frozenEarnings = Object.hasOwn(settings, "scenarioEarningsDate");
  const earnings = useAsyncResource(cspStrategy && underlying && !frozenEarnings && displayScope !== null ? earningsLoader : null, {
    savedCopy: displayScope === null ? null : { key: ["scenario-earnings", displayScope, underlying, exchange] },
  });
  const earningsDate = frozenEarnings ? settings.scenarioEarningsDate as string | null : earnings.data;
  // A position following the market is at the live print, which the footer names with its feed.
  const spotBasis = scenario && !live ? scenarioSpotBasis(settings, scenario.position, market) : null;
  // The put's bid and ask: its streamed quote while the pane follows the market, else the chain's.
  const csp = useMemo(() => cspStrategy && scenario && !earnings.loading
    ? cashSecuredPut(scenario.position, live?.basis ?? spotBasis ?? "last price", earningsDate,
      seededLegQuotes(scenario.position, market?.chain, live?.quotes).get(scenario.position.legs[0]?.id ?? "")) : null,
  [cspStrategy, scenario, earnings.loading, earningsDate, live?.basis, live?.quotes, spotBasis, market?.chain]);
  // A collar seeded, or one typed with the shares it hedges, as the report reads it.
  const collarStrategy = settings.strategy === "collar";
  const collar = useMemo(() => scenario && (collarStrategy || scenario.position.underlying)
    ? scenarioCollar(scenario.position, live?.basis ?? spotBasis ?? "last price") : null, [collarStrategy, scenario, live?.basis, spotBasis]);
  const { baseCurrency, brokerInstances } = usePaneAppConfig();
  const seedCurrency = scenario?.position.optionQuotesAt !== undefined ? scenario?.position.currency : undefined;
  const needsFx = scenarioNeedsFx(seedCurrency, baseCurrency);
  const loadFx = useCallback(() => seedCurrency && assetData ? loadScenarioFx(assetData, seedCurrency, baseCurrency) : Promise.resolve(null),
    [assetData, seedCurrency, baseCurrency]);
  const fxResource = useAsyncResource(needsFx && !frozen ? loadFx : null);
  const quoteFx = frozen ? settings.scenarioFx as Awaited<ReturnType<typeof loadScenarioFx>> : fxResource.data;
  const fx = needsFx && quoteFx?.currency === seedCurrency && quoteFx?.base === baseCurrency ? quoteFx : null;
  const quoteTime = scenario?.position.optionQuotesAt;
  const earlierSession = earlierOptionSession(quoteTime, market?.underlyingQuote ?? null, market?.modelSpot);
  const impliedEntry = earlierSession && live && storedPosition && scenarioSpotBasis(settings, storedPosition, market) === "implied by option quotes"
    ? storedPosition.spot : null;
  // A report or capture of the pane is dated as `fn OSA` dates the same position: by the underlying's quote, its delay and where its market stands.
  const inputsOnly = suppliedScenarioInputs(settings);
  useRemoteUiNode(scenario && (market || inputsOnly) ? { role: "report-freshness", label: "Scenario freshness",
    getMetadata: () => ({ ...scenarioFreshness(market, inputsOnly) }) } : null);
  // The session the position is valued in, when it is not the regular one: never "after hours" when valued at the regular close.
  const valuedSession = live ? live.session
    : market?.modelSpot?.basis === "close" ? null
      : market?.underlyingQuote && scenario?.position.asOf === market.underlyingQuote.lastUpdated && spotBasis !== "typed"
        ? extendedSession(market.underlyingQuote) : null;
  // The report's Hedge budget, from the same position and quotes; a live position sizes at its live quotes and spot.
  const hedge = useMemo(() => {
    if (!scenario) return { value: null, error: null };
    try {
      return { value: scenarioHedgeBudget(settings, scenario.position,
        live ? { chain: market?.chain, liveQuotes: live.quotes } : market), error: null };
    } catch (error) { return { value: null, error: errorMessage(error) }; }
  }, [settings, scenario, market, live]);
  const baseline = (): ScenarioPosition => position ?? { symbol: underlying, exchange,
    currency: scenarioCurrency(settings.currency, market?.currency || ticker?.metadata.currency, exchange ?? market?.exchange),
    spot: Number.isFinite(explicitSpot) ? explicitSpot : (underlying === "^VIX" ? future?.price : market?.spot) ?? NaN,
    ...(!Number.isFinite(explicitSpot) && future ? { futureExpiry: future.futureExpiry } : {}),
    rate: settings.rate != null ? Number(settings.rate) / 100 : market?.rate ?? NaN,
    dividendYield: underlying === "^VIX" ? market?.rate ?? NaN : settings.dividendYield != null ? Number(settings.dividendYield) / 100 : market?.dividendYield ?? NaN,
    asOf: settings.asOf ? Date.parse(String(settings.asOf)) : market?.asOf ?? Date.now(), legs: [] };
  // A leg priced off a chain carries the time of its quotes, so the position says which session its entry and IV are from.
  const edit = (leg: ScenarioLeg, quotesAt?: number | null) => {
    const base = baseline();
    if (underlying === "^VIX" && (base.futureExpiry || quotesAt !== undefined || vixHandoff)
      && (base.futureExpiry ?? future?.futureExpiry) !== expiryIsoDate(leg.expiration)) {
      setLocalError("No matching VX future for this expiry at the option quote time");
      return;
    }
    setEditingLeg(leg); setEditingQuotesAt(quotesAt); setDetail(validatePosition({ ...base, legs: [leg] }) ? "inputs" : "leg"); setLocalError(null);
  };
  const addTyped = () => {
    const base = baseline();
    const expiration = base.legs[0]?.expiration ?? readOptionExpiration(base.futureExpiry) ?? Math.floor(Date.parse(dateLabel((Number.isFinite(base.asOf) ? base.asOf : Date.now()) + 30 * 86_400_000)) / 1000);
    edit({ id: crypto.randomUUID(), side: "call", quantity: 1, strike: base.spot, expiration, price: 0, volatility: .25, multiplier: 100 });
  };
  useEffect(() => {
    const raw = settings.seedLeg;
    if (typeof raw !== "string" || raw === consumedSeed || resource.loading) return;
    try {
      const leg = JSON.parse(raw) as ScenarioLeg;
      const quotesAt = typeof settings.optionQuotesAt === "string" ? Date.parse(settings.optionQuotesAt) : NaN;
      // Validate the complete candidate before displaying a persisted handoff.
      edit(leg, Number.isFinite(quotesAt) ? quotesAt : undefined); setConsumedSeed(raw);
    } catch (error) { setLocalError(errorMessage(error)); setConsumedSeed(raw); }
  }, [settings.seedLeg, settings.optionQuotesAt, consumedSeed, resource.loading]);
  const selected = position?.legs.find((leg) => leg.id === selectedId) ?? position?.legs[0];
  const remove = async () => {
    if (!selected || !position) return;
    const yes = await confirmDialog(dialog, { closeOnClickOutside: false, title: "Remove leg?",
      body: `${selected.quantity > 0 ? "Buy" : "Sell"} ${Math.abs(selected.quantity)} ${selected.side} ${selected.strike}`, confirmLabel: "Remove" });
    if (yes) setPosition({ ...position, legs: position.legs.filter((leg) => leg.id !== selected.id) });
  };
  const loadSaved = async () => {
    const choices = saved.filter((entry) => entry.position.symbol === underlying && (!exchange || entry.position.exchange === exchange));
    if (!choices.length) { notify({ body: "No saved strategies for this ticker." }); return; }
    const id = await dialog.prompt<string>({ content: (ctx: PromptContext<string>) => <ChoiceDialog {...ctx} title="Load strategy"
      choices={choices.map((entry) => ({ id: entry.id, label: entry.name, detail: formatDay(entry.position.asOf) }))} /> }).catch(logFailure("options-scenario.pane", "Open saved strategy choices failed", ""));
    const selected = choices.find((entry) => entry.id === id);
    // A saved strategy opens at its saved spot, date and vols; following the market is an explicit choice.
    if (selected) { setPosition(selected.position); setControls(selected.controls); setFollow(false); setLocalError(null); }
  };
  const save = (name: string) => {
    if (!scenario) return;
    setSaved((entries) => [...restoreSavedStrategies(entries).strategies, { id: crypto.randomUUID(), name, position: scenario.position, controls: scenario.controls }]);
    setDetail(null); notify({ body: `Saved ${name}`, type: "success" });
  };
  const [sort, setSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: "strike", direction: "asc" });
  const [gridSort, setGridSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: "spot", direction: "asc" });
  const [chainSort, setChainSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: "strike", direction: "asc" });
  const [volText, setVolText] = useState(String((controls?.volShift ?? 0) * 100));
  const dateControl = useRef<SelectControl>(null);
  const chainExpiryControl = useRef<SelectControl>(null);
  const [volActive, setVolActive] = useState(false);
  useInputCapture(focused && volActive);
  useEffect(() => { if (!volActive) setVolText(String((controls?.volShift ?? 0) * 100)); }, [controls?.volShift, volActive]);
  // The vol field lives in the root bar; a detail hides it, so it must not keep the keyboard.
  useEffect(() => { if (detail) setVolActive(false); }, [detail]);
  const shiftVol = (text: string) => {
    if (!text.trim() || !Number.isFinite(Number(text)) || !scenario) return;
    setControls({ ...scenario.controls, volShift: Number(text) / 100 });
  };
  // Freezing keeps the marks shown at this moment as the scenario's inputs.
  const freeze = () => { if (live) setPosition(live.position); setFollow(false); };
  // With a broker that takes them, the position trades as one order: a
  // spread on the underlying's Trade tab, or one contract's own ticket. The
  // live mids, else the entry prices, say whether it opens for a debit or a credit.
  const { pinTicker } = usePluginTickerActions();
  const { getBrokerAdapter } = usePluginBrokerActions();
  const tradeIntent = useMemo(() => {
    const legs = position?.legs ?? [];
    if (frozen || !underlying || !legs.length || legs.length > MAX_STRATEGY_LEGS || legs.some((leg) => leg.multiplier !== 100 || !legSymbols.get(leg.id))) return null;
    const intent = strategyFromLegs(legs.map((leg) => {
      const quote = live?.quotes.get(leg.id);
      return { contractSymbol: legSymbols.get(leg.id)!, quantity: leg.quantity, price: quote ? optionMid(quote) ?? leg.price : leg.price };
    }));
    if (!intent) return null;
    const tradable = intent.legs.length === 1 ? brokerCanTrade(brokerInstances, getBrokerAdapter, intent.legs[0]!.contractSymbol, "OPT")
      : brokerCanTradeStrategy(brokerInstances, getBrokerAdapter, underlying, intent.legs.length);
    return tradable ? intent : null;
  }, [frozen, underlying, position?.legs, legSymbols, live?.quotes, brokerInstances, getBrokerAdapter]);
  const trade = () => {
    if (!tradeIntent) return;
    const [only] = tradeIntent.legs;
    if (tradeIntent.legs.length === 1 && only) {
      openTradeTicket({ pinTicker }, only.contractSymbol, { action: only.action, quantity: tradeIntent.quantity * only.ratio },
        { instrument: null, listing: { name: optionContractName(only.contractSymbol) ?? only.contractSymbol, exchange: "", currency: position?.currency ?? "USD", type: "OPT" } });
    } else openTradeTicket({ pinTicker }, symbol ?? underlying, tradeIntent);
  };
  const hints = detail === "chain" ? [{ id: "expiry", key: "d", label: "ate", onPress: () => chainExpiryControl.current?.open() }] : detail || volActive ? [] : [
    { id: "add", key: "a", label: "dd leg", onPress: addTyped },
    { id: "chain", key: "c", label: "hain", onPress: () => setDetail("chain") },
    { id: "inputs", key: "i", label: "nputs", onPress: () => setDetail("inputs") },
    ...(selected && tab === "legs" ? [{ id: "edit", key: "e", label: "dit", onPress: () => edit(selected) },
      { id: "remove", key: "x", label: "remove", title: "Remove", onPress: () => void remove() }] : []),
    ...(scenario ? [{ id: "date", key: "d", label: "ate", onPress: () => dateControl.current?.open() },
      { id: "vol", key: "v", label: "ol shift", onPress: () => setVolActive(true) },
      { id: "save", key: "s", label: "ave", onPress: () => setDetail("save") }] : []),
    { id: "load", key: "b", label: "rowse saved", onPress: () => void loadSaved() },
    ...(tradeIntent ? [{ id: "trade", key: "t", label: "rade", onPress: trade }] : []),
    ...(live ? [{ id: "follow", key: "f", label: "reeze", onPress: freeze }]
      : follow || frozen || frozenMarket || !storedPosition ? [] : [{ id: "follow", key: "f", label: "ollow market", onPress: () => setFollow(true) }]),
  ];
  const notices = [...new Set([...restored.warnings, ...(market?.warnings ?? []), ...(scenario?.warnings ?? []), ...(resource.error ? [resource.error] : [])])];
  usePaneNoticeFooter({ registrationId: "osa-notices", notices, states: [resource.error], focused, enabled: !detail || detail === "chain" });
  // Following the market solves every quoted leg's IV from its live midpoint anyway; any leg still
  // valued with close-surface ATM IV is named with its date and count in both live and static modes.
  const midLegs = live || !position ? 0 : position.legs.filter((leg) => leg.volatilitySource === "mid").length;
  const closeSurfaceSummary = position ? formatCloseSurfaceLegsSummary(position.legs, closeSurfaceTag) : null;
  const closeSurfaceSegment = closeSurfaceSummary ? ` · ${closeSurfaceSummary}` : "";
  // A seed starts at the spot its quote mids imply, so name the last print when it differs.
  const lastPrint = midLegs && (settings.spot == null || settings.spot === "") && market?.spot != null
    && money(market.spot) !== money(position!.spot)
    ? ` · ${(market.underlyingQuote ? extendedSession(market.underlyingQuote) : null) ?? "last"} ${money(market.spot)}` : "";
  const midVolatility = (!midLegs ? "" : (midLegs === position!.legs.length ? " · IV from quote mid"
    : ` · IV from quote mid on ${midLegs} of ${position!.legs.length} legs`) + lastPrint) + closeSurfaceSegment;
  // The spot every figure is valued at, and when: the live print, the spot the quote mids imply, a typed what-if or the last price.
  // An extended-session print carries its own time in the stamp.
  const spotObservedAt = market?.modelSpot?.basis === "close" ? market.modelSpot.observedAt : (position?.asOf ?? Date.now());
  const spotStamp = position && spotBasis && spotBasis !== "last price" ? scenarioSpotStamp(spotBasis, spotObservedAt) : null;
  const spotText = future && position ? `${future.futureSymbol} ${position.spot.toFixed(4)} pts` : position ? `spot ${money(position.spot)}${spotStamp ? ` ${spotStamp}` : ""}` : "";
  const spotTimed = !!spotStamp && spotStamp !== spotBasis;
  // A narrow row keeps the spot and its time before the rest.
  const shortSpotText = future ? spotText : position ? `spot ${money(position.spot)} · ${formatSpotTime(live?.observedAt ?? position.asOf)}` : "";
  const liveObservedStamp = live
    ? (readerDate(live.observedAt) === readerDate(Date.now())
      ? formatReaderClockLabel(live.observedAt, true)
      : footerDate(live.observedAt)?.full ?? formatReaderClockLabel(live.observedAt, true))
    : "";
  usePaneFooter("osa", () => ({ info: [
    ...(resource.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading chain", tone: "muted" as const }] }] : []),
    ...(error ? [{ id: "error", ...(localError || position?.legs.length ? { inWords: "answer" as const } : {}), parts: [{ text: error, tone: "warning" as const }] }] : []),
    ...(hedge.error ? [{ id: "hedge-error", inWords: "answer" as const, parts: [{ text: hedge.error, tone: "warning" as const }] }] : []),
    ...(live ? splitDelayedStatus({ id: "asof", parts: [{ text: `${live.basis} · ${spotText} · ${liveObservedStamp}${closeSurfaceSegment}`, tone: "muted" }],
      variants: [[{ text: shortSpotText, tone: "muted" }]] })
      : position ? [{ id: "asof", parts: [{ text: `${spotText}${spotTimed ? "" : ` · ${formatSpotTime(position.asOf)}`} · ${market?.source ? "market" : "input assumptions"}${midVolatility}`, tone: "muted" as const }],
        variants: [[{ text: shortSpotText, tone: "muted" as const }]] }] : []),
  ], hints }), [hints, position, market?.source, resource.loading, error, hedge.error, live?.basis, live?.observedAt, midVolatility, closeSurfaceSegment, spotText, shortSpotText]);
  useScenarioEvidence({ scenario, view: tab === "base-grid" ? "grid" : tab, loading: !!resource.loading && !scenario, error: error ?? (snapshotErrors.join("; ") || null), notices });
  // A choice dialog (scenario date, saved strategies) owns the keys while open.
  const dialogOpen = useDialogState((state) => state.isOpen);
  // The footer binds the hint keys. While the vol field is open, Enter, Esc and
  // Tab commit it instead of reaching the pane stack or the next pane.
  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped || dialogOpen) return;
    if (volActive) {
      if (["escape", "tab", "enter", "return"].includes(event.name ?? "")) {
        event.preventDefault(); event.stopPropagation(); shiftVol(volText); setVolActive(false);
      }
      return;
    }
    if (detail && detail !== "chain" || event.targetEditable) return;
    if (isPlainKey(event, "r")) { resource.reload(); fxResource.reload(); }
  }, { enabled: focused && !dialogOpen, phase: "before", scope: "osa-actions", allowEditable: true });
  // A detail covers the tabs, so they stop answering h/l until it closes.
  const tabsFocused = focused && !volActive && !detail;
  const displayTab = tab === "base-grid" && !fx ? "grid" : tab;
  const tabs = fx ? [...TABS, { value: "base-grid", label: `P&L grid (${baseCurrency})` }] : TABS;
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs, activeValue: displayTab, onSelect: setTab, focused: tabsFocused, dense: true });
  const risk = scenario?.expiryRisk;
  // Value and P&L add every contract; spot and entry prices are per share.
  const valueUnit = scenario ? `${currencyLabel(scenario.position.currency)} ${scenarioValueUnit(scenario.position)}` : "";
  const stats: StatItem[] = scenario ? [
    { id: "pnl", label: "P&L", value: money(scenario.valuation.pnl), detail: valueUnit,
      tone: cents(scenario.valuation.pnl) >= 0 ? "marketUp" : "marketDown" },
    // A spot other than the last price says what it is: the one the quote mids imply, or a typed what-if.
    { id: "spot", label: future ? "Future" : "Spot", value: future ? scenario.position.spot.toFixed(4) : money(scenario.position.spot),
      detail: future ? `${future.futureSymbol} · pts` : spotBasis === "implied by option quotes" ? earlierSession ? "implied · earlier option session" : "per share, implied" : spotBasis === "typed" ? "per share, typed"
        : spotTimed ? spotStamp : "per share",
      // The band keeps its columns: the stamp's day, its time, then the basis give way first.
      ...(spotTimed ? { detailVariants: [...scenarioSpotStampVariants(spotBasis!, spotObservedAt), spotBasis!] } : {}) },
    { id: "value", label: "Value", value: money(scenario.valuation.price), detail: valueUnit },
    { id: "max-profit", label: "Max profit", value: risk?.unlimitedProfit ? "Unlimited" : money(risk?.maxProfit ?? null) },
    { id: "max-loss", label: "Max loss", value: risk?.unlimitedLoss ? "Unlimited" : money(risk?.maxLoss ?? null) },
    { id: "breakevens", label: "Breakevens", value: risk?.breakevens.map(money).join(", ") || MISSING_VALUE },
    { id: "delta", label: "Delta", value: formatFixed(scenario.valuation.delta, 2) },
    { id: "gamma", label: "Gamma", value: formatFixed(scenario.valuation.gamma, 3) },
    { id: "theta", label: "Theta", value: money(scenario.valuation.thetaPerDay), detail: "per day" },
    { id: "vega", label: "Vega", value: money(scenario.valuation.vegaPerPoint), detail: "per pt" },
    { id: "rho", label: "Rho", value: money(scenario.valuation.rhoPerPoint), detail: "per pt" },
  ] : [];
  const hedgeItems = hedge.value ? hedgeStatItems(hedge.value) : [];
  const cspItems = csp ? cspStatItems(csp) : [];
  const collarItems = collar ? collarStatItems(collar) : [];
  const quoteItems: StatItem[] = quoteTime === undefined ? [] : [
    { id: "option-quotes", label: "Option quotes", value: scenarioQuoteTime(quoteTime) },
    { id: "underlying-quote", label: "Underlying quote", value: scenarioQuoteTime(market?.modelSpot && market.modelSpot.basis !== "last" ? market.modelSpot.observedAt : (live?.observedAt ?? market?.underlyingQuote?.lastUpdated)) },
    ...(impliedEntry != null ? [{ id: "implied-entry", label: "Implied entry spot", value: money(impliedEntry), detail: "earlier option session" }] : []),
    ...(scenario?.position.unhedgedShares ? [{ id: "odd-lot", label: "Unhedged odd lot", value: `${scenario.position.unhedgedShares} shares` }] : []),
  ];
  const fxItems: StatItem[] = needsFx ? [{ id: "fx", label: "FX", wide: true, value: fx?.mark ? baseConversionLabel(fx.mark)
    : fx ? "Fixed unit conversion" : fxResource.loading ? "Loading rate…" : "Rate unavailable" },
  ...(fx && scenario ? scenarioMoneyTotals(scenario).map(({ key, label, value, unlimited }) => ({ id: `base-${key}`, label,
    value: unlimited ? "Unlimited" : money(value == null ? null : value * fx.factor), detail: baseCurrency })) : [])] : [];
  const statSections = { valuation: stats, quotes: quoteItems, hedge: hedgeItems, csp: cspItems, collar: collarItems, fx: fxItems };
  const statRows = Object.values(statSections).reduce((rows, items) => rows + (items.length ? statGridRows(items, width) : 0), 0);
  const availableRows = height - tabRows - (scenario ? 1 : 0);
  const bodyHeight = Math.max(scenario && displayTab === "payoff" ? 4 : 3, availableRows - statRows);
  const statHeight = Math.max(0, availableRows - bodyHeight);
  const statContent = Object.entries(statSections).map(([id, items]) => items.length ? <StatGrid key={id} items={items} width={width} /> : null);
  const legColumns: DataTableColumn[] = [{ id: "quantity", label: "Contracts", width: 10, align: "right" },
    { id: "side", label: "Option", width: 7, align: "left" }, { id: "strike", label: "Strike", width: 11, align: "right" },
    { id: "expiration", label: "Expiry", width: 12, align: "left" }, { id: "price", label: future ? "Entry (pts)" : "Entry / share", width: 14, align: "right" },
    { id: "volatility", label: "IV %", width: 9, align: "right" }, { id: "multiplier", label: "Units", width: 7, align: "right" }];
  const activeContent = scenario && tab === "payoff" ? <ScenarioPayoffChart scenario={scenario} width={width} height={bodyHeight} focused={tabsFocused} session={valuedSession} />
    // Valuation dates in time order across the spot rows.
    : scenario && (displayTab === "grid" || displayTab === "base-grid") ? <DataTableView focused={focused && !volActive} rootWidth={width} columnReorder={false}
      rootHeight={bodyHeight} items={scenario.grid.toSorted((a, b) => { const value = (row: typeof a) => gridSort.columnId === "spot" ? row.spot : gridSort.columnId === "move" ? row.move ?? 0 : row.values[Number(gridSort.columnId)] ?? 0; return (value(a) - value(b)) * (gridSort.direction === "asc" ? 1 : -1); })}
      sortColumnId={gridSort.columnId} sortDirection={gridSort.direction} onHeaderClick={(id) => {
        // The landmark column has no label and no order of its own.
        if (id === "mark") return;
        setGridSort((current) => nextHeaderSort(current, id));
      }}
      emptyStateTitle="No scenario values." getItemKey={(row) => `${row.landmark ?? "step"}:${row.spot}`}
      columns={[{ id: "spot", label: future ? "VX (pts)" : `Spot ${position?.currency ?? ""}`, width: 14, align: "right" }, { id: "move", label: "Move %", width: 10, align: "right" },
        { id: "mark", label: "", width: 10, align: "left" },
        ...scenarioDateLabels(scenario.dates).map((label, i) => ({
          id: String(i),
          label: label.includes(" ") ? scenarioDayText(label, "no-year") : `${scenarioDayText(label, "no-year")} UTC`,
          width: 13,
          align: "right" as const,
        }))]}
      renderCell={(row, column) => {
        const atSpot = row.move != null && Math.abs(row.move) < 1e-9;
        if (column.id === "spot") return { text: money(row.spot), color: row.landmark ? colors.borderFocused : atSpot ? colors.textBright : colors.text };
        if (column.id === "move") return { text: row.move == null ? MISSING_VALUE : signedFixed(row.move * 100, 1), color: colors.textMuted };
        if (column.id === "mark") return { text: row.landmark ?? (atSpot ? "spot" : ""), color: row.landmark ? colors.borderFocused : colors.textMuted };
        const value = cents((row.values[Number(column.id)] ?? 0) * (displayTab === "base-grid" ? fx!.factor : 1));
        // Shade by size so the profit zone and the wings read at a glance.
        const peak = Math.max(1, ...scenario.grid.flatMap((entry) => entry.values.map(Math.abs)));
        return { text: money(value), color: value >= 0 ? colors.marketUp : colors.marketDown,
          backgroundColor: blendHex(colors.bg, value >= 0 ? colors.marketUp : colors.marketDown, 0.06 + 0.3 * Math.min(1, Math.abs(value) / peak)) };
      }} selection={{ kind: "index", selectedIndex: gridIndex, onChange: setGridIndex }} />
    : <DataTableView<ScenarioLeg> focused={focused && !volActive} rootWidth={width} rootHeight={bodyHeight}
      items={(position?.legs ?? []).toSorted((a, b) => { const x = a[sort.columnId as keyof ScenarioLeg], y = b[sort.columnId as keyof ScenarioLeg]; return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * (sort.direction === "asc" ? 1 : -1); })}
      sortColumnId={sort.columnId} sortDirection={sort.direction} onHeaderClick={(id) => setSort((current) => nextHeaderSort(current, id))}
      emptyStateTitle="No position legs." columns={legColumns} getItemKey={(leg) => leg.id}
      selection={{ kind: "id", selectedId: selected?.id ?? null, getId: (leg) => leg.id, onChange: (id) => setSelectedId(id) }}
      onActivate={edit} renderCell={(leg, column) => ({ ...column.id === "expiration" ? dayCell(leg.expiration * 1000)
        : { text: column.id === "volatility" ? (leg.volatility * 100).toFixed(2)
          : column.id === "price" || column.id === "strike" ? money(leg[column.id])
          : String(leg[column.id as keyof ScenarioLeg]) }, color: column.id === "quantity" ? leg.quantity > 0 ? colors.marketUp : colors.marketDown : colors.text })} />;
  const root = <>
    {tabStrip}
    {scenario && <>
      <QueryBar
        width={width}
        filters={[
          { id: "date", label: "Scenario date (UTC)", controlRef: dateControl, value: String(scenario.controls.date),
            options: scenario.dates.map((date) => ({ value: String(date), label: `${formatDay(date)} +${((date - scenario.position.asOf) / 86_400_000).toFixed(1)}d` })),
            onChange: (value: string) => setControls({ ...scenario.controls, date: Number(value) }) },
          // No shift reads as the "0" placeholder, so the field offers its reset only once there is a shift.
          { id: "vol", kind: "text", label: "Vol shift (pts)", width: 12, placeholder: "0", debounceMs: 0,
            value: !volActive && volText === "0" ? "" : volText, focused, active: volActive,
            onActiveChange: (active: boolean) => { if (!active) shiftVol(volText); setVolActive(active); },
            onChange: (value: string) => { setVolText(value); shiftVol(value.trim() ? value : "0"); } },
        ]}
      />
      {statRows > statHeight ? (
        <ScrollBox height={statHeight} flexShrink={0} scrollY focusable={false} verticalScrollbarOptions={{ visible: false }}>
          {statContent}
        </ScrollBox>
      ) : statContent}
    </>}
    {!position?.legs.length && !scenario ? <PaneStatusBody loading={!!resource.loading && !market} error={seeded.error} subject="scenario inputs">
      <Box paddingX={1} paddingTop={1}><EmptyState title={coverageNote ?? EMPTY_POSITION_TITLE} actions={<Button label="Add leg" onPress={addTyped} />} /></Box>
    </PaneStatusBody> : !scenario && tab !== "legs" ? <Box paddingX={1} paddingTop={1}><EmptyState title="Scenario unavailable." hint={error ?? undefined}
      actions={<Button label="Edit inputs" onPress={() => setDetail("inputs")} />} /></Box> : activeContent}
  </>;
  const chainRows = [...(market?.chain?.calls ?? []).map((contract) => ({ ...contract, side: "call" as const })),
    ...(market?.chain?.puts ?? []).map((contract) => ({ ...contract, side: "put" as const }))].sort((a, b) => a.strike - b.strike || a.side.localeCompare(b.side));
  const [chainSelection, setChainSelection] = useState<string | null>(null);
  const chainDetail = <>
    <QueryBar width={width} filters={[{ id: "expiry", label: "Expiry", controlRef: chainExpiryControl,
      value: String(expiration ?? market?.chain?.calls[0]?.expiration ?? market?.chain?.puts[0]?.expiration ?? ""),
      options: (market?.expirationDates ?? []).filter((date) => boundExpiry == null || expiryIsoDate(date) === expiryIsoDate(boundExpiry)).map((date) => ({ value: String(date), label: dateLabel(date * 1000) })),
      onChange: (value: string) => setExpiration(Number(value)) }]} />
    <PaneStatusBody loading={!!resource.loading && !chainRows.length} error={!chainRows.length ? resource.error : null}
      empty={!resource.loading && !chainRows.length} emptyTitle={coverageNote ?? undefined} subject="option chain">
      <DataTableView focused={focused} rootWidth={width} rootHeight={Math.max(3, height - 2)} items={chainRows.toSorted((a, b) => { const value = (row: typeof a) => chainSort.columnId === "iv" ? row.impliedVolatility : chainSort.columnId === "oi" ? row.openInterest ?? 0 : row[chainSort.columnId as "side" | "strike" | "bid" | "ask"]; const x = value(a), y = value(b); return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * (chainSort.direction === "asc" ? 1 : -1); })}
        sortColumnId={chainSort.columnId} sortDirection={chainSort.direction} onHeaderClick={(id) => setChainSort((current) => nextHeaderSort(current, id))}
        emptyStateTitle="No quoted contracts."
        columns={[{ id: "side", label: "Option", width: 8, align: "right" }, { id: "strike", label: "Strike", width: 12, align: "right" },
          { id: "bid", label: "Bid", width: 12, align: "right" }, { id: "ask", label: "Ask", width: 12, align: "right" },
          { id: "iv", label: "IV %", width: 10, align: "right" }, { id: "oi", label: "OI", width: 10, align: "right" }]}
        getItemKey={(row) => row.contractSymbol}
        selection={{ kind: "id", selectedId: chainSelection, getId: (row) => row.contractSymbol, onChange: (id) => setChainSelection(id) }}
        onActivate={(row) => edit({ id: crypto.randomUUID(), side: row.side, quantity: 1, strike: row.strike,
          expiration: row.expiration, price: optionMid(row) ?? (row.lastPrice > 0 ? row.lastPrice : 0),
          volatility: Number.isFinite(row.impliedVolatility) && row.impliedVolatility >= 0 ? row.impliedVolatility : 0, multiplier: 100 },
          alignedOptionQuoteTime(market?.chain, market?.modelSpot))}
        renderCell={(row, column) => ({ text: column.id === "side" ? row.side : column.id === "iv" ? (row.impliedVolatility > 0 ? (row.impliedVolatility * 100).toFixed(2) : MISSING_VALUE)
          : column.id === "oi" ? String(row.openInterest ?? MISSING_VALUE) : money(row[column.id as "strike" | "bid" | "ask"]) })} />
    </PaneStatusBody>
  </>;
  return <Box flexDirection="column" width={width} height={height} overflow="hidden">
    <PageStackView focused={focused} detailOpen={detail != null} onBack={() => { setDetail(null); setEditingLeg(null); }} rootContent={root}
      detailTitle={detail === "chain" ? "Choose contract" : detail === "leg" ? "Position leg" : detail === "save" ? "Save strategy" : "Scenario inputs"}
      detailContent={detail === "chain" ? chainDetail : detail === "leg" && editingLeg ? <ScenarioLegEditor key={editingLeg.id}
        leg={editingLeg} focused={focused} width={width} onCancel={() => { setDetail(null); setEditingLeg(null); }} onSave={(leg) => {
          const current = withScenarioLeg(baseline(), leg);
          // A typed volatility is an assumption: the scenario stops following the market.
          if (live && Math.abs(leg.volatility - editingLeg.volatility) > 1e-12) setFollow(false);
          // The position values at its own spot and time; the chain's quote time shows beside the underlying's, so a roll from an earlier session is said.
          const quotesAt = current.optionQuotesAt === undefined && editingQuotesAt !== undefined ? { optionQuotesAt: editingQuotesAt } : {};
          setPosition({ ...current, ...quotesAt }); setSelectedId(leg.id); setDetail(null); setEditingLeg(null); setLocalError(null);
        }} /> : detail === "save" ? <ScenarioSaveForm focused={focused} onSave={save} onCancel={() => { setDetail(null); setEditingLeg(null); }} />
        : detail === "inputs" ? <ScenarioInputsForm position={baseline()} controls={controls} focused={focused} width={width}
          onCancel={() => { setDetail(null); setEditingLeg(null); }} onSave={(position, controls) => {
            // A typed spot is a what-if: the scenario stops following the market.
            if (live && Math.abs(position.spot - live.position.spot) > 1e-9) setFollow(false);
            setPosition(position); setControls(controls); if (editingLeg && !Number.isFinite(editingLeg.strike)) setEditingLeg({ ...editingLeg, strike: position.spot }); setDetail(editingLeg ? "leg" : null); setLocalError(null); }} /> : null} />
  </Box>;
}
