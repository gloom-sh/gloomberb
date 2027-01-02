import { useListingTitle } from "../../../../tickers/use-header-listing";
import { collectionDisplayNameById } from "../../../../i18n/workspace-names";
import { matchOptionChoice, optionChoiceNames } from "../../../../utils/option-choice";
import { Box } from "../../../../ui";
import { getCurrentPluginTarget } from "../../../current-target";
import { recordResearchActivity, recordResearchTabView } from "../../../../api-client/research-activity";
import { listExternalPlugins } from "../../../external-runtime";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { PaneProps, TickerResearchTabDef } from "../../../../types/plugin";
import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { quoteSubscriptionTargetFromTicker } from "../../../../market-data/request-types";
import { useNoQuoteEnding, useOptionsChainAnswer } from "../../../../market-data/hooks";
import {
  useAppDispatch,
  useAppSelector,
  usePaneCollection,
  usePaneInstance,
  usePaneStateValue,
  usePaneTicker,
  usePaneAppConfig,
  usePaneChoice,
  type AppState,
} from "../../../../state/app/context";
import { useQuoteUpdates } from "../../../../state/hooks/quote-streaming";
import { getSharedRegistry } from "../../../registry";
import { EmptyState, NestedPaneTabs, PaneFooterScope, PaneStatusBody, usePaneFooter, usePaneMenuItems, usePaneTabs } from "../../../../components";
import { choiceDialog } from "../../../../components/ui";
import { useTickerPaneOpening } from "../../../../state/opening-ticker-panes";
import { useOptionalDialog } from "../../../../ui/dialog";
import { useThrottledCommitValue } from "../../../../react/use-throttled-commit-value";
import { asksIndexChain, defaultOptionsChainRequest, optionsListingAbroad, optionsTabOffer, resolveOptionsTarget } from "../../../../utils/options";
import {
  buildVisibleTickerResearchTabs,
  getTickerResearchPaneSettings,
  resolveLockedTabId,
} from "./settings";
import { TICKER_RESEARCH_BUILTIN_TABS } from "./research-tabs";
import { findTickerResearchGroup, groupTickerResearchTabs, isCreditTab, researchTabChoices, researchTabNames, researchViewId, researchViewLabel, tickerResearchGroupView } from "./research-groups";
import { isRecord } from "../../../../utils/guards";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { useCloudAccessFooter } from "../../../cloud-ui";
import { CLOUD_QUOTE_DELAY_MINUTES, freeQuoteDelayMinutes, usePlanAccess } from "../../../../api-client/plan-access";
import { shownPaneChoice } from "../../../../core/state/app/pane-choices";
import { canonicalTickerKey, displayTickerKey, parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { tickerHasListingSuffix } from "../../../../sources/listing-symbols";
import { PERPETUAL_TYPE } from "../../../../tickers/perpetual-listing";
import { tickerQuoteFooterInfo } from "./quote-footer";
import { ChartBarStatusContext } from "../chart-composer/bar-status";
import { ResearchTabKeysProvider, useResearchTabKeysHost } from "./research-tab-keys";
import { BusinessFallbackProvider, businessOpeningView, coveredResearchViews, useCompanyCoverage } from "./business-coverage";
import { ResearchTabNavigationProvider } from "./research-tab-navigation";
import { useMarketData, usePluginAppActions } from "../../../../public/react";
import { useAsyncResource } from "../../../../react/async-resource";
import { searchRecordedListingEnd } from "../../../../tickers/listing-fate";
import { delistingLabel, delistingWarning } from "../../../../market-data/quotes/delisting";
import { useUtcDay } from "../../../../react/auto-refresh";
import { RemoteUiShownScope, useRemoteUiNode } from "../../../../remote/semantic-tree";
import { quoteObservation } from "../../shared/report-freshness";
import { resolveTickerInstrumentKind } from "../../../../tickers/instrument-kind";
import { ResearchTradeWorkspace } from "../../broker/broker-trading/dock";
import { tickerAlertMenuItems } from "./alert-menu";
import { useCrossListingTabPresence, useDirectoryDepositaryPair } from "./adr-pair/ah";
import { ADR_PAIR_TAB_ID } from "./adr-pair/model";
import { useCdsCoverage } from "../../credit/cds/coverage";
import { CDS_PANE_ID } from "../../credit/cds/model";
import { PaneSurfaceContext } from "../../../../components/ui/refused-read";

const TICKER_RESEARCH_TAB_COMMIT_DELAY_MS = 120;
/** A tab counts as viewed once it stays open this long, not when h/l passes over it. */
const TICKER_RESEARCH_TAB_VIEW_DWELL_MS = 2_000;
// These views read the selected company on mount. Do not start an entire
// set of background reads on a ticker change after visiting Business.
const ACTIVE_RESEARCH_ONLY = new Set(["supply-chain", "revenue", "company-kpis", "contracts", "app-activity",
  "company-guidance", "estimate-revisions", "pe-band", "jobs", "hiring-trend", "social-mentions"]);

/** Pane state: the view last chosen in each group, by group id. */
const GROUP_VIEWS_STATE_KEY = "groupViews";
const NO_GROUP_VIEWS: Record<string, unknown> = {};

const COMPANY_RESEARCH = [
  { id: "supply-chain-pane", label: "Supply Chain (SPLC)" },
  { id: "company-kpis-pane", label: "Company KPIs (KPIS)" },
  { id: "company-guidance-pane", label: "Company Guidance (GUIDE)" },
  { id: "credit-documents-pane", label: "Credit Documents (CRDOC)" },
  { id: "awards-pane", label: "Government Awards (AWARDS)" },
  { id: "catalysts-pane", label: "Catalysts (CATL)" },
  { id: "hiring-pane", label: "Hiring Momentum (HIRE)" },
  { id: "apps-pane", label: "App Attention (APPS)" },
];

function sameStringSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function registryTickerResearchTabsSnapshot(registry: ReturnType<typeof getSharedRegistry>): string {
  if (!registry) return "";
  return [...registry.tickerResearchTabs.values()]
    .map((tab) => `${tab.id}:${tab.name}:${tab.order}:${registry.getTickerResearchTabPluginId?.(tab.id) ?? ""}`)
    .join("\0");
}

function useRegistryTickerResearchTabsSnapshot(registry: ReturnType<typeof getSharedRegistry>): string {
  const subscribe = useCallback((onStoreChange: () => void) => {
    const events = registry?.events;
    if (!events) return () => {};
    const unregisterRegistered = events.on("plugin:registered", onStoreChange);
    const unregisterUnregistered = events.on("plugin:unregistered", onStoreChange);
    return () => {
      unregisterRegistered();
      unregisterUnregistered();
    };
  }, [registry]);

  const getSnapshot = useCallback(() => registryTickerResearchTabsSnapshot(registry), [registry]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function getCollectionMembershipKey(state: AppState, collectionId: string | null): "portfolios" | "watchlists" | null {
  if (!collectionId) return null;
  if (state.config.portfolios.some((portfolio) => portfolio.id === collectionId)) return "portfolios";
  if (state.config.watchlists.some((watchlist) => watchlist.id === collectionId)) return "watchlists";
  return null;
}

function getCollectionTickerCount(state: AppState, collectionId: string | null): number {
  const membershipKey = getCollectionMembershipKey(state, collectionId);
  if (!collectionId || !membershipKey) return 0;
  let count = 0;
  for (const ticker of state.tickers.values()) {
    if (ticker.metadata[membershipKey].includes(collectionId)) count += 1;
  }
  return count;
}

/**
 * The shown group's views, under the groups: a compact second row in the
 * terminal and query-bar choices on the desktop, as Fixed Income's views of a
 * section. h/l stay with the groups. Drawn inside `NestedPaneTabs`, so the
 * chrome keeps the groups in the title bar.
 */
function ResearchGroupViews({ views, activeValue, onSelect, focused, width, height, children }: {
  /** Null for a group with one view of its own name, which opens it with no choices. */
  views: { value: string; label: string }[] | null;
  activeValue: string;
  onSelect(value: string): void;
  focused: boolean;
  width: number;
  height: number;
  children(contentHeight: number): ReactNode;
}) {
  const { strip, rows } = usePaneTabs(views ? {
    tabs: views,
    activeValue,
    onSelect,
    focused,
    keyboardNavigation: false,
    dense: true,
    queryBarWidth: width,
  } : null);
  return <>
    {strip}
    {children(Math.max(1, height - rows))}
  </>;
}

export function TickerResearchPane({ focused, width, height }: PaneProps) {
  const dispatch = useAppDispatch();
  const { createPaneFromTemplate } = usePluginAppActions();
  const config = usePaneAppConfig();
  const paneInstance = usePaneInstance();
  const { symbol, ticker, financials, error: instrumentError } = usePaneTicker();
  const market = useMarketData();
  const code = ticker ? parsePublicTickerKey(ticker.metadata.ticker).symbol : null;
  const exchange = ticker?.metadata.exchange;
  const findWithdrawal = useCallback(() => code && market ? searchRecordedListingEnd({ symbol: code, exchange }, market) : Promise.resolve(null), [code, exchange, market]);
  const { data: withdrawal } = useAsyncResource(code && exchange === "HKEX" && !financials?.quote ? findWithdrawal : null);
  const delisting = financials?.quote?.delisting;
  const delistingNotice = delisting ? delistingLabel(delisting) : withdrawal?.notice;
  // Opened before its listing was found: the pane says so until the lookup settles it.
  const opening = useTickerPaneOpening(paneInstance?.instanceId);
  const liveStreaming = useLiveStreamingSetting();
  const streamingTarget = quoteSubscriptionTargetFromTicker(ticker, ticker?.metadata.ticker, "provider");
  const streamingTargets = useMemo(() => (
    streamingTarget
      ? [{
        ...streamingTarget,
        surface: "detail" as const,
        visible: true,
        selected: true,
        weight: 100,
      }]
      : []
  ), [
    streamingTarget?.symbol,
    streamingTarget?.exchange,
    streamingTarget?.route,
    streamingTarget?.context?.brokerId,
    streamingTarget?.context?.brokerInstanceId,
    streamingTarget?.context?.instrument,
  ]);
  useQuoteUpdates(streamingTargets, { liveStreaming });

  const { collectionId } = usePaneCollection();
  const [committedActiveTabId, setCommittedActiveTabId] = usePaneStateValue<string>("activeTabId", "overview");
  const {
    value: activeTabId,
    setValue: setActiveTabId,
  } = useThrottledCommitValue(
    committedActiveTabId,
    setCommittedActiveTabId,
    TICKER_RESEARCH_TAB_COMMIT_DELAY_MS,
    { commitPendingOnUnmount: true },
  );
  // A tab picked in this session, by any route, as opposed to restored with the workspace.
  const [tabChosen, chooseTab] = usePaneChoice("activeTabId");
  const access = usePlanAccess();
  const [pluginCaptured, setPluginCaptured] = useState(false);
  useEffect(() => {
    if (focused && Number.isFinite(financials?.quote?.price) && (financials?.quote?.price ?? 0) > 0) {
      recordResearchActivity("research_viewed", "research");
    }
  }, [focused, financials?.quote?.price]);
  const [mountedTabIds, setMountedTabIds] = useState<Set<string>>(() => new Set());
  const paneSettings = getTickerResearchPaneSettings(paneInstance?.settings);
  const crossListing = useCrossListingTabPresence(
    ticker?.metadata.ticker ?? symbol,
    ticker?.metadata.exchange || financials?.quote?.listingExchangeName,
  );
  const directoryPair = useDirectoryDepositaryPair(symbol, ticker, financials);
  const collectionTickerCount = useAppSelector((state) => getCollectionTickerCount(state, collectionId));

  const disabledPlugins = config.disabledPlugins;
  const registry = getSharedRegistry();
  const tickerResearchTabsSnapshot = useRegistryTickerResearchTabsSnapshot(registry);
  // Hosts that render a pane without booting the plugin registry (the desktop
  // screenshot renderer) would otherwise leave the body with no tabs at all.
  const tickerResearchTabs = useMemo<TickerResearchTabDef[]>(() => (
    registry
      ? [...registry.tickerResearchTabs.values()].filter((tab) => {
        const ownerId = registry.getTickerResearchTabPluginId?.(tab.id);
        return !ownerId || !disabledPlugins.includes(ownerId);
      })
      : TICKER_RESEARCH_BUILTIN_TABS
  ), [disabledPlugins, registry, tickerResearchTabsSnapshot]);
  // An index whose chain is not one Gloom serves for certain offers Options once the options path answers with one
  // (^XAU's), never where it answers none (^DJI's) or asks nothing (^STI, abroad). ^GSPC reads SPX's.
  const optionsTarget = resolveOptionsTarget(ticker);
  const indexChainAsked = !!optionsTarget && asksIndexChain(optionsTarget.effectiveTicker)
    && tickerResearchTabs.some((tab) => tab.id === "options");
  const optionsAbroad = !!optionsListingAbroad(optionsTarget, financials?.quote?.listingExchangeName || financials?.quote?.exchangeName);
  const indexChain = useOptionsChainAnswer(indexChainAsked && !optionsAbroad ? defaultOptionsChainRequest(optionsTarget!) : null);
  const optionsOffer = optionsTabOffer(optionsTarget, { abroad: optionsAbroad, answer: indexChain });
  const hasOptionsChain = optionsOffer === true;
  const cds = useCdsCoverage(ticker, financials, tickerResearchTabs.some((tab) => tab.id === CDS_PANE_ID));
  // Index levels have no company feed. Keep explicit News and Buzz links
  // readable (including reports), without offering a permanently empty tab.
  const hideIndexNews = resolveTickerInstrumentKind(ticker, financials) === "index" && !/^(news|buzz)$/i.test(activeTabId);
  const companySymbol = ticker && resolveTickerInstrumentKind(ticker, financials) === "equity"
    ? tickerHasListingSuffix(ticker.metadata.ticker) ? ticker.metadata.ticker : publicTickerKey(ticker.metadata.ticker, ticker.metadata.exchange)
    : null;
  const installed = useMemo(() => new Set(tickerResearchTabs.map(tab => tab.id)), [tickerResearchTabs]);
  const requestedView = useMemo(() => researchViewId(
    matchOptionChoice(researchTabChoices(tickerResearchTabs), activeTabId)?.value ?? activeTabId, installed),
    [tickerResearchTabs, activeTabId, installed]);
  const coverage = useCompanyCoverage(companySymbol, requestedView);
  const [skipped, setSkipped] = useState<{ symbol: string | null; ids: string[] }>({ symbol: null, ids: [] });
  const automaticBusiness = requestedView === "business" && !paneSettings.hideTabs;
  const availableTabs = buildVisibleTickerResearchTabs(hideIndexNews ? tickerResearchTabs.filter((tab) => tab.id !== "news") : tickerResearchTabs, ticker, financials, {
    config,
    hasOptionsChain,
    hasCrossListing: crossListing.hasPair || !!directoryPair.pair,
    hasCdsCoverage: !!cds.coverage,
  });
  const allTabs = coveredResearchViews(availableTabs, coverage, paneSettings.hideTabs ? researchViewId(paneSettings.lockedTabId, installed) : requestedView)
    .filter(tab => tab.id !== "hiring-trend" || access.hasProAccess || requestedView === tab.id || paneSettings.hideTabs);
  const language = useAppLanguage();
  const tabItemsKey = allTabs.map((tab) => `${tab.id}:${tab.name}:${tab.order}`).join("\0");
  const groups = useMemo(() => groupTickerResearchTabs(allTabs), [tabItemsKey]);
  const tabChoices = useMemo(() => [
    // A name in any language the app ships opens a tab, as the check before a pane opens accepts it (researchTabNames).
    ...allTabs.map((tab) => ({ value: tab.id, label: researchViewLabel(tab.id, tab.name), aliases: researchTabNames(tab.id, tab.name, tab.otherNames), viewId: tab.id })),
    ...groups.filter((group) => !group.id.startsWith("tab:") && !allTabs.some((tab) => tab.id === group.id))
      .map((group) => ({ value: group.id, label: t(group.name), aliases: researchTabNames(group.id, group.name), viewId: tickerResearchGroupView(group, undefined) })),
    ...(!allTabs.some((tab) => tab.id === "event-dividends") && allTabs.some((tab) => tab.id === "dividend-yield")
      ? [{ value: "Dividends", label: t("Dividends"), aliases: researchTabNames("Dividends", "Dividends"), viewId: "dividend-yield" }] : []),
  ], [groups, language]);
  const business = automaticBusiness ? groups.find(group => group.id === "business") : undefined;
  const savedTabId = business
    ? businessOpeningView(business.views, coverage, skipped.symbol === companySymbol ? skipped.ids : [])
    : matchOptionChoice(tabChoices, activeTabId)?.viewId ?? allTabs[0]?.id ?? "overview";
  const skipEmptyView = useCallback(() => {
    setSkipped(previous => {
      const ids = previous.symbol === companySymbol ? previous.ids : [];
      return ids.includes(savedTabId) ? previous : { symbol: companySymbol, ids: [...ids, savedTabId] };
    });
  }, [savedTabId, companySymbol]);
  const proOnlyTabIds = useMemo(
    () => new Set(tickerResearchTabs.filter((tab) => tab.proOnly).map((tab) => tab.id)),
    [tickerResearchTabs],
  );
  // A Pro-only tab restored for an account without Pro opens on the first
  // free tab (Overview); its wall shows once the tab is picked.
  const resolvedTabId = paneSettings.hideTabs
    ? resolveLockedTabId(paneSettings, allTabs)
    : shownPaneChoice(savedTabId, {
      chosen: tabChosen || activeTabId !== committedActiveTabId,
      hasProAccess: access.hasProAccess,
      proOnly: (tabId) => proOnlyTabIds.has(tabId),
      fallback: allTabs.find((tab) => !proOnlyTabIds.has(tab.id))?.id ?? savedTabId,
    });
  useListingTitle(resolvedTabId === "overview" || instrumentError || !ticker ? null : symbol, financials?.quote);
  // `gloom fn DES ARCC --tab x` opens on a tab the ticker has, or fails naming the ones it has: an id no tab has at
  // once, a tab this ticker does not show (financials of a fund without statements) once its data is in.
  const askedTab = matchOptionChoice(researchTabChoices(tickerResearchTabs.map((tab) => ({
    id: tab.id, name: tab.name, otherNames: Object.values(tab.instrumentNames ?? {}) }))), committedActiveTabId)?.value;
  const registeredTab = tickerResearchTabs.some((tab) => tab.id === askedTab);
  const waitingForPair = askedTab === ADR_PAIR_TAB_ID && (crossListing.loading || directoryPair.loading);
  // The covered company can be named by its quote alone, so the Credit group waits for both.
  const waitingForCds = isCreditTab(askedTab) && (cds.loading || financials == null);
  const missingTab = !paneSettings.hideTabs && !!ticker && !waitingForPair && !waitingForCds && optionsOffer !== "pending"
    && !matchOptionChoice(tabChoices, committedActiveTabId)
    && (financials != null || !registeredTab);
  useRemoteUiNode(missingTab ? {
    role: "report-failure",
    label: "No such tab",
    getMetadata: () => ({
      message: `${displayTickerKey(ticker!.metadata.ticker)} has no ${committedActiveTabId} tab.`,
      details: `Tabs: ${optionChoiceNames(tabChoices)}.`,
    }),
  } : null);
  // The address names the tab on screen, so a copied link opens what was seen.
  useEffect(() => {
    if (!focused || !ticker || getCurrentPluginTarget() !== "web") return;
    const url = new URL(window.location.href);
    if (ticker.metadata.broker_contracts?.length) {
      for (const key of ["ticker", "exchange", "tab"]) url.searchParams.delete(key);
      window.history.replaceState(window.history.state, "", url.href);
      return;
    }
    url.searchParams.set("ticker", ticker.metadata.ticker);
    // A bare ticker can name different issuers on different venues. Keep the
    // selected listing on reload, and replace any previous pane's venue.
    if (ticker.metadata.exchange && !parsePublicTickerKey(ticker.metadata.ticker).exchange && !tickerHasListingSuffix(ticker.metadata.ticker)) {
      url.searchParams.set("exchange", ticker.metadata.exchange);
    } else {
      url.searchParams.delete("exchange");
    }
    url.searchParams.set("tab", resolvedTabId);
    window.history.replaceState(window.history.state, "", url.href);
  }, [focused, ticker?.metadata.ticker, ticker?.metadata.exchange, resolvedTabId, ticker?.metadata.broker_contracts]);
  // Only quote/chart views use the parent quote status. Other research tabs
  // own their data status (the options chain may have a different delay/feed).
  const [chartBarStatus, setChartBarStatus] = useState(false);
  const quoteFooterActive = resolvedTabId === "overview" || (resolvedTabId === "chart" && !chartBarStatus);
  const noticeInFooter = withdrawal ? resolvedTabId === "chart" : !quoteFooterActive;
  usePaneFooter("ticker-research-delisting", () => delistingNotice && noticeInFooter
    ? { info: [{ id: "delisting", notice: delisting ? delistingWarning(delisting) : delistingNotice, parts: [{ text: delistingNotice, tone: "warning" }] }], order: -2 } : null,
  [delistingNotice, noticeInFooter]);
  // A capture of another tab keeps that tab's footer, and is not dated by the quote.
  useRemoteUiNode(quoteFooterActive ? null : { role: "own-status", label: "Tab status" });
  // The chart is dated as the overview is, by the quote its newest bar carries: its last print and delay.
  const chartQuote = resolvedTabId === "chart" && !chartBarStatus ? financials?.quote : undefined;
  useRemoteUiNode(chartQuote ? {
    role: "report-freshness",
    label: "Quote freshness",
    getMetadata: () => ({ observations: [quoteObservation(chartQuote, Date.now())] }),
  } : null);
  // The quote's own delay (SGX's 20m), as the delayed mark on its price and the quote's status say it.
  const quoteDelay = freeQuoteDelayMinutes(access, financials?.quote) ?? CLOUD_QUOTE_DELAY_MINUTES;
  // A listing with no quote that stopped trading is dated by its last session (`quote STPP`), with no delay clock.
  const { ended } = useNoQuoteEnding(ticker, quoteFooterActive && !!financials && !financials.quote);
  const cloudAccess = useCloudAccessFooter({
    delayLabel: tf("{count}m", { count: quoteDelay }),
    // A listing that no longer trades has no delay to speak of: its quote is its last session's close.
    degraded: !delistingNotice && !ended && financials?.quote?.priceObservation !== "nav"
      && financials?.quote?.instrumentType !== PERPETUAL_TYPE
      && financials?.quote?.dataSource !== "live",
    focused: focused && quoteFooterActive,
    segmentId: "ticker-research-access",
    shortcutScope: "ticker-research:upgrade",
  });
  // The quote's time of today drops its day; the next day the footer names it.
  const utcDay = useUtcDay();
  usePaneFooter(
    "ticker-research-access",
    () => quoteFooterActive ? {
      // Chart owns additional footer actions, so keep its parent status compact.
      info: tickerQuoteFooterInfo(financials?.quote, cloudAccess.segment, resolvedTabId === "overview" ? width : undefined, ended,
        ticker ? canonicalTickerKey(ticker.metadata.ticker, ticker.metadata.exchange) : undefined),
      hints: cloudAccess.hint ? [cloudAccess.hint] : undefined,
      order: -1,
    } : null,
    [ticker?.metadata.ticker, ticker?.metadata.exchange, cloudAccess.hint, cloudAccess.segment, ended, financials?.quote, quoteFooterActive, resolvedTabId, utcDay, width],
  );

  const visibleTabIdKey = allTabs.map((tab) => tab.id).join("\0");
  // A function that opens DES on one of its tabs (ADR) stamps the tab on the instance (command-tab.ts):
  // it is shown once it is there to show, and once per stamp, so a later choice in the pane stands.
  const requestedTabId = paneInstance?.params?.tab ?? null;
  const requestedTabAt = paneInstance?.params?.tabAt ?? "";
  const [consumedTabAt, setConsumedTabAt] = usePaneStateValue<string>("commandTabAt", "");
  useEffect(() => {
    if (!requestedTabId || !requestedTabAt || requestedTabAt === consumedTabAt) return;
    if (!allTabs.some((tab) => tab.id === requestedTabId)) return;
    setConsumedTabAt(requestedTabAt);
    chooseTab();
    setActiveTabId(requestedTabId);
  }, [chooseTab, consumedTabAt, requestedTabAt, requestedTabId, setActiveTabId, setConsumedTabAt, visibleTabIdKey]);
  // A quote tick re-renders this pane; the strips only have to re-render
  // when a tab appears, disappears, or is renamed.
  const groupItems = useMemo(
    () => groups.map((group) => ({ label: t(group.name), value: group.id })),
    [groups, language],
  );
  const activeGroup = findTickerResearchGroup(groups, resolvedTabId);
  // A group down to one view another name says (a fund's Financials, only its Dividend Yield) still names it, so the
  // body is never an untitled table under a strip that promised statements.
  const groupViewItems = useMemo(
    () => activeGroup && (activeGroup.views.length > 1 || activeGroup.views[0]!.name !== activeGroup.name)
      ? activeGroup.views.map((view) => ({ label: researchViewLabel(view.id, view.name), value: view.id }))
      : null,
    [activeGroup, language],
  );
  const [storedGroupViews, setGroupViews] = usePaneStateValue<Record<string, unknown>>(GROUP_VIEWS_STATE_KEY, NO_GROUP_VIEWS);
  const groupViews = isRecord(storedGroupViews) ? storedGroupViews : NO_GROUP_VIEWS;
  const rememberedView = useCallback((groupId: string) => {
    const value = groupViews[groupId];
    return typeof value === "string" ? value : undefined;
  }, [groupViews]);
  // A tab's detail that moves with h/l itself (a 13F fund's sections) takes
  // those keys while it is open; Esc gives them back to the strip.
  const researchTabKeys = useResearchTabKeysHost();
  const stripFocused = focused && !pluginCaptured && !researchTabKeys.claimed;
  const selectResearchTab = useCallback((tabId: string) => {
    // Picking the tab the pane has saved changes no value, so say it was picked.
    if (!tabChosen) chooseTab();
    setActiveTabId(tabId);
  }, [chooseTab, resolvedTabId, setActiveTabId, tabChosen, ticker]);
  // A group opens on the view last chosen in it, as Fixed Income's sections do.
  const selectResearchGroup = useCallback((groupId: string) => {
    const group = groups.find((entry) => entry.id === groupId);
    if (!group) return;
    const remembered = rememberedView(group.id);
    selectResearchTab(groupId === "business" && !group.views.some(view => view.id === remembered)
      ? "business" : tickerResearchGroupView(group, remembered, access.emailVerified));
  }, [access.emailVerified, groups, rememberedView, selectResearchTab]);
  const { strip: tabStrip, rows: tabBarHeight } = usePaneTabs(!paneSettings.hideTabs && ticker ? {
    tabs: groupItems,
    activeValue: activeGroup?.id ?? null,
    onSelect: selectResearchGroup,
    focused: stripFocused,
    // Compact, as Fixed Income's: the views' row under it starts where it does.
    dense: true,
  } : null);
  // h/l step one group at a time; the pane menu jumps straight to any view.
  const dialog = useOptionalDialog();
  const showTabs = !paneSettings.hideTabs && !!ticker;
  // The keys that walk the tabs, named in the footer while the strip has them: a reader who never saw the strip
  // move (a large text scale, a screen reader) learns Left and Right reach Financials from Overview.
  const stepGroup = useCallback(() => {
    if (!groups.length) return;
    const index = groups.findIndex((group) => group.id === activeGroup?.id);
    selectResearchGroup(groups[(index + 1) % groups.length]!.id);
  }, [activeGroup?.id, groups, selectResearchGroup]);
  usePaneFooter("ticker-research-tabs", () => showTabs && stripFocused && groups.length > 1 ? {
    hints: [{ id: "research-tabs", key: "←→", label: language === "zh-CN" ? ` ${t("Tabs")}` : " tabs", title: "Next Tab", onPress: stepGroup }],
  } : null, [groups.length, language, showTabs, stepGroup, stripFocused]);
  // Remember a view shown by any route (a choice, a link from Overview, the
  // pane menu, `--tab`) when it is not the one its group would open on, so the
  // group opens on it again. Landing on a group's own choice writes nothing.
  useEffect(() => {
    if (!showTabs || !activeGroup || activeGroup.views.length < 2 || automaticBusiness) return;
    if (activeGroup.id === "business" && rememberedView("business") !== resolvedTabId) {
      setGroupViews(current => ({ ...(isRecord(current) ? current : {}), business: resolvedTabId }));
      return;
    }
    if (tickerResearchGroupView(activeGroup, rememberedView(activeGroup.id), access.emailVerified) === resolvedTabId) return;
    // One the group never reopens on (Trade) leaves the remembered view as it was.
    if (tickerResearchGroupView(activeGroup, resolvedTabId) !== resolvedTabId) return;
    setGroupViews((current) => ({ ...(isRecord(current) ? current : {}), [activeGroup.id]: resolvedTabId }));
  }, [access.emailVerified, activeGroup, automaticBusiness, rememberedView, resolvedTabId, setGroupViews, showTabs]);
  usePaneMenuItems("ticker-research:company-research", () => {
    if (!companySymbol || !dialog) return null;
    const choices = COMPANY_RESEARCH.filter((item) => (
      !registry
      || (registry.paneTemplates?.has(item.id) && !registry.getDisabledPaneTemplateOwner?.(item.id, disabledPlugins))
    ));
    if (!choices.length) return null;
    return [{ id: "company-research", label: t("Company Research…"), onSelect: () => {
      void choiceDialog(dialog, {
        title: tf("Research {symbol}", { symbol: companySymbol }),
        choices: choices.map((item) => ({ ...item, label: t(item.label) })),
        logSource: "ticker-detail.pane",
        logMessage: "Open company research choices failed",
      }).then((templateId) => {
        if (templateId && choices.some((item) => item.id === templateId)) createPaneFromTemplate(templateId, { symbol: companySymbol });
      });
    } }];
  }, [companySymbol, createPaneFromTemplate, dialog, disabledPlugins, language, registry, tickerResearchTabsSnapshot]);
  usePaneMenuItems("ticker-research:go-to-tab", () => {
    if (!showTabs || !dialog || allTabs.length < 2) return null;
    return [{
      id: "go-to-tab",
      label: t("Go to Tab…"),
      onSelect: () => {
        void choiceDialog(dialog, {
          title: t("Go to Tab"),
          selectedChoiceId: resolvedTabId,
          choices: groups.flatMap((group) => group.views.map((view) => {
            const label = researchViewLabel(view.id, view.name);
            // Typing in the list searches its labels, so a view named only here is still found by its English name, id and former names.
            const keywords = label === t(view.name) ? undefined : [view.id, ...researchTabNames(view.id, view.name)];
            return { id: view.id, label, group: t(group.name), keywords };
          })),
          logSource: "ticker-detail.pane",
          logMessage: "Open research tab choices failed",
        }).then((tabId) => {
          if (tabId) selectResearchTab(tabId);
        });
      },
    }];
  }, [allTabs.length, dialog, groups, resolvedTabId, selectResearchTab, showTabs]);
  // A reminder on the listing on screen, pinned or linked: SA's and Add Event Alert's forms, filled in.
  usePaneMenuItems("ticker-research:set-alert", () => (
    ticker ? tickerAlertMenuItems({ ticker, financials, registry, disabledPlugins }) : null
  ), [disabledPlugins, financials, registry, ticker]);
  // Which tabs people stay on. A pane pinned to one tab has no strip; opening
  // it is a function open, counted with those.
  useEffect(() => {
    if (!focused || !showTabs) return;
    const ownerId = registry?.getTickerResearchTabPluginId?.(resolvedTabId);
    const fromExternalPlugin = !!ownerId && listExternalPlugins().some((entry) => entry.plugin.id === ownerId);
    const timer = setTimeout(() => recordResearchTabView(resolvedTabId, fromExternalPlugin), TICKER_RESEARCH_TAB_VIEW_DWELL_MS);
    return () => clearTimeout(timer);
  }, [focused, registry, resolvedTabId, showTabs]);
  const bodyHeight = Math.max(1, height - tabBarHeight);
  const visibleTabIds = useMemo(() => new Set(allTabs.map((tab) => tab.id)), [visibleTabIdKey]);
  // A figure on one tab can open the tab that explains it (holders, short interest).
  const openResearchTab = useCallback((tabId: string) => {
    if (!visibleTabIds.has(tabId)) return false;
    selectResearchTab(tabId);
    return true;
  }, [selectResearchTab, visibleTabIds]);
  // Without a ticker the pane draws only its empty state, and the tab list has
  // no Overview, so the fallback above lands on the first tab that needs no
  // ticker. Nobody opened it, and keeping it mounted would load its data on
  // every ticker switch.
  const shownTabId = ticker && visibleTabIds.has(resolvedTabId) ? resolvedTabId : null;
  const renderedTabIds = useMemo(() => {
    const next = new Set<string>();
    for (const tabId of mountedTabIds) {
      if (visibleTabIds.has(tabId)) next.add(tabId);
    }
    if (shownTabId) {
      next.add(shownTabId);
    }
    return next;
  }, [mountedTabIds, shownTabId, visibleTabIds]);

  const handlePluginCapture = useCallback((capturing: boolean) => {
    setPluginCaptured(capturing);
    dispatch({ type: "SET_INPUT_CAPTURED", captured: capturing });
  }, [dispatch]);
  const ignorePluginCapture = useCallback(() => {}, []);

  useEffect(() => {
    setPluginCaptured(false);
    dispatch({ type: "SET_INPUT_CAPTURED", captured: false });
  }, [resolvedTabId, dispatch]);

  useEffect(() => {
    setMountedTabIds((current) => {
      const next = new Set<string>();
      for (const tabId of current) {
        if (visibleTabIds.has(tabId)) next.add(tabId);
      }
      if (shownTabId) {
        next.add(shownTabId);
      }
      return sameStringSet(current, next) ? current : next;
    });
  }, [shownTabId, visibleTabIds]);

  if (!ticker && opening && symbol) return <PaneStatusBody loading loadingLabel={tf("Loading {thing}...", { thing: symbol })} />;

  if (!ticker) {
    const isEmptyFollowCollection = paneInstance?.binding?.kind === "follow" && !!collectionId && collectionTickerCount === 0;
    const message = instrumentError ?? (isEmptyFollowCollection
      ? tf("No tickers in {name}.", { name: collectionDisplayNameById(config, collectionId) ?? collectionId ?? t("this collection") })
      : t("No ticker selected."));

    return (
      <Box flexDirection="column" flexGrow={1} paddingX={1}>
        <EmptyState title={message} />
      </Box>
    );
  }

  const tradeAvailable = visibleTabIds.has("broker-trade");
  // Trade shows Chart beside its ticket: the workspace names the tab it shows.
  const renderTabs = (contentHeight: number) => (contentWidth: number, contentFocused: boolean, shownTabId = resolvedTabId) => (
    <ResearchTabKeysProvider value={showTabs ? researchTabKeys.value : null}>
          {tickerResearchTabs.map((tab) => {
            if (tab.id !== shownTabId && ACTIVE_RESEARCH_ONLY.has(tab.id)) return null;
            if (tradeAvailable && tab.id === "broker-trade" || !(renderedTabIds.has(tab.id) || tab.id === shownTabId) || !visibleTabIds.has(tab.id)) return null;
            const TickerResearchTab = tab.component;
            const isActive = shownTabId === tab.id;
            return (
              <Box
                key={tab.id}
                visible={isActive}
                flexDirection="column"
                flexGrow={1}
                flexBasis={0}
                height={contentHeight}
                overflow="hidden"
              >
                <RemoteUiShownScope shown={isActive}><PaneFooterScope active={isActive}>
                  <NestedPaneTabs detail={!showTabs}>
                    <ResearchTabNavigationProvider value={showTabs ? openResearchTab : null}>
                      <BusinessFallbackProvider value={business && isActive && business.views.length > 1 ? skipEmptyView : null}>
                      <PaneSurfaceContext.Provider value={tab.id}><ChartBarStatusContext.Provider value={tab.id === "chart" && isActive ? setChartBarStatus : null}>
                        {withdrawal && shownTabId !== "chart" ? <PaneStatusBody empty emptyTitle={withdrawal.notice} /> : <TickerResearchTab
                          width={contentWidth}
                          height={contentHeight}
                          focused={contentFocused && isActive}
                          onCapture={isActive ? handlePluginCapture : ignorePluginCapture}
                        />}
                      </ChartBarStatusContext.Provider></PaneSurfaceContext.Provider>
                      </BusinessFallbackProvider>
                    </ResearchTabNavigationProvider>
                  </NestedPaneTabs>
                </PaneFooterScope></RemoteUiShownScope>
              </Box>
            );
          })}
    </ResearchTabKeysProvider>
  );
  return <Box flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden">
    {tabStrip}
    <NestedPaneTabs detail={!showTabs}>
      <ResearchGroupViews views={showTabs ? groupViewItems : null} activeValue={resolvedTabId} onSelect={selectResearchTab}
        focused={focused} width={width} height={bodyHeight}>
        {(contentHeight) => (
          <Box height={contentHeight} flexGrow={1} flexBasis={0} overflow="hidden">
            {tradeAvailable ? <ResearchTradeWorkspace width={width} height={contentHeight} focused={focused} symbol={ticker.metadata.ticker}
              tabId={resolvedTabId} selectTab={selectResearchTab} onCapture={handlePluginCapture} locked={!!paneSettings.hideTabs}>{renderTabs(contentHeight)}</ResearchTradeWorkspace>
              : renderTabs(contentHeight)(width, focused)}
          </Box>
        )}
      </ResearchGroupViews>
    </NestedPaneTabs>
  </Box>;
}
