import type { PaneSettingsDef, TickerResearchTabDef } from "../../../../types/plugin";
import type { TickerFinancials } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import type { AppConfig } from "../../../../types/config";
import type { PriceSparklinePeriod } from "../../../../components/price-sparkline/view";
import { getSharedRegistry } from "../../../registry";
import { formatTickerListInput, parseTickerListInput, QUOTE_MONITOR_MAX_TICKERS } from "../../../../tickers/list";
import { resolveTickerInstrumentKind } from "../../../../tickers/instrument-kind";
import { displayTickerKey } from "../../../../utils/exchanges";
import { groupTickerResearchTabs, researchViewId, type TickerResearchTabSummary } from "./research-groups";
import {
  AUTO_LOG_RANGE, OVERVIEW_CHART_SCALE_SETTING, parseOverviewChartScaleChoice, type OverviewChartScaleChoice,
} from "./overview/chart-scale";

export interface TickerResearchPaneSettings {
  hideTabs: boolean;
  lockedTabId: string;
  overviewChartScale: OverviewChartScaleChoice;
}

export interface QuoteMonitorPaneSettings {
  symbols: string[];
  symbolsText: string;
  chartPeriod: PriceSparklinePeriod;
}

const DEFAULT_QUOTE_MONITOR_CHART_PERIOD: PriceSparklinePeriod = "1M";

export function getTickerResearchPaneSettings(
  settings: Record<string, unknown> | undefined,
): TickerResearchPaneSettings {
  return {
    hideTabs: settings?.hideTabs === true,
    lockedTabId: settings?.lockedTabId === "fundamental-graphs"
      ? "chart"
      : typeof settings?.lockedTabId === "string" ? settings.lockedTabId : "overview",
    overviewChartScale: parseOverviewChartScaleChoice(settings?.[OVERVIEW_CHART_SCALE_SETTING]),
  };
}

export function resolveLockedTabId(
  settings: TickerResearchPaneSettings,
  tabs: TickerResearchTabSummary[],
): string {
  const installed = new Set(tabs.map(tab => tab.id));
  const id = researchViewId(settings.lockedTabId, installed);
  if (installed.has(id)) return id;
  return tabs[0]?.id ?? "overview";
}

function getAvailableSettingsTabs(): TickerResearchTabSummary[] {
  const registry = getSharedRegistry();
  const pluginTabs = registry
    ? [...registry.tickerResearchTabs.values()].map((tab) => ({ id: tab.id, name: tab.name, order: tab.order }))
    : [];

  const tabs = pluginTabs
    .sort((left, right) => left.order - right.order)
    .filter((tab, index, allTabs) => allTabs.findIndex((candidate) => candidate.id === tab.id) === index);
  // In the order the strip shows them: group by group.
  return groupTickerResearchTabs(tabs).flatMap((group) => group.views);
}

export function buildTickerResearchSettingsDef(settings: TickerResearchPaneSettings): PaneSettingsDef {
  const tabs = getAvailableSettingsTabs();

  return {
    title: "Ticker Research Settings",
    values: { [OVERVIEW_CHART_SCALE_SETTING]: settings.overviewChartScale },
    fields: [
      {
        key: "hideTabs",
        label: "Hide Tabs",
        description: "Hide Ticker Research tabs and lock this pane to one view.",
        type: "toggle" as const,
      },
      ...(settings.hideTabs
        ? [{
          key: "lockedTabId",
          label: "Locked Tab",
          type: "select" as const,
          options: tabs.map((tab) => ({ value: tab.id, label: tab.name })),
        }]
        : []),
      {
        key: "chainRefreshMinutes",
        label: "Options chain refresh",
        description: "How often the Options tab refetches the whole chain snapshot.",
        type: "select" as const,
        options: [
          { value: "1", label: "Every minute" },
          { value: "5", label: "Every 5 minutes" },
          { value: "10", label: "Every 10 minutes" },
          { value: "30", label: "Every 30 minutes" },
        ],
      },
      {
        key: OVERVIEW_CHART_SCALE_SETTING,
        label: "Overview chart scale",
        description: `Auto draws a log scale once the history's highest close is ${AUTO_LOG_RANGE}x its lowest.`,
        type: "select" as const,
        options: [
          { value: "auto", label: "Auto" },
          { value: "linear", label: "Linear" },
          { value: "log", label: "Log" },
        ],
      },
    ],
  };
}

/** Read older oversized lists without rewriting them when the pane opens. */
function savedQuoteSymbols(input: unknown): string[] {
  const text = Array.isArray(input)
    ? input.filter((entry): entry is string => typeof entry === "string").join(", ")
    : typeof input === "string" ? input : "";
  return /[^,，\s]/.test(text) ? parseTickerListInput(text, Infinity) : [];
}

function sameQuoteSymbols(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((symbol, i) => symbol === right[i]);
}

/** A change of separators or case alone must not replace the board with its visible prefix. */
export function matchesQuoteMonitorSymbols(settings: Record<string, unknown> | undefined, input: string): boolean {
  const submitted = savedQuoteSymbols(input);
  return submitted.length > 0 && sameQuoteSymbols(submitted, getQuoteMonitorPaneSettings(settings).symbols);
}

/**
 * The board's window title: its listings as its cards name them, by the
 * venue's own code (0700:HKEX · XYZ:NYSE), never the keys they are stored
 * under (0700:XHKG · XYZ:XNYS).
 */
export function buildQuoteMonitorPaneTitle(symbols: string[]): string {
  if (symbols.length === 0) return "Quote Monitor";
  const shown = symbols.map(displayTickerKey);
  if (shown.length <= 3) return shown.join(" · ");
  return `${shown.slice(0, 2).join(" · ")} +${shown.length - 2}`;
}

export function getQuoteMonitorPaneSettings(
  settings: Record<string, unknown> | undefined,
  fallbackSymbol?: string | null,
): QuoteMonitorPaneSettings {
  const storedText = typeof settings?.symbolsText === "string" ? settings.symbolsText : "";
  const textSymbols = savedQuoteSymbols(storedText);
  let saved = savedQuoteSymbols(settings?.symbols);
  if (!saved.length) saved = textSymbols;
  if (!saved.length) saved = savedQuoteSymbols(settings?.symbol);
  if (!saved.length && fallbackSymbol) saved = [fallbackSymbol.toUpperCase()];
  const symbols = saved.slice(0, QUOTE_MONITOR_MAX_TICKERS);
  // Older saves can have shorter, stale text alongside the actual board membership.
  const keepText = textSymbols.length > 0 && sameQuoteSymbols(textSymbols, symbols);

  return {
    symbols,
    symbolsText: keepText ? storedText : formatTickerListInput(symbols),
    chartPeriod: settings?.chartPeriod === "1D"
      || settings?.chartPeriod === "1W"
      || settings?.chartPeriod === "1M"
      || settings?.chartPeriod === "1Y"
      ? settings.chartPeriod
      : DEFAULT_QUOTE_MONITOR_CHART_PERIOD,
  };
}

export function buildQuoteMonitorSettingsDef(settings: Record<string, unknown> | undefined): PaneSettingsDef {
  const { symbolsText, chartPeriod } = getQuoteMonitorPaneSettings(settings);
  return {
    title: "Quote Monitor Settings",
    values: { symbolsText, chartPeriod },
    fields: [
      {
        key: "symbolsText",
        label: "Tickers",
        description: `Enter up to ${QUOTE_MONITOR_MAX_TICKERS} tickers separated by commas.`,
        type: "text",
        placeholder: "AAPL, MSFT, NVDA",
      },
      {
        key: "chartPeriod",
        label: "Chart Period",
        description: "Set the period used for quote sparklines and range labels.",
        type: "select",
        options: [
          { value: "1D", label: "1D" },
          { value: "1W", label: "1W" },
          { value: "1M", label: "1M" },
          { value: "1Y", label: "1Y" },
        ],
      },
    ],
  };
}

export function buildVisibleTickerResearchTabs(
  pluginTabs: TickerResearchTabDef[],
  ticker: TickerRecord | null,
  financials: TickerFinancials | null | undefined,
  options: {
    config: AppConfig;
    hasOptionsChain: boolean;
    hasCrossListing?: boolean;
    hasCdsCoverage?: boolean;
  },
): TickerResearchTabSummary[] {
  const tabs: TickerResearchTabSummary[] = [];
  const instrumentKind = resolveTickerInstrumentKind(ticker, financials);

  const installed = new Set(pluginTabs.map(tab => tab.id));
  for (const tab of pluginTabs) {
    // The optional plugins still own their standalone commands. Offer each
    // subject only once in DES, retaining saved view IDs via aliases.
    if (researchViewId(tab.id, installed) !== tab.id) continue;
    if (tab.instruments && !tab.instruments.includes(instrumentKind)) continue;
    if (tab.isVisible && !tab.isVisible({
      config: options.config,
      ticker,
      financials,
      hasOptionsChain: options.hasOptionsChain,
      hasCrossListing: options.hasCrossListing,
      hasCdsCoverage: options.hasCdsCoverage,
      instrumentKind,
    })) continue;
    // Named for the instrument where it reads differently (a fund's Corporate Actions); its other names still open it.
    const name = tab.instrumentNames?.[instrumentKind] ?? tab.name;
    const otherNames = [tab.name, ...Object.values(tab.instrumentNames ?? {})].filter((other) => other !== name);
    tabs.push({ id: tab.id, name, order: tab.order, ...otherNames.length ? { otherNames } : {} });
  }

  return tabs.sort((left, right) => left.order - right.order);
}
