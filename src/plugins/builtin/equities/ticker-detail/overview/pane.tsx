import { entryRateLimit } from "../../../../../market-data/coordinator/entries";
import { snapshotFailureKind } from "../../../../../market-data/coordinator/financials";
import { scopedText } from "../../../../../i18n/scoped-display";
import { rateLimitText } from "../rate-limit";
import { classifyInstrumentType, resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import { publicTickerKey } from "../../../../../utils/exchanges";
import { useAsyncResource } from "../../../../../react/async-resource";
import { loadEarningsCalendar } from "../../earnings/data/cache";
import { calendarReport, listingDay } from "../../../shared/earnings-calendar";
import { PerpEquityRow } from "../../../crypto/perps/equity-row";
import { PerpMarketsSection } from "../../../crypto/perps/markets-section";
import { TickerNewsHeadlines, type NewsPreview } from "../../../markets/news/overview-headlines";
import { TICKER_NEWS_TAB_ID, TICKER_NEWS_TEMPLATE_ID } from "../../../markets/news/ticker-news";
import { perpetualListing } from "../../../../../tickers/perpetual-listing";
import { useCallback, useMemo, type ReactNode } from "react";
import { useAppLanguage } from "../../../../../i18n/react";
import type { TickerResearchTabProps } from "../../../../../types/plugin";
import {
  useAppDispatch,
  useAppSelector,
  useOptionalPaneInstanceId,
  usePaneInstance,
  usePaneSettingValue,
  usePaneTicker,
} from "../../../../../state/app/context";
import { useVisiblePaneIds } from "../../../../../state/app/activity";
import { CHART_COMPOSER_PANE_ID } from "../../../../../types/config";
import { useAssetData, usePluginAppActions } from "../../../../runtime";
import { getTickerResearchPaneSettings } from "../settings";
import { OverviewTab } from "../overview-tab";
import { useOpenResearchTab } from "../research-tab-navigation";
import { useOpenDescription } from "../../../shared/open-description";
import type { OverviewFunctionLink } from "./types";
import { useOverviewDividend } from "./dividend";
import { useAhPair } from "../adr-pair/ah";
import { useListingBoardLot } from "./board-lot";
import { useOtherListings } from "./other-listings";
import { useTickerSnapshotState } from "../../../../../market-data/hooks";
import { taxRatesFromSettings } from "../../../../../market-data/tax-equivalent";
import { PaneLinkMenu } from "../../../../../components";
import { FunctionLinkRow } from "./components";
import { OVERVIEW_CHART_SCALE_SETTING, parseOverviewChartScaleChoice } from "./chart-scale";
import { useCoinOverview } from "./coin";
import { useCdsLevel } from "../../../credit/cds/coverage";
import { buildOverviewBeta, buildOverviewCds, overviewBetaRequest } from "./model";
import { useRelationshipHistories } from "../../../quant/correlation/relationship/history";
import { buildRelationshipAnalysis, DEFAULT_RELATIONSHIP_CORRELATION_WINDOW, DEFAULT_RELATIONSHIP_RANGE } from "../../../quant/correlation/relationship/model";

/** Registered by the chart composer, in the same plugin as this tab. */
const CHART_TAB_ID = "chart";
/** The ticker's news: Buzz's News view in this pane, otherwise CN. */
const NEWS: OverviewFunctionLink = { name: "News", tabId: TICKER_NEWS_TAB_ID, templateId: TICKER_NEWS_TEMPLATE_ID };

function overviewFailureText(error: Parameters<typeof snapshotFailureKind>[0], simplified: boolean): string | undefined {
  const kind = snapshotFailureKind(error);
  // Preserve unowned text even when it happens to be a localized menu key.
  if (!simplified) return kind || entryRateLimit(error) ? undefined : error.message;
  const limit = rateLimitText(error);
  if (limit) return limit;
  switch (kind) {
    case "offline": return scopedText("overview:", "Gloom couldn't reach its data service");
    case "TIMEOUT": return scopedText("overview:", "Data request timed out");
    case "UPSTREAM_ERROR": return scopedText("overview:", "The source did not answer");
    default: return error.message || scopedText("overview:", "Data unavailable");
  }
}

export function OverviewResearchTab({ width, height, focused }: TickerResearchTabProps) {
  const language = useAppLanguage();
  const { symbol, ticker, financials } = usePaneTicker();
  const betaRequest = ticker ? overviewBetaRequest(ticker, financials) : null;
  const benchmark = betaRequest?.pair[1];
  const { data: betaHistory, error: betaError } = useRelationshipHistories(
    betaRequest?.pair ?? null, betaRequest?.range ?? DEFAULT_RELATIONSHIP_RANGE, ticker?.metadata.exchange ?? "",
  );
  const beta = useMemo(() => {
    const [left, right] = betaHistory ?? [];
    if (betaError || !benchmark || !left || right?.symbol !== benchmark) return null;
    return buildOverviewBeta(buildRelationshipAnalysis(left.points, right.points, DEFAULT_RELATIONSHIP_CORRELATION_WINDOW).stats, benchmark);
  }, [benchmark, betaError, betaHistory]);
  const cds = buildOverviewCds(useCdsLevel(ticker, financials), language);
  const coin = useCoinOverview(ticker, financials, focused);
  const snapshot = useTickerSnapshotState(symbol, ticker, error => overviewFailureText(error, language === "zh-CN"));
  const dispatch = useAppDispatch();
  const paneId = useOptionalPaneInstanceId();
  const paneInstance = usePaneInstance();
  const visible = useVisiblePaneIds();
  const linkedChart = useAppSelector((state) => !!paneId && state.config.layout.instances.some((other) =>
    other.paneId === CHART_COMPOSER_PANE_ID && other.binding?.kind === "follow"
    && other.binding.sourceInstanceId === paneId && visible.has(other.instanceId)));
  const openResearchTab = useOpenResearchTab();
  const { createPaneFromTemplate } = usePluginAppActions();
  const openDescription = useOpenDescription();
  const instrumentType = financials?.quote?.instrumentType ?? ticker?.metadata.assetCategory;
  const provider = useAssetData();
  const venue = ticker?.metadata.exchange || financials?.quote?.listingExchangeName || financials?.quote?.exchangeName || undefined;
  const earningsKey = ticker && !financials?.quote?.delisting && resolveTickerInstrumentKind(ticker, financials) === "equity"
    ? publicTickerKey(ticker.metadata.ticker, venue) : null;
  const loadReport = useCallback(async (force: boolean) => {
    if (!earningsKey || !provider) return null;
    const { events } = await loadEarningsCalendar(provider, [earningsKey], { force });
    const report = events[0] && calendarReport(events[0], listingDay(venue));
    return report && report.dateStatus !== "reported" ? report : null;
  }, [provider, earningsKey, venue]);
  const { data: nextReport } = useAsyncResource(earningsKey && provider ? loadReport : null);
  const dividend = useOverviewDividend(ticker?.metadata.ticker ?? null, ticker?.metadata.exchange ?? "", financials?.fundamentals,
    classifyInstrumentType(instrumentType) === "fund");
  // An A+H company's other line and the premium between them, beside the ADR row; the row opens that line's DES.
  const ah = useAhPair(ticker?.metadata.ticker ?? null, ticker?.metadata.exchange || financials?.quote?.listingExchangeName, financials?.quote);
  // A Hong Kong or Singapore line's board lot, the shares one lot trades in.
  const boardLot = useListingBoardLot(ticker?.metadata.ticker ?? null, ticker?.metadata.exchange || financials?.quote?.listingExchangeName);
  // A pane locked to one tab has nowhere to go.
  const lockedToOneTab = getTickerResearchPaneSettings(paneInstance?.settings).hideTabs;
  // The chart's scale, once set from the pane menu, holds for every ticker the pane shows.
  const [chartScale, setChartScale] = usePaneSettingValue<unknown>(OVERVIEW_CHART_SCALE_SETTING, "auto");
  const openChart = useCallback(() => {
    if (paneId) dispatch({ type: "UPDATE_PANE_STATE", paneId, patch: { activeTabId: CHART_TAB_ID } });
  }, [dispatch, paneId]);
  // A figure opens its function here when this pane has that tab, and in its own pane otherwise.
  const openFunction = useCallback((link: OverviewFunctionLink) => {
    if (link.tabId && openResearchTab?.(link.tabId)) return;
    const symbol = ticker?.metadata.ticker;
    if (symbol) createPaneFromTemplate(link.templateId, { symbol, symbols: link.benchmark ? [symbol, link.benchmark] : [symbol], ticker });
  }, [createPaneFromTemplate, openResearchTab, ticker]);
  // A headline opens its story in this pane's News view when it has one.
  const openNewsView = useCallback(() => !!openResearchTab?.(TICKER_NEWS_TAB_ID), [openResearchTab]);
  const onContract = !!ticker && !!perpetualListing(ticker.metadata.ticker, ticker.metadata.exchange);
  // Every verified trading line of this company on other venues (dual listings, ADRs/GDRs, Frankfurt, CEDEARs).
  const otherListings = useOtherListings(ticker, financials, onContract);
  return (
    <OverviewTab
      width={width}
      height={height}
      focused={focused}
      ticker={ticker}
      financials={financials}
      nextReport={nextReport}
      beta={beta}
      cds={cds}
      coin={coin}
      onOpenChart={paneId && !lockedToOneTab ? openChart : undefined}
      linkedChart={linkedChart}
      onOpenFunction={openFunction}
      onOpenListing={openDescription}
      dividend={dividend}
      ah={ah}
      boardLot={boardLot}
      otherListings={otherListings}
      snapshot={snapshot}
      tax={taxRatesFromSettings(paneInstance?.settings)}
      chartScale={parseOverviewChartScaleChoice(chartScale)}
      onChartScaleChange={paneId ? setChartScale : undefined}
      news={ticker ? (contentWidth: number, preview?: (news: NewsPreview) => ReactNode) => (
        <TickerNewsHeadlines ticker={ticker} width={contentWidth} openNewsView={openNewsView} preview={preview} openAll={() => openFunction(NEWS)}>
          <PaneLinkMenu><FunctionLinkRow link={NEWS} onOpen={openFunction} /></PaneLinkMenu>
        </TickerNewsHeadlines>
      ) : undefined}
      // A contract's own DES shows its funding and premium under its price; a stock or a coin lists its markets
      // across venues after its own range, chart and figures.
      perpetuals={ticker && onContract
        ? <PerpEquityRow symbol={ticker.metadata.ticker} exchange={ticker.metadata.exchange} instrumentType={instrumentType} />
        : undefined}
      perpetualMarkets={ticker && !onContract ? (contentWidth: number, render?: (markets: ReactNode) => ReactNode) => (
        <PerpMarketsSection render={render} symbol={ticker.metadata.ticker} exchange={ticker.metadata.exchange} instrumentType={instrumentType} quote={financials?.quote} width={contentWidth} />
      ) : undefined}
    />
  );
}
