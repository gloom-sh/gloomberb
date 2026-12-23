import { useAppLanguage } from "../../../../i18n/react";
import { getLanguage } from "../../../../i18n";
import { earningsHint, earningsText } from "./display";
import { useCompanyDisclosureLinks } from "../company-kpis/related";
import { useCallback, useMemo } from "react";
import { PaneStatusBody, usePaneFooter } from "../../../../components";
import type { PaneProps, PaneSettingsContext, PaneSettingsDef } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { usePaneInstance } from "../../../../state/app/context";
import { useEarningsTickerList } from "./ticker-list";
import { usePluginAppActions, usePluginTickerActions } from "../../../runtime";
import { useUiCapabilities } from "../../../../ui";
import { attachEarningsCalendarPersistence, resetEarningsCalendarPersistence } from "./data/cache";
import { attachEarningsCloudCaches, resetEarningsCloudCaches } from "./client";
import { EarningsBoard } from "./board";
import { EarningsHistoryView } from "./history";
import { EARNINGS_CALENDAR, earningsBoardHeadless, earningsCalendarHeadless } from "./headless";
import { earningsTitle, scopedSymbolsFromSettings } from "./model";
import { COLLECTION_SETTING, ownNamesPersonalData, requestedEarningsScope, withoutCollectionScope } from "./scope";
import { earningsPluginMeta } from "../../builtin-plugin-meta";
import { isRecord } from "../../../../utils/guards";

/** Where the board keeps its Names choice: the plugin's state namespace, which kept Macro's. */
const STATE_ID = earningsPluginMeta.stateId ?? earningsPluginMeta.id;

/** `ERN <ticker>`: that company's reports, with the footer's ways into its other panes. */
function TickerEarnings({ symbol, focused, width, height }: { symbol: string; focused: boolean; width: number; height: number }) {
  const language = useAppLanguage();
  const { navigateTicker } = usePluginTickerActions();
  useCompanyDisclosureLinks(symbol);
  const { createPaneFromTemplate } = usePluginAppActions();
  const open = useCallback((templateId: string) => createPaneFromTemplate(templateId, { symbol }), [createPaneFromTemplate, symbol]);
  useEarningsTickerList([symbol], symbol);
  usePaneFooter("earnings-actions", () => ({
    order: 10,
    hints: [
      { id: "ticker", key: "t", ...earningsHint("Ticker", "icker"), onPress: () => navigateTicker(symbol) },
      { id: "estimates", key: "e", ...earningsHint("Estimates", "stimates"), onPress: () => open("earnings-estimates-pane") },
      { id: "calls", key: "c", ...earningsHint("Calls", "alls"), onPress: () => open("earnings-calls-pane") },
      { id: "analysts", key: "y", ...earningsHint("Analysts", " analysts"), onPress: () => open("analyst-research-pane") },
    ],
  }), [language, navigateTicker, open, symbol]);
  return <EarningsHistoryView symbol={symbol} width={width} height={height} focused={focused} registrationId="earnings-history" />;
}

function EarningsPane({ focused, width, height }: PaneProps) {
  const pane = usePaneInstance();
  const { nativePaneChrome } = useUiCapabilities();
  const scope = useMemo(() => scopedSymbolsFromSettings(pane?.settings), [pane?.settings]);
  // EVTS is always the market board; its ticker only picks the row.
  const board = pane?.settings?.board === true;
  const highlight = typeof pane?.settings?.highlight === "string" ? pane.settings.highlight : null;
  const bodyHeight = Math.max(3, height - (nativePaneChrome ? 1 : 0));
  if (!board && scope.error) return <PaneStatusBody error={scope.error} subject="Earnings scope" />;
  const symbols = scope.symbols ?? [];
  return !board && symbols.length === 1
    ? <TickerEarnings symbol={symbols[0]!} focused={focused} width={width} height={bodyHeight} />
    : <EarningsBoard editable={!board && !pane?.settings?.[COLLECTION_SETTING]} scopedSymbols={board ? [] : symbols} highlight={highlight} focused={focused} width={width} height={bodyHeight} />;
}

/** The pane's tickers live in its settings, so they are editable there too. */
function earningsSettings(context: PaneSettingsContext): PaneSettingsDef {
  const scope = scopedSymbolsFromSettings(context.settings);
  return {
    title: "Earnings Scope",
    values: { symbolsText: scope.text },
    fields: [
      {
        key: "symbolsText",
        // The field takes symbols (股票代码); the dialog's own Chinese for Tickers is 股票.
        label: getLanguage() === "zh-CN" ? earningsText("Tickers") : "Tickers",
        description: "Leave empty for the market's report days.",
        type: "text",
        placeholder: "AAPL, MSFT",
        clearOnChange: ["symbols"],
      },
    ],
  };
}

export const earningsModule: PluginModule = {
  setup(ctx) {
    attachEarningsCalendarPersistence(ctx.persistence);
    attachEarningsCloudCaches(ctx.persistence);
  },

  dispose() {
    resetEarningsCalendarPersistence();
    resetEarningsCloudCaches();
  },

  panes: [
    {
      id: "earnings-calendar",
      name: "Earnings Calendar",
      icon: "$",
      component: EarningsPane,
      // ERN and EVTS open this pane: EVTS sets `board`, a scoped ERN sets the tickers, PF's Earnings Calendar its list.
      identitySettings: ["board", "symbols", "symbolsText", COLLECTION_SETTING],
      personalData: ({ settings, paneState, tickers }) => {
        const symbols = settings.board === true ? [] : scopedSymbolsFromSettings(settings).symbols;
        if (!symbols) return null;
        // Single-ticker report history is public. The board marks owned names, and on one of the person's lists is theirs.
        if (symbols.length === 1) return null;
        const own = isRecord(paneState.pluginState) && isRecord(paneState.pluginState[STATE_ID]) ? paneState.pluginState[STATE_ID] : {};
        const list = symbols.length === 0
          ? ownNamesPersonalData(requestedEarningsScope(own.scope, settings[COLLECTION_SETTING], own.mineOnly), tickers.values())
          : null;
        if (list) return list;
        return [...tickers.values()].some(({ metadata }) => (
          metadata.portfolios.length > 0
          && (symbols.length === 0 || symbols.includes(metadata.ticker.trim().toUpperCase()))
        )) ? "holdings" : null;
      },
      // The person's lists stay on the device: a link to a board on one opens on the market.
      portableShare: {
        private: { settings: [COLLECTION_SETTING] },
        prepareState: (state) => withoutCollectionScope(state, STATE_ID),
      },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 110, height: 28 },
      tableExport: true,
      // Dated as `fn EVTS` and `fn ERN` date it, by the calendar, not by the quotes behind the board's MOVE column.
      reportFreshness: EARNINGS_CALENDAR,
      settings: earningsSettings,
    },
  ],

  paneTemplates: [
    {
      id: "earnings-calendar-pane",
      paneId: "earnings-calendar",
      label: "Earnings Calendar",
      description: "A company's report history with surprises and moves; several tickers, their next reports; none, the market board.",
      keywords: ["earn", "earnings", "calendar", "implied move", "surprise", "eps", "revenue", "quarterly"],
      // ERN works on the loaded security: typed alone it takes the active
      // ticker, and with none active it opens the market's report days.
      shortcut: { prefix: "ERN", argPlaceholder: "tickers", argKind: "ticker-list", argOptional: true, openWithoutArg: true },
      headless: earningsCalendarHeadless,
      canCreate: () => true,
      // Tickers named on the command bar scope the pane; without them it is the market board.
      createInstance: (_context, options) => {
        const scope = scopedSymbolsFromSettings(options?.symbols?.length
          ? { symbols: options.symbols } : { symbolsText: options?.arg });
        const symbols = scope.symbols;
        return {
          title: earningsTitle(symbols ?? []),
          placement: "floating",
          settings: scope.error ? { symbolsText: scope.text }
            : symbols?.length ? { symbols, symbolsText: scope.text } : undefined,
        };
      },
    },
    {
      id: "earnings-board-pane",
      paneId: "earnings-calendar",
      label: "Earnings Days",
      description: "The market board: report days by week or day, with implied and past moves; a ticker opens its report day and selects its row.",
      keywords: ["evts", "events", "earnings calendar", "earnings season", "reporting today"],
      // Bloomberg's calendar: the market board always, never one company's history.
      shortcut: { prefix: "EVTS", argPlaceholder: "ticker", argKind: "ticker", argOptional: true },
      headless: earningsBoardHeadless,
      canCreate: () => true,
      createInstance: (_context, options) => {
        const symbol = (options?.symbol ?? options?.ticker?.metadata.ticker ?? options?.arg ?? "").trim().toUpperCase();
        return {
          title: "Earnings Calendar",
          placement: "floating",
          settings: { board: true, ...(symbol ? { highlight: symbol } : {}) },
        };
      },
    },
  ],
};
