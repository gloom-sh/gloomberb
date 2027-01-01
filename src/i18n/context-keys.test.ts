import { displayBookCell, displayQuoteBookTime } from "../components/price-selector-display";
import { ticketAge, ticketText, ticketWarnings } from "../plugins/builtin/broker/broker-trading/display";
import { createTestQuote } from "../test-support/data-provider";
import { shownPaneSettings } from "../components/pane-settings-dialog/words";
import { buildQuoteMonitorSettingsDef } from "../plugins/builtin/equities/ticker-detail/settings";
import { INDICATORS } from "../plugins/builtin/macro/market-valuation/indicators";
import { higherIsExpensive } from "../plugins/builtin/macro/market-valuation/defs";
import { zoneScaleGeometry } from "../plugins/builtin/macro/market-valuation/zone-scale/model";
import { buildValuationSettingsDef } from "../plugins/builtin/macro/market-valuation/settings";
import { afterEach, expect, spyOn, test } from "bun:test";
import { planFeatureRows } from "../account/plan-cards";
import { planPitch } from "../account/upgrade-pitch";
import { apiClient } from "../api-client";
import { CLOUD_OFF_MESSAGE } from "../api-client/cloud-switch";
import { deriveRenderedFreshness } from "../cli/pane-functions/freshness";
import { loadingErrorFooterInfo } from "../components/data-table/table-pane";
import { combinePaneFooterRegistrations } from "../components/layout/pane/footer/model";
import { buildPaneStatusInfo, staleFooterSegment } from "../components/layout/pane/status-footer";
import { volatilityModule } from "../plugins/builtin/macro/volatility";
import { boardName, shownTermState } from "../plugins/builtin/macro/volatility/display";
import { VOLATILITY_INDICES } from "../plugins/builtin/shared/volatility-indices";
import { getBasePaneDisplayTitle } from "../components/layout/pane/title";
import { pinnedMomentFooterSegment } from "../components/use-pinned-moment";
import { earningsText } from "../plugins/builtin/equities/earnings/display";
import { earningsBoardHeadless } from "../plugins/builtin/equities/earnings/headless";
import { displayPeriodText, periodText } from "../plugins/builtin/equities/earnings/history-model";
import { historyColumns, renderHistoryCell } from "../plugins/builtin/equities/earnings/history-table";
import { earningsModule } from "../plugins/builtin/equities/earnings";
import { listAlertsConfirm, nothingToAddText } from "../plugins/builtin/equities/earnings/list-alerts";
import { scopedSymbolsFromSettings } from "../plugins/builtin/equities/earnings/model";
import { fearGreedGaugeSegments, formatUpdatedAt, sentimentText } from "../plugins/builtin/markets/fear-greed/format";
import { fearGreedReport } from "../plugins/builtin/markets/fear-greed/headless";
import { BREAKING_SCOPE_OPTIONS, breakingMutedSectorOptions } from "../plugins/builtin/markets/news/wire/breaking/filters";
import { formatNewsCategory, formatNewsCategoryForColumn } from "../plugins/builtin/markets/news/wire/categories";
import {
  LETTERS_UNAVAILABLE_ERROR,
  LETTERS_UNREADABLE_ERROR,
  letterColumns,
  letterDateBasisCell,
  letterKindCell,
  letterKindOptions,
  lettersErrorText,
  lettersText,
} from "../plugins/builtin/markets/news/wire/letters/model";
import { newsWireModule } from "../plugins/builtin/markets/news/wire";
import { newsCategories, newsLabel } from "../plugins/builtin/markets/news/wire/news-labels";
import { tickerNewsModule } from "../plugins/builtin/markets/news";
import { NEWS_FALLBACK_NOTICE, newsFallbackNotice } from "../sources/gloomberb-cloud/news";
import { reportFooterInfo } from "../plugins/builtin/shared/source-footer";
import type { AppState } from "../state/app/context";
import { appendPaneTicker, parseTickerListInput } from "../tickers/list";
import { createPaneInstance } from "../types/config";
import type { HeadlessPaneFreshness, PaneDef, PaneSettingsContext } from "../types/plugin";
import { colors } from "../theme/colors";
import { displayWidth } from "../utils/format";
import { saysStale } from "../utils/stale-words";
import { localizedHistoryFailure, localizedUiError } from "../utils/ui-error-text";
import { fxVolatilityNote, optionsUnavailableDetails } from "../market-data/options-alternatives";
import { dateOptionError } from "../utils/calendar-date";
import { missingExpiryText } from "../utils/option-expiry";
import { countryOptions, countryStats } from "../plugins/builtin/macro/econ-statistics/countries";
import { statName, statText } from "../plugins/builtin/macro/econ-statistics/display";
import { readerClockSetting, setReaderClockZone } from "../utils/utc-time";
import { financialTemplate, financialText } from "../plugins/builtin/equities/ticker-detail/financials/display";
import { getLanguage, setLanguage, t, tc, tf } from ".";
import { validateTape } from "../plugins/builtin/equities/time-sales/client";
import { tapeConditionWords } from "../plugins/builtin/equities/time-sales/model";
import { extendedLineParts, QuoteMonitorCard, terminalQuoteHeader } from "../plugins/builtin/equities/ticker-detail/quote-monitor/card";
import { shownTapeConditions, tapeColumns, tapeFieldLayout, tapeText } from "../plugins/builtin/equities/time-sales/display";
import { act, createElement } from "react";
import { createOpenTuiTestHarness } from "../renderers/opentui/test-utils";
import { sessionQuotes } from "../test-support/test-fixture-session-quotes";
import { displayCell } from "./scoped-display";
import { createDataTableCsv } from "../components/data-table/export";
import { reportedRows } from "../components/ui/data-table";
import {
  buildIssuerColumns,
  buildTradeColumns,
  cdsObservationOf,
  type CdsSpreadLevel,
} from "../plugins/builtin/credit/cds/model";
import {
  cdsDisplayNotional,
  cdsDisplayUpfront,
  cdsNoLevelMessage,
  cdsNoTradesMessage,
  cdsSpreadFigures,
  cdsText,
  localizeCdsColumns,
} from "../plugins/builtin/credit/cds/display";
import { cdsModule } from "../plugins/builtin/credit/cds";
import { SINGLE_NAME_CDS_SERIES } from "../plugins/builtin/credit/cds/series";
import { chartText } from "../components/chart/chart-text";
import { catalogRowsFromEntries, filterCatalogRows } from "../plugins/builtin/equities/chart-composer/catalog-inventory";
import { buildSeriesCatalogSuggestions } from "../plugins/builtin/equities/chart-composer/series-catalog";
import { fixedIncomeSentence, fixedIncomeText, localizeFixedIncomeColumns } from "../plugins/builtin/credit/fixed-income/display";
import { creditIndexName, creditLoadError } from "../plugins/builtin/credit/credit-conditions/display";
import { CREDIT_SERIES, creditRegion, creditSeriesIn, normalizeCreditSeries } from "../plugins/builtin/credit/credit-conditions/model";
import { creditConditionsModule } from "../plugins/builtin/credit/credit-conditions";
import { FIXED_INCOME_SECTIONS } from "../plugins/builtin/credit/fixed-income/model";
import {
  localizeOptionColumns,
  optionDaysToExpiry,
  optionDisplayCell,
  optionExpiryDate,
  optionExpiryDay,
  optionHiddenFieldsText,
  optionModelSpotStampText,
  optionOpenInterestAsOfLabel,
  optionOiShortText,
  optionPositionText,
  optionVolumeSessionLabel,
  optionVolumeShortText,
  optionsTemplate,
  optionsText,
  optionsUiMessage,
} from "../plugins/builtin/derivatives/options/display";
import { analyticsAsOfRows } from "../plugins/builtin/derivatives/options/analytics-as-of";
import { optionsSummaryItems } from "../plugins/builtin/derivatives/options/summary-band";
import { createOptionColumns, OPTION_FIELD_DEFS, renderOptionCell } from "../plugins/builtin/derivatives/options/table";
import { STRIKE_WINDOW_PRESETS, strikeWindowShortLabel } from "../plugins/builtin/derivatives/options/strike-window";
import { optionsModule } from "../plugins/builtin/derivatives/options";
import { optionContractFields } from "../plugins/builtin/equities/ticker-detail/overview/option-contract";
import { buildOverviewCds } from "../plugins/builtin/equities/ticker-detail/overview/model";
import { chartLabel, chartMessage, seriesDisplayName, seriesNameCell } from "../plugins/builtin/equities/chart-composer/series-display";
import { CHART_SPEC_SETTING_KEY } from "../plugins/builtin/equities/chart-composer/chart-spec";
import { buildChartComposerPaneSettingsDef } from "../plugins/builtin/equities/chart-composer/settings";
import { describeChartResolution, formatChartDateWindow } from "../plugins/builtin/equities/chart-composer/viewport-labels";
import { firstRunWatchlist, applyFirstRunLayout, buildFirstRunLayout } from "../components/onboarding/first-run-workspace";
import { choiceIndex, choiceList, choiceMatches } from "../components/ui/choice-dialog";
import { queryBarFilterSummary } from "../components/ui/query-bar-keys";
import { runPluginCommandDirect } from "../components/command-bar/commands/plugin/items";
import { buildPluginInstallItem } from "../components/command-bar/routes/root/plugin-install";
import type { ConfirmModalOptions } from "../components/form-modal/request";
import { copyPanePicture } from "../components/layout/shell/pane/actions";
import { capturePaneCells, paneToCapture } from "../components/layout/shell/pane/capture";
import { registerCloudAuthCommands } from "../plugins/builtin/cloud/auth-commands";
import type { PluginRegistry } from "../plugins/registry";
import { reportPaneBug } from "../shares/bug-report-flow";
import { registerPaneChatSharing } from "../shares/chat";
import { sharePaneLink } from "../shares/flow";
import type { CommandDef, GloomPluginContext } from "../types/plugin";
import { createManualWatchlist } from "../portfolio/mutations";
import { createDefaultConfig } from "../types/config";
import { normalizeLoadedConfig } from "../data/config/store/normalize";
import { accountText } from "../plugins/builtin/cloud/account-management/display";
import { alertsText } from "../plugins/builtin/app/alerts/words";
import { ambiguousNumberMessage, parseTypedNumber } from "../utils/decimal-comma";
import { ownLabel, scopedText } from "./scoped-display";
import { collectionDisplayName, layoutDisplayName } from "./workspace-names";
import type { ChartSpec } from "../time-series/types";
import { signalText } from "../plugins/builtin/shared/signals/signal-display";
import { signalPreviewLine, signalSummary } from "../plugins/builtin/shared/signals/signal-summary";
import { signalGraphic } from "../plugins/builtin/shared/signals/signal-graphic";

/** What the exchange statement, dividend, disclosure and SEC panes look up: the call, its English, its zh-CN. */
const LOOKUPS: ReadonlyArray<[read: () => string, english: string, chinese: string]> = [
  [() => financialText("Metric"), "Metric", "项目"],
  [() => financialText("No exchange figures"), "No exchange figures", "暂无交易所财务数据"],
  [() => financialTemplate("{months} months ended {date}", { months: 6, date: "D" }), "6 months ended D", "截至D的6个月"],
  [() => financialTemplate("As of {date}", { date: "D" }), "As of D", "截至D"],
  [() => financialTemplate("{publisher} export {date}", { publisher: "TWSE", date: "D" }), "TWSE export D", "TWSE 导出于 D"],
  [() => financialTemplate("{label} (per share)", { label: "EPS" }), "EPS (per share)", "EPS（每股）"],
  [() => tc("disclosure:", "Results"), "Results", "业绩"],
  [() => tc("sec:", "Open filing"), "Open filing", "打开原始申报"],
  [() => tc("sec:", "Documents"), "Documents", "申报文件"],
  [() => t("Open dividend schedule"), "Open dividend schedule", "打开分红日程"],
  [() => t("Loading dividends..."), "Loading dividends...", "正在加载分红…"],
  [() => t("No cash distributions reported."), "No cash distributions reported.", "暂无现金分红记录。"],
  [() => tf("No dividend data found for {symbol}", { symbol: "80700:HKEX" }), "No dividend data found for 80700:HKEX", "暂无 80700:HKEX 的分红数据。"],
  [() => t("Dividend history unavailable."), "Dividend history unavailable.", "分红历史不可用。"],
  [() => tf("Payable {date}", { date: "D" }), "Payable D", "支付日 D"],
  [() => t("Readable filing content was not available for this document."),
    "Readable filing content was not available for this document.", "此申报没有可阅读的内容。"],
  [() => t("Source / form"), "Source / form", "来源 / 表单"],
  [() => t("Loading presentations..."), "Loading presentations...", "正在加载演示材料…"],
  [() => t("Only pricing supplements."), "Only pricing supplements.", "只有定价补充文件。"],
  [() => t("Turn on Pricing supplements to list them."), "Turn on Pricing supplements to list them.", "开启定价补充文件即可列出。"],
];

afterEach(() => setLanguage("en"));

const tui = createOpenTuiTestHarness();

test("valuation settings and inverted zones use display names while keeping the source identifiers", () => {
  const settings = buildValuationSettingsDef();
  const fields = settings.fields;
  const original = JSON.stringify(fields);
  setLanguage("zh-CN");
  const shown = shownPaneSettings("market-valuation", fields);
  const choices = shown.find((field) => field.key === "indicator");
  if (!choices || !("options" in choices)) throw new Error("Missing indicator choices");
  expect(choices.options.map((item) => item.value)).toEqual(INDICATORS.map((item) => item.id));
  expect(choices.options[0]?.label).toBe("巴菲特指标");
  for (const indicator of INDICATORS) {
    const scale = zoneScaleGeometry(indicator, 1, 72);
    expect(scale.leftLabel).toBe(higherIsExpensive(indicator) ? "低估" : "高估");
    expect(scale.fairLabel).toBe("合理");
  }
  expect(JSON.stringify(fields)).toBe(original);
  for (const language of ["en", "zh-TW", "ja", "ko", "es"] as const) {
    setLanguage(language);
    expect(shownPaneSettings("market-valuation", fields)).toBe(fields);
  }
});

test("filing and statement lookups follow a runtime language switch without drawing their context", () => {
  for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    for (const [read, english, chinese] of LOOKUPS) {
      expect(read()).toBe(language === "zh-CN" ? chinese : english);
    }
  }
});

test("the SEC pane templates keep their English names, which the CLI matches on", async () => {
  setLanguage("zh-CN");
  const { secModule } = await import("../plugins/builtin/filings/sec");
  expect(secModule.paneTemplates?.map((template) => template.label)).toEqual(["SEC", "Fund Facts"]);
});

const RAW_SCOPED_KEY = /(?:news:|table-header|earnings[A-Z]|letters[A-Z]|disclosure:|sec:)/;
const SAMPLE_LETTER = {
  id: "letter-1",
  title: "Annual letter",
  entity: "Example Fund",
  kind: "shareholder_letter",
  date: "2026-12-18",
  date_basis: "filed",
  url: "https://example.invalid/letter",
} as const;

function settingsOf(def: Pick<PaneDef, "settings">, context: PaneSettingsContext) {
  return typeof def.settings === "function" ? def.settings(context) : def.settings;
}

test("scoped news, letters and earnings labels switch at runtime without leaking keys", () => {
  for (const language of ["en", "zh-CN", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    const values = [
      newsLabel("Filings"),
      newsLabel("M&A"),
      formatNewsCategoryForColumn("m&a"),
      ...newsCategories(["m&a"]),
      earningsText("Ticker"),
      earningsText("Analysts"),
      earningsText("Portfolio"),
      earningsText("Watchlist"),
      tc("table-header", "STATUS"),
      tc("table-header", "NAME"),
      lettersErrorText(LETTERS_UNREADABLE_ERROR),
      lettersErrorText(LETTERS_UNAVAILABLE_ERROR),
      letterKindCell(SAMPLE_LETTER).text,
      letterDateBasisCell(SAMPLE_LETTER).text,
      ...letterColumns(140).map((column) => column.displayLabel ?? column.label),
      ...letterKindOptions().map((option) => option.label),
      ...breakingMutedSectorOptions().map((option) => option.label),
    ];
    for (const value of values) expect(value, `${language}: ${value}`).not.toMatch(RAW_SCOPED_KEY);
    // Reports, CSV and JSON of the pane read these, in English whatever the pane draws.
    expect([letterKindCell(SAMPLE_LETTER), letterDateBasisCell(SAMPLE_LETTER)].map(({ text, value, reportText }) => [value ?? text, reportText ?? text]))
      .toEqual([["Letter", "Letter"], ["Filed", "Filed"]]);
    expect(formatNewsCategory("m&a")).toBe("M&a");

    if (language === "zh-CN") {
      expect(newsLabel("Filings")).toBe("监管申报");
      expect(newsCategories(["m&a", "mna"])).toEqual(["并购"]);
      expect(earningsText("Ticker")).toBe("股票代码");
      expect(earningsText("Analysts")).toBe("分析师");
      expect(earningsText("Portfolio")).toBe("投资组合");
      expect(earningsText("Watchlist")).toBe("自选列表");
      expect(tc("table-header", "STATUS")).toBe("状态");
      expect(tc("table-header", "NAME")).toBe("名称");
      expect(lettersText("Published")).toBe("发布日期");
      expect(lettersText("File updated")).toBe("文件更新日期");
      expect(letterKindCell(SAMPLE_LETTER).text).toBe("股东信");
      expect(letterDateBasisCell(SAMPLE_LETTER).text).toBe("提交日期");
      expect(lettersErrorText(LETTERS_UNREADABLE_ERROR)).toBe("服务器返回的投资者信函数据无法读取");
      expect(lettersErrorText(LETTERS_UNAVAILABLE_ERROR)).toBe("投资者信函暂不可用。");
      expect(letterColumns(140).map((column) => column.displayLabel)).toEqual(["日期", "日期口径", "来源", "标题", "类型"]);
      expect(letterKindOptions().map((option) => option.label)).toEqual(["除年报外", "股东信", "备忘录", "评论", "年报", "全部"]);
      expect(Object.fromEntries(breakingMutedSectorOptions().map((option) => [option.value, option.label]))).toEqual({
        information_technology: "科技",
        energy: "能源",
        financials: "金融",
        health_care: "医疗健康",
        industrials: "工业",
        consumer_discretionary: "可选消费",
        consumer_staples: "必需消费",
        communication_services: "通信服务",
        materials: "原材料",
        utilities: "公用事业",
      });
      expect(BREAKING_SCOPE_OPTIONS.map((option) => t(option.label))).toEqual(["自选股与宏观新闻", "仅自选股", "仅宏观新闻", "全部"]);
    }

    if (language === "en") {
      expect(newsCategories(["m&a"])).toEqual(["M&a"]);
      expect(letterColumns(140).every((column) => column.displayLabel === undefined)).toBe(true);
      expect(letterKindOptions().map((option) => option.label)).toEqual([
        "All but annual reports", "Shareholder letters", "Memos", "Commentary", "Annual reports", "Everything",
      ]);
      expect(breakingMutedSectorOptions().map((option) => option.label)).toEqual([
        "Tech", "Energy", "Financials", "Health", "Industry", "Cons disc", "Cons stap", "Comms", "Materials", "Utilities",
      ]);
    }
  }
});

test("text added for Simplified Chinese alone stays English in every other language", () => {
  const plan = {
    add: [{ name: "AAPL", symbol: "AAPL", exchange: "NASDAQ" }],
    already: ["A", "B", "C", "D", "E", "F", "G", "H"],
    abroad: ["0700:HKEX"],
    overLimit: ["TSLA"],
  };
  const read = () => [
    loadingErrorFooterInfo(true, "1 of 2 news sources unavailable."),
    buildPaneStatusInfo({ stale: true }),
    reportFooterInfo(earningsBoardHeadless, { rows: [], metadata: { asOf: "2026-12-18" } }),
    [t("pin"), t("unpin"), t("pinned"), t("Pin Crosshair"), t("Unpin Crosshair"), t("toggle")],
    [listAlertsConfirm(plan), nothingToAddText({ ...plan, add: [] })],
    [letterColumns(140), letterKindOptions(), breakingMutedSectorOptions()],
    [localizedUiError("You can compare up to 10 tickers."), localizedUiError(CLOUD_OFF_MESSAGE)],
  ];
  const english = read();
  expect(english[4]).toEqual([{
    title: "Set 1 earnings alert?",
    body: ["When results are out: AAPL", "Already alerted: A, B, C, D, E, F +2 more", "Not a US listing: 0700:HKEX", "Past the 40 event alert limit: TSLA"],
    confirmLabel: "Set alert",
  }, "No earnings alerts to set. Already alerted: A, B, C, D, E, F +2 more. Not a US listing: 0700:HKEX. Past the 40 event alert limit: TSLA."]);
  for (const language of ["zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    expect(read(), language).toEqual(english);
  }
});

test("volatility keeps the listing, command and source label across language changes", () => {
  const definition = volatilityModule.panes![0]!;
  const title = (name: string, initialTab: string) => getBasePaneDisplayTitle(
    {} as Pick<AppState, "config" | "paneState">,
    createPaneInstance(definition.id, { title: name, settings: { initialTab } }), definition,
  );
  for (const language of ["en", "zh-CN", "ja", "ko", "es", "zh-TW", "zh-CN"] as const) {
    setLanguage(language);
    const cn = language === "zh-CN";
    expect(title("Settings", "board")).toBe("Settings");
    expect(title("VIX", "board")).toBe("VIX");
    for (const template of volatilityModule.paneTemplates!) {
      const curve = template.shortcut!.prefix === "VIX";
      const code = curve ? "VIX" : "VOLS";
      const tab = curve ? "curve" : "board";
      expect(template.createInstance!({} as never)).toMatchObject({ title: code, settings: { initialTab: tab } });
      expect(title(code, tab)).toBe(cn ? curve ? "VIX 期限曲线" : "VOLS 跨资产波动率" : code);
    }
    const names = VOLATILITY_INDICES.map((row) => boardName(row, language));
    expect(new Set(names).size).toBe(22);
    expect(names[VOLATILITY_INDICES.findIndex((row) => row.symbol === "^HSIL")]).toBe(cn ? "恒生指数" : "Hang Seng");
    expect(names.at(-1)).toBe(cn ? "标普500隐含相关性（3个月）" : "S&P 500 corr 3M");
    for (const row of VOLATILITY_INDICES) {
      const raw = "measures" in row ? row.measures : row.label;
      const shown = boardName(row, language);
      expect(displayWidth(shown)).toBeLessThanOrEqual(28);
      expect(displayCell(raw, shown).reportText ?? shown).toBe(raw);
      if (!cn) expect(shown).toBe(raw);
    }
    expect(shownTermState("partial", language)).toBeNull();
    expect(shownTermState("flat", language)).toBe(cn ? "平坦" : "Flat");
    expect(shownTermState("contango", language)).toBe(cn ? "升水" : "Contango");
    expect(shownTermState("backwardation", language)).toBe(cn ? "贴水" : "Backwardation");
  }
});

test("a story pane opened by id translates its stored default title and never a headline", () => {
  const paneDef = newsWireModule.panes!.find((pane) => pane.id === "news-story")!;
  const template = newsWireModule.paneTemplates!.find((entry) => entry.id === "news-story-pane")!;
  const open = (title?: string) => template.createInstance!({} as never, { arg: "6067684e", ...(title ? { values: { title } } : {}) } as never) as { title?: string };
  // Saved in English, as every saved layout has it: a detached window and the remote read it as it is.
  expect(open().title).toBe("Story");
  const shown = (title: string) => getBasePaneDisplayTitle({} as Pick<AppState, "config" | "paneState">, createPaneInstance("news-story", { title }), paneDef);
  setLanguage("zh-CN");
  expect(open().title).toBe("Story");
  expect(shown(open().title!)).toBe("报道");
  // Words the dictionary knows, as a headline.
  expect(t("Earnings")).not.toBe("Earnings");
  expect(shown(open("Earnings").title!)).toBe("Earnings");
  setLanguage("en");
  expect(shown("Story")).toBe("Story");
});

test("error text localizes counts and known failures while preserving provider detail", () => {
  const provider = "Provider says: request timed out";
  setLanguage("zh-CN");
  expect(localizedUiError(`1 of 2 news sources unavailable. ${provider}`))
    .toBe(`2 个新闻源中有 1 个暂不可用。 ${provider}`);
  expect(localizedUiError("1 of 2 RSS feeds unavailable.")).toBe("2 个 RSS 订阅源中有 1 个暂不可用。");
  expect(localizedUiError("News feed settings could not be read. Saved settings were kept."))
    .toBe("无法读取新闻订阅源设置，已保留原设置。");
  expect(localizedUiError("News feed was not found.")).toBe("未找到新闻订阅源。");
  expect(localizedUiError("Feed URL must be an http(s) URL.")).toBe("订阅源地址必须是 http(s) URL。");
  expect(localizedUiError("Feed name is required.")).toBe("请输入订阅源名称。");
  expect(localizedUiError("Story detail unavailable.")).toBe("新闻详情暂不可用。");
  expect(localizedUiError("Story detail identity mismatch.")).toBe("新闻详情暂不可用。");
  expect(localizedUiError("The earnings calendar is not available yet.")).toBe("财报日历暂不可用。");
  expect(localizedUiError("Earnings history is not available yet.")).toBe("历史财报暂不可用。");
  expect(localizedUiError("The server returned an invalid earnings calendar")).toBe("服务器返回的财报日历数据无效。");
  expect(localizedUiError("The server returned an invalid earnings history")).toBe("服务器返回的历史财报数据无效。");
  expect(localizedUiError(CLOUD_OFF_MESSAGE)).toBe("Gloom Cloud 已关闭。请在插件中启用后重新加载。");
  expect(localizedUiError(provider)).toBe(provider);

  // What the ticker lists and the tape throw, as they throw it: English, and translated only where a pane shows it.
  const thrown = (run: () => unknown) => {
    try { run(); } catch (error) { return (error as Error).message; }
    return null;
  };
  const refusals = [
    thrown(() => parseTickerListInput("A B C D E F G H I J K")),
    thrown(() => parseTickerListInput(",")),
    thrown(() => appendPaneTicker(["AAPL", "MSFT", "NVDA"], "AMZN", 3)),
    scopedSymbolsFromSettings({ symbolsText: "A B C D E F G H I J K" }).error,
    thrown(() => validateTape({} as never, "AAPL", "NASDAQ")),
  ];
  expect(refusals).toEqual([
    "You can compare up to 10 tickers.", "Enter at least one ticker.", "This pane accepts up to 3 tickers.", "You can compare up to 10 tickers.",
    "The server returned an invalid tape snapshot",
  ]);
  expect(refusals.map((message) => localizedUiError(message!))).toEqual([
    "最多可比较 10 只股票。", "请至少输入一只股票。", "此面板最多可添加 3 只股票。", "最多可比较 10 只股票。",
    "服务器返回的逐笔行情快照无效。",
  ]);
});

test("shared footer status and dates follow the display language", () => {
  const previousZone = readerClockSetting();
  setReaderClockZone("Asia/Shanghai");
  try {
    const footerText = (segments: readonly { parts: readonly { text: string }[] }[]) => segments.flatMap((segment) => segment.parts.map((part) => part.text)).join(" ");
    const reportsStale = (text: string) => deriveRenderedFreshness(undefined, { footerText: text, cellTimes: [] }).status === "stale";
    setLanguage("zh-CN");
    expect(loadingErrorFooterInfo(true, null)[0]?.parts[0]?.text).toBe("加载中");
    expect(loadingErrorFooterInfo(false, "1 of 2 news sources unavailable.")[0]?.parts[0]?.text)
      .toBe("2 个新闻源中有 1 个暂不可用。");
    expect(staleFooterSegment().parts[0]?.text).toBe("过期");
    expect(buildPaneStatusInfo({
      stale: true,
      info: [{ id: "source", asOf: true, parts: [{ text: "已过期（23 天前）", tone: "muted" }] }],
    })).toHaveLength(1);
    // The report of a rendered view reads the footer it was drawn with.
    expect(reportsStale(footerText(buildPaneStatusInfo({ stale: true })))).toBe(true);
    expect(reportsStale("此次登录已过期。")).toBe(false);

    const asOf = "2026-12-18T12:00:00Z";
    const footerDate = (value: string) => reportFooterInfo(earningsBoardHeadless, { rows: [], metadata: { asOf: value } })[0]?.parts[0]?.text;
    expect(footerDate(asOf)).toBe("周五 2026年12月18日 20:00 上海");
    expect(footerDate("2026-12-18")).toBe("周五 2026年12月18日");

    setLanguage("en");
    expect(loadingErrorFooterInfo(true, null)[0]?.parts[0]?.text).toBe("loading");
    expect(staleFooterSegment().parts[0]?.text).toBe("stale");
    expect(reportsStale(footerText(buildPaneStatusInfo({ stale: true })))).toBe(true);
    expect(footerDate(asOf)).toBe("Fri 18 Dec 2026 20:00 Shanghai");
  } finally {
    setReaderClockZone(previousZone);
  }
});

test("a Chinese footer date is the day and time its English line states, on any reader's clock", () => {
  const previousZone = readerClockSetting();
  const dates = (asOf: string, freshness: HeadlessPaneFreshness = {}) => ["en", "zh-CN"].map((language) => {
    setLanguage(language);
    return reportFooterInfo(earningsBoardHeadless, { rows: [], metadata: { asOf }, freshness }, { now: Date.parse("2026-12-24T09:00:00Z") })[0]?.parts[0]?.text;
  });
  try {
    for (const zone of ["America/New_York", "Asia/Shanghai"]) {
      setReaderClockZone(zone);
      // Midnight UTC on a dataset is a calendar date, not an evening before or a time it never stated.
      expect(dates("2026-12-18T00:00:00Z")).toEqual(["Fri 18 Dec 2026", "周五 2026年12月18日"]);
    }
    setReaderClockZone("America/New_York");
    // A feed's midnight is an instant, on the reader's clock.
    expect(dates("2026-12-18T00:00:00Z", { status: "delayed" })).toEqual(["Thu 17 Dec 2026 19:00 ET", "周四 2026年12月17日 19:00 ET"]);
    // Several sources are dated by their newest day, and today's date is left out.
    const sources = (asOf: string) => ({ sources: [{ source: "Binance", asOf }, { source: "Bybit", asOf: "2026-12-17T12:00:00Z" }] });
    expect(dates("2026-12-18", sources("2026-12-18T12:00:00Z"))).toEqual(["Binance and Bybit · Fri 18 Dec 2026", "Binance and Bybit · 周五 2026年12月18日"]);
    expect(dates("2026-12-24", sources("2026-12-24T08:00:00Z"))).toEqual(["Binance and Bybit", "Binance and Bybit"]);
  } finally {
    setReaderClockZone(previousZone);
  }
});

test("a footer says its data is stale in either language, and an expired sign-in does not", () => {
  expect(["stale (23 days old)", "过期", "DTCC · 报价过期", "已过期（23 天前）", "DTCC · 已过期"].map(saysStale)).toEqual([true, true, true, true, true]);
  expect(["此次登录已过期。按 r 获取新链接。", "此总额已过期。请重新查看。", "real-time"].map(saysStale)).toEqual([false, false, false]);
});

test("a failure the pane's body already says is left out of its footer in either language", () => {
  const unavailable = "Earnings history is not available yet.";
  const footerErrors = (error: string) => combinePaneFooterRegistrations(new Map([
    ["body", { said: ["Earnings history unavailable", unavailable] }],
    ["status", { info: buildPaneStatusInfo({ error }) }],
  ])).info.flatMap((segment) => segment.notes ?? []);
  for (const language of ["zh-CN", "en", "ja"]) {
    setLanguage(language);
    expect(footerErrors(unavailable)).toEqual([]);
  }
  setLanguage("zh-CN");
  expect(footerErrors("1 of 2 news sources unavailable.")).toEqual(["2 个新闻源中有 1 个暂不可用。"]);
});

test("earnings periods, pinned moments and target settings follow the display language", () => {
  const period = {
    periodKind: "quarter" as const,
    periodMonths: 3,
    periodFiscalYear: null,
    fiscalHalf: null,
    fiscalQuarter: null,
    fiscalPeriod: "2026-12",
  };
  const q3 = { ...period, fiscalQuarter: { fiscalQuarter: 3, fiscalYear: 2027 } };
  const periodWidth = () => historyColumns(240, [period as never]).find((column) => column.id === "period")?.width;
  const at = Date.parse("2026-12-18T12:00:00Z");
  const now = Date.parse("2026-12-18T14:00:00Z");
  setLanguage("zh-CN");
  expect(displayPeriodText(period)).toBe("2026年12月");
  expect(periodText(period)).toBe("Dec 2026");
  expect(renderHistoryCell(period as never, { id: "period", label: "QTR", width: 8, align: "left" } as never)).toMatchObject({
    text: "2026年12月",
    value: "Dec 2026",
    reportText: "Dec 2026",
  });
  // Ten cells, wider than the column a quarter's name takes.
  expect(periodWidth()).toBe(10);
  expect(displayPeriodText(q3)).toBe("Q3 FY27");
  expect(pinnedMomentFooterSegment(at, now, "Asia/Shanghai")).toEqual({
    id: "pinned-moment",
    capture: true,
    title: "十字光标已固定于 2026年12月18日, 20:00 上海",
    parts: [{ text: "已固定 12月18日 20:00 上海", tone: "muted" }],
    variants: [[{ text: "已固定", tone: "muted" }]],
  });

  const context = {
    config: { pluginConfig: { news: {} } },
    settings: { symbolsText: "AAPL, MSFT" },
    paneState: {},
    paneType: "ticker-news",
    activeTicker: null,
  } as unknown as PaneSettingsContext;
  const drawn = (def: Pick<PaneDef, "settings">) => {
    const settings = settingsOf(def, context)!;
    return [settings.title ?? "", ...settings.fields.map((field) => field.label)].map(t);
  };
  const tickerDef = tickerNewsModule.panes!.find((pane) => pane.id === "ticker-news")!;
  const breakingDef = newsWireModule.panes!.find((pane) => pane.id === "news-breaking")!;
  const earningsDef = earningsModule.panes!.find((pane) => pane.id === "earnings-calendar")!;
  expect(drawn(tickerDef)).toEqual(["个股新闻设置", "已屏蔽来源", "已屏蔽关键词"]);
  expect(drawn(breakingDef)).toEqual(["突发新闻设置", "通知", "通知范围", "已屏蔽行业"]);
  expect(drawn(earningsDef)).toEqual(["财报范围", "股票代码"]);

  setLanguage("en");
  expect(displayPeriodText(period)).toBe("Dec 2026");
  expect(periodWidth()).toBe(8);
  expect(pinnedMomentFooterSegment(at, now, "Asia/Shanghai").title).toBe("Crosshair pinned at 18 Dec 2026, 20:00 Shanghai");
  expect(drawn(tickerDef)).toEqual(["Ticker News Settings", "Muted Sources", "Muted Keywords"]);
  expect(drawn(breakingDef)).toEqual(["Breaking News Settings", "Notifications", "Notify About", "Muted Sectors"]);
  expect(drawn(earningsDef)).toEqual(["Earnings Scope", "Tickers"]);
});

test("the notice a report prints over fallback stories stays English", () => {
  setLanguage("zh-CN");
  expect(newsFallbackNotice("GC=F", "cocoa")).toBe("No stories are filed under GC=F; these mention cocoa.");
  expect(tf(NEWS_FALLBACK_NOTICE, { ticker: "GC=F", searchedFor: "cocoa" })).toBe("GC=F 暂无相关新闻；以下为提及 cocoa 的报道。");
});

test("options and CDS domain labels stay scoped and switch language at runtime", () => {
  for (const language of ["en", "zh-CN", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    const optionColumns = localizeOptionColumns(
      createOptionColumns(["bid", "ask", "spread", "last", "iv", "volume", "openInterest", "extrinsicPerYear", "costOfSpot"]),
      language,
    );
    const issuerColumns = localizeCdsColumns(buildIssuerColumns(), language);
    const tradeColumns = localizeCdsColumns(buildTradeColumns(120, true, "USD"), language);
    const values = [
      ...optionColumns.map((column) => column.displayLabel ?? column.label),
      ...issuerColumns.map((column) => column.displayLabel ?? column.label),
      ...tradeColumns.map((column) => column.displayLabel ?? column.label),
      optionsText("Call", language),
      optionsText("Put", language),
      optionsTemplate("Selected {strike} {side} unavailable", { strike: "300", side: "call" }, language),
    ];
    for (const value of values) expect(value, `${language}: ${value}`).not.toMatch(/(?:options:|cds:|signal:)/);

    // Raw definitions stay English, so changing language never rewrites exports, reports or templates.
    expect(createOptionColumns(["bid"]).find((column) => column.field === "bid")?.label).toBe("C BID");
    expect(buildIssuerColumns().find((column) => column.id === "trades")?.label).toBe("TRADES");
    expect(buildTradeColumns(120).find((column) => column.id === "upfront")?.label).toBe("ABS UPFRONT");
    expect(SINGLE_NAME_CDS_SERIES[0]!.name).toBe("5Y CDS spread");

    if (language === "zh-CN") {
      expect(optionColumns.find((column) => column.field === "bid" && column.side === "call")?.displayLabel).toBe("C买价");
      expect(optionColumns.find((column) => column.field === "openInterest" && column.side === "put")?.displayLabel).toBe("P未平仓");
      expect(optionColumns.find((column) => column.field === "strike")?.displayLabel).toBe("行权价");
      expect(issuerColumns.find((column) => column.id === "trades")?.displayLabel).toBe("成交笔数");
      expect(issuerColumns.find((column) => column.id === "last")?.displayLabel).toBe("最近成交");
      expect(tradeColumns.find((column) => column.id === "spread")?.displayLabel).toBe("利差");
      expect(tradeColumns.find((column) => column.id === "upfront")?.displayLabel).toBe("前端费用绝对值 USD");
      // The same English word keeps its own meaning in the other panes that draw it.
      expect(t("Last")).toBe("最后");
      expect(t("Spread")).toBe("价差");
      expect(t("Treasury")).toBe("Treasury");
      expect(t("Bonds")).toBe("Bonds");
      expect(optionsText("Treasury", language)).toBe("国债收益率");
      expect(optionsText("Call", language)).toBe("认购");
      expect(optionsText("Put", language)).toBe("认沽");
      expect(optionsTemplate("Selected {strike} {side} unavailable", { strike: "300", side: "认购" }, language))
        .toBe("所选 300 认购合约不可用");
    } else {
      expect(optionColumns.every((column) => column.displayLabel === undefined)).toBe(true);
      expect(issuerColumns.every((column) => column.displayLabel === undefined)).toBe(true);
      expect(tradeColumns.every((column) => column.displayLabel === undefined)).toBe(true);
      expect(optionsText("Call", language)).toBe("Call");
      expect(optionsText("Put", language)).toBe("Put");
    }
  }

  // The table draws `displayLabel` but CSV keeps the original English header.
  setLanguage("zh-CN");
  const localized = localizeOptionColumns(createOptionColumns(["bid", "ask", "strike"]), "zh-CN");
  const csv = createDataTableCsv({
    columns: localized,
    items: [1],
    renderCell: (_row, column) => ({ text: column.id }),
  });
  expect(csv.replace(/^\uFEFF/, "").split(/\r?\n/)[0]).toBe("C BID,C ASK,STRIKE,P ASK,P BID");
  expect(OPTION_FIELD_DEFS.find((field) => field.id === "last")?.label).toBe("Last");
  expect(STRIKE_WINDOW_PRESETS[0]?.label).toBe("All strikes");
});

test("a long symbol leaves a visible overnight heading and the print's own clock", () => {
  for (const [language, width, symbol, closeWidth, clock, price, change] of [
    ["zh-CN", 28, "LONGNAME:XNAS", 14, "22:47 ET", "$131.23", -2.8],
    ["ja", 34, "LONGSYMBOL12345:XNAS", 12, "11:47 Shanghai", "$103.02", 1],
    ["es", 34, "LONGSYMBOL12345:XNAS", 12, "11:47 Shanghai", "$103.02", 1],
  ] as const) {
    setLanguage(language);
    const header = terminalQuoteHeader(width, symbol.length, closeWidth, true);
    expect(header.stacked).toBe(true);
    for (const kind of ["mark", "trade"] as const) {
      const line = extendedLineParts({
        session: "OVERNIGHT", price: Number(price.slice(1)), mark: kind === "mark" ? true : undefined, changePercent: change,
      }, price, clock, width - 2, kind, { headingRoom: header.room });
      expect(line?.label).toContain(clock);
      expect(line?.figures).toContain(price);
      expect(line?.heading).toMatch(kind === "mark" ? /中间价|mid|仲値|medio/ : /成交价|trade|trd/);
    }
  }
});

test("a short overnight quote keeps its kind and the print's clock, even when the heading moves up", () => {
  const overnight = { session: "OVERNIGHT", price: 103 } as const;
  for (const language of ["en", "zh-CN", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    for (const clock of ["15:29 UTC", "23:29 上海", "10:29 ET"]) {
      for (const room of [26, 28, 32, 62]) {
        const mark = extendedLineParts({ ...overnight, mark: true }, "$103.00", clock, room, "mark", { headingRoom: 13 });
        const trade = extendedLineParts(overnight, "$103.00", clock, room, "trade", { headingRoom: 13 });
        expect(mark).not.toEqual(trade);
        for (const line of [mark, trade]) {
          expect(line?.label).toContain(clock);
          expect(line?.figures).toBe("$103.00 —");
        }
      }
    }
    expect(extendedLineParts(overnight, "$103.00", null, 12, undefined)?.label).toBe("ON");
    const stacked = extendedLineParts({ ...overnight, mark: true }, "$12,345.67", "23:29 Shanghai", 28, "mark", { wrapFigures: true });
    expect(stacked?.stacked).toBe(true);
    expect(stacked?.label).toContain("23:29 Shanghai");
  }
});

test("a tape detail breaks before the venue or stamp instead of clipping its last cells", () => {
  const stamp = "2026-07-15 15:30:00.123456789 UTC";
  expect(tapeFieldLayout(120, "记录时间", stamp)).toMatchObject({ inline: true, labelWidth: 14 });
  expect(tapeFieldLayout(30, "记录时间", stamp)).toMatchObject({ inline: false, labelWidth: 0 });
  expect(tapeFieldLayout(28, "卖价", "101.00", "29 整手 · N").inline).toBe(true);
  expect(tapeFieldLayout(28, "Conditions", "regular sale", "I F ?")).toMatchObject({ inline: false, labelWidth: 11 });
  expect(tapeFieldLayout(28, "e\u0301", "12345678901234567890123").inline).toBe(true);
});

test("a stale or failed quote on a short card keeps the overnight kind and price with the warning and the close's clock", async () => {
  const at = Date.parse("2026-10-13T02:47:00Z");
  const quote = {
    ...sessionQuotes("AAPL").overnight, regularCloseSessionDate: "2026-10-12", changeSessionDate: "2026-10-13",
    previousClose: 133.83, regularClose: 135.03, regularChange: 1.2, regularChangePercent: 0.9, change: 1.2, changePercent: 0.9,
    price: 131.23, overnightPrice: 131.23, overnightChange: -3.8, overnightChangePercent: -2.81, lastUpdated: at, lastTradeTime: at,
  };
  const history = Array.from({ length: 12 }, (_, day) => ({ date: new Date(at - (12 - day) * 86_400_000), close: 128 + day / 2 }));
  const zone = readerClockSetting();
  const now = spyOn(Date, "now").mockReturnValue(at + 1_000);
  setReaderClockZone("America/New_York");
  const drawn = async (symbol: string, width: number, height: number, state: "stale" | "error", overnightPriceKind: "mark" | "trade") => {
    const data = { ...quote, symbol, overnightPriceKind, stale: state === "stale" };
    const card = createElement(QuoteMonitorCard, {
      symbol, ticker: null, cachedFinancials: null, width, height, chartPeriod: "1M", valueFlashingEnabled: false,
      showRightDivider: false, showBottomDivider: false, onOpen: () => {},
      quoteEntry: state === "stale"
        ? { phase: "ready", data, lastGoodData: data, error: null }
        : { phase: "error", data: null, lastGoodData: data, error: { reasonCode: "NETWORK", message: "Error quote" } },
      chartEntry: { phase: "ready", data: history, lastGoodData: history, error: null },
    } as unknown as Parameters<typeof QuoteMonitorCard>[0]);
    await act(async () => { await tui.render(card, { width, height }); });
    await tui.setup().renderOnce();
    return tui.frame().trimEnd().split("\n").map((line) => line.trimEnd());
  };
  try {
    for (const kind of ["mark", "trade"] as const) {
      const label = kind === "mark" ? /\b(ON|Overnight) mid\b/ : /\b(ON|Overnight) (trade|trd)\b/;
      for (const state of ["stale", "error"] as const) {
        for (const width of [32, 33, 34, 35]) {
          for (const height of [3, 4, 5]) {
            const lines = await drawn("AAPL", width, height, state, kind);
            const print = lines.find((line) => line.includes("$131.23 -2.81%"));
            expect(print).toMatch(label);
            expect(lines.join("\n")).toMatch(/AAPL[^]*\$135\.03[^]*\+1\.20 \+0\.90%/);
            expect(lines.join("\n")).toMatch(height === 3 ? /STALE|ERROR/ : state === "stale" ? /Stale quote/ : /Error quote/);
            if (height === 4) expect(lines[3]).toMatch(/^ 16:00 ET · ON .*22:47 ET$/);
            else expect(print).toContain("22:47 ET");
          }
        }
        // No line holds this symbol or the regular move beside the whole print: only its percent goes.
        const long = await drawn("LONGSYMBOL12345:XNAS", 34, 4, state, kind);
        expect(long[0]).toBe(" LONGSYMBOL12345:XNAS     $135.03");
        expect(long[1]).toMatch(kind === "mark" ? /^ ON mid \$131\.23 +\+1\.20 \+0\.90%$/ : /^ ON trade \$131\.23 +\+1\.20 \+0\.90%$/);
        expect(long[3]).toContain("16:00 ET");
      }
    }
  } finally {
    await tui.destroy();
    setReaderClockZone(zone);
    now.mockRestore();
  }
});

test("the tape translates conditions by code, and leaves its raw columns and trade text in exports", () => {
  const codes = ["@", "I", "open", "O", "F", "?"];
  const raw = tapeConditionWords(codes);
  const columns = [
    { id: "bidSize", label: "LOTS", width: 8 },
    { id: "askSize", label: "LOTS", width: 8 },
  ];
  for (const language of ["en", "zh-CN", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    const shown = shownTapeConditions(codes);
    const chinese = language === "zh-CN";
    // A code the source sends as a word stays that code; only the words the app has for a code are translated.
    expect(shown).toBe(chinese ? "零股 · open · 开盘成交 · ISO · ?" : raw);
    // Prints on a tape. The plain word is the profile field for what a member trades.
    expect(tapeText("Trades")).toBe(chinese ? "成交" : "Trades");
    // Both columns are LOTS in an export; on screen each names its side.
    const headings = tapeColumns(columns, language);
    expect(new Set(headings.map((column) => column.displayLabel ?? column.label)).size).toBe(chinese ? 2 : 1);
    expect(headings.map((column) => [column.id, column.label])).toEqual([["bidSize", "LOTS"], ["askSize", "LOTS"]]);
    const table = {
      columns: [{ id: "conditions", label: "CONDITIONS", width: 12 }],
      items: [codes],
      renderCell: () => displayCell(raw, shown),
    };
    expect(createDataTableCsv(table).replace(/^\uFEFF/, "").trim().split(/\r?\n/)).toEqual(["CONDITIONS", raw]);
  }
});

test("table cells drawn in Chinese keep the English in the CSV and the pane's report", () => {
  setLanguage("zh-CN");
  const reported = (table: object) => reportedRows({ ...table, getItemKey: String, isSelected: () => false } as never)[0]!.cells;

  const catalog = {
    columns: [{ id: "series", label: "SERIES", width: 18, align: "left" as const }],
    items: ["5Y CDS spread", "Turnover days"],
    renderCell: (name: string) => seriesNameCell(name),
  };
  expect(catalog.items.map((name) => catalog.renderCell(name).text)).toEqual(["5年期 CDS 利差", "Turnover days"]);
  expect(createDataTableCsv(catalog).replace(/^\uFEFF/, "").trim().split(/\r?\n/)).toEqual(["SERIES", "5Y CDS spread", "Turnover days"]);
  expect(reported(catalog)[0]!.text).toBe("5Y CDS spread");

  // A last trade outside today's quotes, and counts that Chinese groups by ten thousand.
  const row = { strike: 300, put: { strike: 300, bid: 7, ask: 7.2, lastPrice: 5, volume: 0, openInterest: 1_230_000 } } as never;
  const columns = createOptionColumns(["last", "openInterest"]).filter((column) => column.side === "put");
  const english = (_: unknown, column: (typeof columns)[number]) => renderOptionCell(row, column, 0, { selected: false });
  const drawn = (_: unknown, column: (typeof columns)[number]) => optionDisplayCell(row, column, english(_, column));
  expect(columns.map((column) => drawn(row, column).text).sort()).toEqual(["123.0万", "旧价"]);
  expect(reported({ columns, items: [row], renderCell: drawn })).toEqual(reported({ columns, items: [row], renderCell: english }));
});

test("options and CDS display helpers isolate Simplified Chinese from English and zh-TW", () => {
  const expiry = Date.UTC(2026, 11, 18) / 1000;
  const before = Date.UTC(2026, 11, 1);
  setLanguage("zh-CN");
  expect(optionExpiryDate(expiry, "zh-CN")).toBe("2026年12月18日");
  expect(optionExpiryDay(expiry, "zh-CN", before)).toBe("12月18日");
  expect(optionDaysToExpiry(expiry, before, undefined, "zh-CN")).toBe("17天");
  expect(optionOpenInterestAsOfLabel({ date: "2026-12-22" }, "zh-CN")).toBe("未平仓量截至 2026年12月22日");
  expect(optionOiShortText("2026-12-22", "zh-CN")).toBe("未平仓量 12月22日");
  expect(optionVolumeSessionLabel("2026-12-22", "zh-CN")).toBe("2026年12月22日 成交量");
  expect(optionVolumeShortText("2026-12-22", "zh-CN")).toBe("成交量 12月22日");
  expect(optionsText(strikeWindowShortLabel({ kind: "all" }), "zh-CN")).toBe("全部");
  expect(optionsText(strikeWindowShortLabel({ kind: "delta", min: 0.7, max: 0.9 }), "zh-CN")).toBe("Δ .70-.90");
  expect(optionPositionText(-100, "call", 770, true, "zh-CN")).toBe("持仓：-100 张认购合约（空头），行权价 $770");
  expect(optionHiddenFieldsText(3, "zh-CN")).toBe("已隐藏 3 个字段");
  expect(optionModelSpotStampText({
    price: 342.43, observedAt: Date.UTC(2026, 11, 22, 17), valuationTime: Date.UTC(2026, 11, 22, 17), basis: "close", session: null,
  }, "zh-CN")).toBe("收盘 2026年12月22日");

  expect(optionsUiMessage("Expiry 2027-01-15 unavailable", "zh-CN")).toBe("到期日 2027-01-15 不可用");
  expect(optionsUiMessage("Underlying quote stale: Greeks and calculator unavailable", "zh-CN")).toBe("标的报价已过期：希腊值和计算器不可用");
  expect(optionsUiMessage("Treasury: Underlying quote unavailable", "zh-CN")).toBe("国债收益率：标的报价不可用");
  expect(optionsUiMessage("No paired two-sided quotes after cleaning: 187 zero open interest, 74 zero bid or ask", "zh-CN"))
    .toBe("清理后没有成对的双边报价：187 个未平仓量为零，74 个买价或卖价为零");
  expect(optionsUiMessage("Provider says: upstream timeout", "zh-CN")).toBe("Provider says: upstream timeout");
  const later = [1, 2, 3, 4, 5, 6].map((month) => Date.UTC(2027, month, 15) / 1000);
  expect(optionsUiMessage(missingExpiryText(expiry, [Date.UTC(2027, 0, 15) / 1000]), "zh-CN")).toBe("没有 2026-12-18 到期日；可选：2027-01-15");
  expect(optionsUiMessage(missingExpiryText(expiry, later, "AAPL"), "zh-CN")).toMatch(/^AAPL 没有 2026-12-18 到期日；可选：.+（另有 \d+ 个）$/);
  // An expiry the chain lists without contracts, with and without its ticker named.
  expect(optionsUiMessage(missingExpiryText(expiry, [expiry, ...later]), "zh-CN")).toMatch(/^2026-12-18 到期日没有返回期权合约；最近的其他到期日：/);
  expect(optionsUiMessage(missingExpiryText(expiry, [expiry, ...later], "AAPL"), "zh-CN")).toMatch(/^AAPL 2026-12-18 到期日没有返回期权合约；/);

  const enrichment = {
    asOf: "2026-12-22T10:00:00Z", neighbourAsOf: null, rateAsOf: [], spot: 342.43, spotAsOf: null,
  } as never;
  expect(analyticsAsOfRows(enrichment, "zh-CN")).toEqual([
    { label: "所选到期日", value: "2026-12-22T10:00:00Z" },
    { label: "相邻到期日", value: "不可用" },
    { label: "国债收益率", value: "不可用" },
    { label: "标的价", value: "342.43（时间不可用）" },
  ]);

  const summary = optionsSummaryItems({
    spot: { id: "spot", label: "标的价", value: "342.43", detail: "盘前 342.00" },
    summary: {
      atmImpliedVolatility: 0.163, historicalVolatility30d: 0.205, impliedHistoricalRatio: 0.8,
      atmStrike: 342.5, expirationVolume: 1_234_567, putCallVolumeRatio: 0.55, putCallOpenInterestRatio: 1.18,
      uncounted: { volume: 0, openInterest: 0 },
    } as never,
    enrichment: {
      expiration: expiry, neighbourExpiration: expiry + 4 * 86_400, skew25: -0.0088, termSlope: -0.0335,
      termSlopeAnnualized: false,
      expectedMove: { strike: 342.5, straddle: 2.26, straddlePercent: 0.66, sigma: 2.82, sigmaPercent: 0.82 },
    } as never,
    currency: "USD",
    ivRank: { stats: { rank: 18, percentile: 1, date: "2026-12-23" } as never },
    language: "zh-CN",
  });
  expect(summary.find((item) => item.id === "atm-iv")?.label).toBe("平值 IV");
  expect(summary.find((item) => item.id === "volume")?.value).toBe("123.5万");
  expect(summary.find((item) => item.id === "skew")?.detail).toBe("25Δ 认沽-认购");
  expect(summary.find((item) => item.id === "slope")?.detail).toBe("至 2026年12月22日");

  expect(cdsNoTradesMessage("No single-name CDS trades in the last 5 days.", "zh-CN")).toBe("最近 5 天没有单一实体 CDS 成交。");
  expect(cdsNoTradesMessage("No CDS trades for Foo Inc in the last 5 days.", "zh-CN")).toBe("Foo Inc 最近 5 天没有 CDS 成交。");
  expect(cdsNoTradesMessage("No CDS issuer matches FOO. Closest covered issuers: Foo Inc.", "zh-CN"))
    .toBe("没有与 FOO 匹配的 CDS 发行人。最接近的已覆盖发行人：Foo Inc。");
  expect(cdsNoLevelMessage("upfront-side-unknown", "2026-12-01", "zh-CN"))
    .toBe("2026-12-01 之后无法得出 5 年期水平：DTCC 成交只披露前端费用，未注明支付方");
  // Every observation the CDS footer can date is translated.
  expect([cdsObservationOf(1), cdsObservationOf("2026-12-01"), cdsObservationOf("2026-12-01", [{ date: "2026-12-01", kind: "settlement" }])]
    .map((observation) => cdsText(observation, "zh-CN"))).toEqual(["最近成交", "5年期水平", "结算价"]);
  expect(cdsDisplayNotional({ notional: 5_000_000, notionalCapped: true }, "zh-CN")).toBe("500万+");
  expect(cdsDisplayUpfront({ upfront: 895_000, upfrontCurrency: "USD" }, "USD", "zh-CN")).toBe("89.5万");

  const level: CdsSpreadLevel = {
    spreadBp: 160, date: "2026-12-22", change1wBp: 42.3, change1mBp: null,
    quote: "spread", upfrontPts: null, change1wPts: null, change1mPts: null, couponBp: null,
  };
  expect(buildOverviewCds({ issuer: "ACME", level }, "zh-CN")?.detail)
    .toEqual(["1周 +42.3bp · 12月22日", "1周 +42.3bp", "12月22日"]);
  const figures = cdsSpreadFigures({
    issuer: "ACME", points: [{ date: "2026-12-22", maturity: "2031-06-20", spreadBp: 239 }],
    change1W: 42.3, change1M: null, quote: "spread", couponBp: 500,
    upfrontPts: null, change1WPts: null, change1MPts: null, noLevelReason: null,
  } as never, [], "zh-CN");
  expect(figures.find((item) => item.id === "spread")?.label).toBe("5年期利差");
  expect(figures.find((item) => item.id === "1w")?.label).toBe("1周");
  // A level older than the newest print: the day and quote are that print's.
  const stale = cdsSpreadFigures({
    issuer: "ACME", points: [{ date: "2026-12-01", maturity: "2031-06-20", spreadBp: 239 }],
    change1W: null, change1M: null, quote: "spread", couponBp: 100, upfrontPts: null, change1WPts: null, change1MPts: null, noLevelReason: null,
  } as never, [{ eventAt: Date.UTC(2026, 11, 22, 17), maturity: "2031-12-20", spreadBp: 251, notional: 5_000_000, couponBp: 100 }] as never, "zh-CN");
  expect(stale[0]?.detailVariants?.[0]).toBe("2026-12-01 · 已过时：比最新成交（2026-12-22，251bp）早 21 天");

  for (const language of ["en", "zh-TW"] as const) {
    setLanguage(language);
    expect(optionDaysToExpiry(expiry, before, undefined, language)).toBe("17d");
    expect(cdsText("last trade", language)).toBe("last trade");
    expect(buildOverviewCds({ issuer: "ACME", level }, language)?.detail?.[1]).toBe("+42.3bp 1W");
    expect(cdsDisplayNotional({ notional: 5_000_000, notionalCapped: true }, language)).toBe("5M+");
    expect(cdsDisplayUpfront({ upfront: 895_000, upfrontCurrency: "USD" }, "USD", language)).toBe("895.0k");
    expect(optionsText(strikeWindowShortLabel({ kind: "all" }), language)).toBe("All");
  }
});

test("known option analytics and warning messages localize while provider text stays verbatim", () => {
  const known = [
    "Options enrichment was cancelled",
    "Options chain unavailable",
    "Options chain does not match underlying AAPL",
    "Options chain is stale",
    "Options chain does not match the selected expiration",
    "Options chain observation date unavailable",
    "Selected expiration unavailable",
    "Underlying quote unavailable",
    "Underlying quote observation date unavailable",
    "Treasury: Underlying quote unavailable",
    "Adjacent expiry: Options chain is stale",
    "Treasury rate unavailable",
    "Term slope uses option observations from different dates",
    "ATM straddle move unavailable from cleaned quotes",
    "Modeled expected move unavailable",
    "25-delta skew unavailable within observed strikes",
    "Adjacent-expiry term slope unavailable",
    "Underlying quote stale: Greeks and calculator unavailable",
    "Selected 300 call unavailable",
    "HV30 unavailable: invalid history date",
    "HV30 unavailable: contradictory prices in the history",
    "HV30 unavailable: missing or nonpositive close",
    "Daily history unavailable: intraday observations returned",
    "Daily history unavailable: observed cadence is weekly or slower",
    "Realized volatility unavailable: invalid history date",
    "Treasury 10Y rate held outside the published tenor range",
    "Treasury observation date unavailable",
    "Treasury interpolation uses different source dates",
    "Treasury source is stale",
    "No contracts listed yet",
    "Expiration has no remaining time value",
    "No usable quotes near the forward",
    "Quotes near the forward are crossed",
    "Quotes near the forward crossed after the close",
    "No paired two-sided quotes after cleaning: 187 zero open interest, 74 zero bid or ask",
    "Fewer than two cleaned OTM strikes are available",
    "3 butterfly arbitrage warnings",
    "1 butterfly arbitrage warning",
    "SVI needs at least five distinct observations",
    "SVI iteration limit reached",
    "SVI residual exceeds the fit tolerance",
    "SVI did not converge to valid parameters",
    "No paired two-sided quotes for put-call parity",
    "Invalid parity inputs",
    "Parity discount factor exceeds model precision",
    "Implied carry exceeds model precision",
    "Parity forwards are inconsistent with spot",
    "Parity strikes do not bracket spot",
    "Parity forward quote intervals disagree",
    "zero bid or ask",
    "wide spread",
    "zero open interest",
    "crossed",
    "stale duplicate",
    "invalid contract",
    "Options chain unavailable.",
    "Expiry 2027-01-15 unavailable",
    "Failed to load options",
    "Selected expiration unavailable.",
    "Loading strikes...",
    "No strikes in this window.",
    "No strikes available.",
    "No options available for AAPL.",
    "Options are not available for SOL-USD.",
    "Options on spot FX pairs (EURUSD=X) are not served.",
    "OTC FX volatility is not covered for EURUSD=X.",
    "Options on CME euro futures (6E=F) are not served.",
    "Options on HKEX listings (0700:HKEX) are not served.",
    "Options data covers US listings only, and 0700:HKEX is listed on HKEX.",
    "Options data covers US listings only, so 0700:HKEX has no current IV.",
    "Gloom serves options on US listings, BTC and ETH.",
    "OSA builds strategy payoffs on a listed underlying.",
    "Nearest listed alternative: GLD (SPDR Gold Shares).",
    "Currency funds with listed options: FXE, FXY.",
    "Listed crypto options cover BTC-USD and ETH-USD; bitcoin-linked US funds such as IBIT list their own.",
  ];
  for (const message of known) {
    const shown = optionsUiMessage(message, "zh-CN");
    expect(shown, message).not.toBe(message);
    expect(shown, message).toMatch(/\p{Script=Han}/u);
    expect(shown, message).not.toMatch(/^(?:options:|cds:)/);
  }
  expect(optionsUiMessage("Provider says: upstream timeout", "zh-CN")).toBe("Provider says: upstream timeout");

  expect(optionsUiMessage("No options available for BRK.B.", "zh-CN")).toBe("BRK.B 暂无可用期权。");
  // A longer note that opens with one of these sentences stays whole, rather than its rest standing in for the symbol.
  for (const note of [
    fxVolatilityNote("EURUSD=X")!,
    fxVolatilityNote("6E=F")!,
    fxVolatilityNote("EURCHF=X")!,
    optionsUnavailableDetails("GC=F", (symbol) => `gloom fn OMON ${symbol}`),
    "No options available for AAPL. The chain returns no contracts for BRK.B.",
    "Options are not available for SOL-USD. Options are not available for DOGE-USD.",
    "Options on spot FX pairs (EURUSD=X) are not served. Options on spot FX pairs (USDJPY=X) are not served.",
    "Options data covers US listings only, and 0700:HKEX is listed on HKEX. US listings have no venue.",
    "Nearest listed alternative: GLD (SPDR Gold Shares). Or SLV (iShares Silver Trust).",
    "Currency funds with listed options: FXE, FXY. Their quotes are thin, so read them with care.",
    "No paired two-sided quotes after cleaning: 74 zero bid or ask. The market is closed.",
  ]) expect(optionsUiMessage(note, "zh-CN")).toBe(note);
});

test("CDS signal summaries parse English evidence in every language and localize only zh-CN display", () => {
  const card = {
    id: "cds-card", symbol: "CCO", exchange: "NYSE", day: "2026-12-01", direction: "down", relation: "direct",
    line: "5Y CDS spread tightened 8.8bp in 4 weeks to 53bp from 61.8bp, the largest tightening in the 1.9 years on record. Shares were down 17% over 1 month to 07 Dec.",
    research: {
      family: "Credit", action: { plan: "free", kind: "cds", label: "Inspect 5Y CDS spread", params: { issuer: "CCO" } },
      evidence: [
        { label: "5Y CDS spread", value: "tightened 8.8bp in 4 weeks to 53bp from 61.8bp" },
        { label: "History", value: "the largest tightening in the 1.9 years on record" },
        { label: "Share price · 1 month to 2026-12-07", value: "down 17%" },
      ],
      source: "DTCC", observed: "2026-12-01",
    },
  } as never;
  const english = {
    topic: "5Y CDS spread · 4 weeks", figure: "−8.8bp",
    comparison: "to 53bp. Shares down 17% over 1 month to 07 Dec",
  };

  setLanguage("zh-CN");
  // Default summaries stay English for protocol and machine callers.
  expect(signalSummary(card)).toEqual(english);
  const summary = signalSummary(card, "zh-CN");
  expect(summary).toEqual({ topic: "5年期 CDS 利差 · 4周", figure: "−8.8bp", comparison: "降至 53bp，股价1个月内下跌 17%（截至 12月7日）" });
  const graphic = signalGraphic(card, summary, "zh-CN");
  expect(graphic).toMatchObject({
    kind: "bars", caption: "股价1个月内下跌 17%（截至 12月7日）",
    prior: { label: "前值", value: "61.8bp" }, latest: { label: "最新值", value: "53bp" },
  });
  expect(signalPreviewLine(card)).toContain("5年期 CDS 利差");
  expect(signalPreviewLine(card)).not.toMatch(/(?:signal:|Shares|largest)/);
  expect(signalText("Evidence", "zh-CN")).toBe("依据");
  expect(t("Evidence")).toBe("Evidence");

  setLanguage("en");
  expect(signalSummary(card, "en")).toEqual(english);
  expect(signalGraphic(card, signalSummary(card, "en"), "en")).toMatchObject({
    caption: "Shares down 17% over 1 month to 07 Dec",
    prior: { label: "Prior" }, latest: { label: "Latest" },
  });
  setLanguage("zh-TW");
  const traditional = signalSummary(card, "zh-TW");
  // An English sentence keeps its English date.
  expect(traditional).toEqual(english);
  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as const) {
    expect(signalText("Evidence", language)).toBe("Evidence");
    expect(signalText("Hide evidence", language)).toBe("Hide evidence");
  }
});

test("options templates, settings, series and contract fields preserve machine values", () => {
  setLanguage("zh-CN");
  const contract = optionContractFields(
    { effectiveTicker: "AAPL", parsedOption: { expTs: Date.UTC(2026, 11, 18) / 1000, strike: 300, side: "C" } } as never,
    { openInterest: 1_230_000, volume: 5_000_000, impliedVolatility: 0.25 } as never,
    "USD",
    Date.UTC(2026, 11, 1),
    "zh-CN",
  );
  expect(contract.map((field) => [field.label, field.value])).toEqual([
    ["标的", "AAPL"], ["类型", "认购"], ["行权价", "$300"], ["到期日", "2026-12-18"],
    ["未平仓量", "123万"], ["隐含波动率", "25.0%"], ["成交量", "500万"],
  ]);
  expect(contract.find((field) => field.label === "到期日")?.detail).toBe("17天");
  expect(optionContractFields(
    { effectiveTicker: "AAPL", parsedOption: { expTs: Date.UTC(2026, 11, 18) / 1000, strike: 300, side: "P" } } as never,
    null, "USD", Date.UTC(2026, 11, 1), "en",
  ).slice(0, 2).map((field) => [field.label, field.value])).toEqual([["Underlying", "AAPL"], ["Type", "Put"]]);

  const optionsPane = optionsModule.panes!.find((pane) => pane.id === "options")!;
  const optionsSettings = (typeof optionsPane.settings === "function"
    ? optionsPane.settings({ settings: {} } as never) : optionsPane.settings)!;
  // The definition stays English, which the command bar searches; the dialog translates it.
  const settingsText = [optionsSettings.title!, ...optionsSettings.fields.slice(0, 3).flatMap((field) => [field.label, field.description!])];
  expect(settingsText.filter((_, index) => index === 0 || index % 2 === 1)).toEqual(["Options Settings", "Strikes", "Columns", "Chain refresh"]);
  for (const text of settingsText) expect(t(text), text).toMatch(/\p{Script=Han}/u);
  const strikeField = optionsSettings.fields.find((field) => field.key === "strikes") as unknown as {
    options?: Array<{ value: string; label: string }>;
  };
  const columnField = optionsSettings.fields.find((field) => field.key === "optionColumnIds") as unknown as {
    options?: Array<{ value: string; label: string }>;
  };
  const refreshField = optionsSettings.fields.find((field) => field.key === "chainRefreshMinutes") as unknown as {
    options?: Array<{ value: string; label: string }>;
  };
  expect(strikeField.options?.find((option) => option.value === "all")?.label).toBe("全部行权价");
  expect(columnField.options?.find((option) => option.value === "last")?.label).toBe("最新价");
  expect(refreshField.options?.map((option) => t(option.label))).toEqual(["每分钟", "每 5 分钟", "每 10 分钟", "每 30 分钟"]);

  const optionTemplate = optionsModule.paneTemplates?.find((template) => template.id === "options-pane");
  const cdsTemplate = cdsModule.paneTemplates?.find((template) => template.id === "cds-pane");
  expect(optionTemplate?.description).toContain("Options chain for the selected ticker.");
  expect(t(optionTemplate!.description!)).toBe("所选股票的期权链。调整合约请运行 gloom options TICKER --adjusted。");
  expect(cdsTemplate?.description).toContain("Single-name corporate CDS from DTCC");
  expect(t(cdsTemplate!.description!)).toContain("来自 DTCC 公开披露的单一实体企业信用违约互换");
  expect(t("Ticker Research Settings")).toBe("股票研究设置");
  expect(t("Options chain refresh")).toBe("期权链刷新");
  expect([t("Every minute"), t("Every 5 minutes"), t("Every 10 minutes"), t("Every 30 minutes")])
    .toEqual(["每分钟", "每 5 分钟", "每 10 分钟", "每 30 分钟"]);
  expect(FIXED_INCOME_SECTIONS.map((section) => tc("fixed-income:", section.label))).toEqual(["信用", "发行人债务", "债券", "美国国债"]);
  expect(t("Single-name CDS")).toBe("单一实体 CDS");
  expect(seriesDisplayName("5Y CDS spread", "zh-CN")).toBe("5年期 CDS 利差");
  expect(seriesDisplayName("AAPL · 5Y CDS spread", "zh-CN")).toBe("AAPL · 5年期 CDS 利差");
  expect(seriesDisplayName("AAPL 5Y CDS spread", "zh-CN")).toBe("AAPL 5年期 CDS 利差");
  // Only a series the dictionary names: no other word of a chart's label is touched.
  expect(seriesDisplayName("AAPL Turnover days", "zh-CN")).toBe("AAPL Turnover days");
  expect(seriesDisplayName("AAPL · 5Y CDS spread", "zh-TW")).toBe("AAPL · 5Y CDS spread");
  expect(SINGLE_NAME_CDS_SERIES[0]!).toMatchObject({ id: "cds:single-name-5y", name: "5Y CDS spread", unit: "bp", frequency: "daily", group: "Credit" });

  // A language switch does not freeze the domain display helpers: they read the live language.
  setLanguage("en");
  expect(localizeOptionColumns(createOptionColumns(["bid"]))[0]?.displayLabel).toBeUndefined();
  setLanguage("zh-CN");
  expect(localizeOptionColumns(createOptionColumns(["bid"]))[0]?.displayLabel).toBe("C买价");
  setLanguage("en");
  expect(localizeOptionColumns(createOptionColumns(["bid"]))[0]?.displayLabel).toBeUndefined();
});

test("chart and history errors retain the requested exchange, retry delay and provider wording", () => {
  const previous = getLanguage();
  const message = "Gloom's data service did not answer for 600519:SSE. Try again in a moment.";
  const chart = "600519:SSE: " + message;
  try {
    setLanguage("zh-CN");
    expect(chartMessage(chart)).toBe("600519:SSE 行情服务未响应，请稍后重试。");
    expect(localizedHistoryFailure(message)).toBe(chartMessage(chart));
    expect(chartMessage("Gloom's data service is at its request limit for 0700:HKEX. Try again in 37 s."))
      .toBe("0700:HKEX 行情请求过于频繁，请在 37 秒后重试。");
    expect(chartMessage("Gloom's data service did not answer for 80700:HKEX. Its source timed out; try again in a moment."))
      .toBe("80700:HKEX 行情数据源响应超时，请稍后重试。");
    expect(localizedHistoryFailure(message + " Source note")).toBeUndefined();
    expect(chartMessage("600519:SSE: vendor report")).toBe("600519:SSE: vendor report");
    for (const lang of ["zh-TW", "en", "es", "ko", "ja"] as const) {
      setLanguage(lang);
      expect(chartMessage(chart)).toBe(chart);
      expect(localizedHistoryFailure(message)).toBeUndefined();
    }
  } finally {
    setLanguage(previous);
  }
});

test("Fixed Income and chart text is drawn from the English it was written in, and only in Simplified Chinese", async () => {
  const header = [{ id: "outstanding", label: "Outstanding USD", width: 18, align: "right" as const }];
  const window = { start: "2026-09-17T13:30:00Z", end: "2026-09-24T00:30:00Z" };
  const read = () => [
    fixedIncomeSentence("2Y unavailable: feed said {x}"),
    fixedIncomeSentence("A sentence the dictionary does not have."),
    localizeFixedIncomeColumns(header)[0]!.displayLabel,
    chartMessage("AAPL Volume: Volume unit unknown: AAPL Volume."),
    chartMessage("AAPL Volume: the source's own words."),
    chartMessage(dateOptionError("1/11/2026", "", { subject: "a date" })),
    chartLabel("Bollinger Bands (20)"),
    // The window's days are the exchange's, not the reader's or UTC's.
    formatChartDateWindow(window, "America/New_York", new Date("2026-12-26T00:00:00Z")),
    describeChartResolution("4h"),
    describeChartResolution("3mo"),
  ];
  const english = read();
  expect(english).toEqual([
    "2Y unavailable: feed said {x}",
    "A sentence the dictionary does not have.",
    undefined,
    "AAPL Volume: Volume unit unknown: AAPL Volume.",
    "AAPL Volume: the source's own words.",
    "Use a date as YYYY-MM-DD, DD.MM.YYYY, Oct 14 2026 or 14 October 2026: 1/11/2026 is 1 Nov or 11 Jan; type 2026-11-01 for 1 Nov or 2026-01-11 for 11 Jan.",
    "Bollinger Bands (20)",
    "Sep 17 to Sep 23",
    "Use 4-hour observations.",
    "Use 3-month observations.",
  ]);
  setLanguage("zh-TW");
  expect(read()).toEqual(english);
  setLanguage("zh-CN");
  expect(read()).toEqual([
    "2Y不可用：feed said {x}",
    "A sentence the dictionary does not have.",
    "未偿金额 USD",
    "AAPL 成交量：成交量单位未知：AAPL 成交量。",
    "AAPL Volume: the source's own words.",
    "请按 YYYY-MM-DD 格式输入日期：“1/11/2026”可能是 2026-11-01 或 2026-01-11，请输入其中一个。",
    "布林带（20）",
    "9月17日 至 9月23日",
    "使用 4 小时数据。",
    "使用 3 个月数据。",
  ]);
  expect(localizeFixedIncomeColumns(header)[0]!.label).toBe("Outstanding USD");

  // The settings row accepts the window as the Chinese header writes it.
  const settings = buildChartComposerPaneSettingsDef({}, "AAPL");
  const row = settings.fields.find((field) => field.label === "Date Window")!;
  const dates = async (value: string) => {
    const saved = await settings.applyValue!({}, row, value, { activeTicker: "AAPL" } as never);
    return (saved[CHART_SPEC_SETTING_KEY] as ChartSpec).viewport.dateWindow;
  };
  for (const typed of ["2026-09-17 to 2026-09-23", "2026-09-17 至 2026-09-23", "2026年9月17日至2026年9月23日"]) {
    expect(await dates(typed)).toEqual({ start: "2026-09-17", end: "2026-09-23" });
  }
});

test("bond and chart meanings stay out of the other panes in Simplified Chinese", () => {
  setLanguage("zh-CN");
  // The kit looks a label up without a scope: money markets says how often a rate is published, index members when a change takes effect.
  const bond = { Frequency: "付息频率", Effective: "生效日", Modified: "修正久期", Confidence: "置信度", Valuation: "估值" };
  const chart = { Series: "序列", Resolution: "周期", Roll: "展期", POINTS: "散点" };
  for (const [word, meaning] of Object.entries(bond)) expect([t(word), fixedIncomeText(word)]).toEqual([word, meaning]);
  for (const [word, meaning] of Object.entries(chart)) expect([t(word), chartText(word)]).toEqual([word, meaning]);
});

test("CRD names each spread by series id without changing the rating or regional membership", () => {
  const template = creditConditionsModule.paneTemplates![0]!;
  expect(template.shortcut?.prefix).toBe("CRD");
  expect(template.createInstance!({ layout: { instances: [] } } as never)).toMatchObject({
    instanceId: "fixed-income", params: { tab: "credit", view: "spreads" },
  });
  const original = JSON.stringify(CREDIT_SERIES);
  for (const [region, count] of Object.entries({ all: 16, us: 9, euro: 1, em: 6, asia: 1, "em,asia": 6, "asia,us": 10 })) {
    const rows = creditSeriesIn(creditRegion(region));
    expect(rows).toHaveLength(count);
    expect(new Set(rows.map((row) => row.seriesId)).size).toBe(count);
  }
  for (const language of ["zh-CN", "en", "es", "ja", "ko", "zh-TW", "zh-CN"] as const) {
    setLanguage(language);
    const labels = CREDIT_SERIES.map((row) => creditIndexName(row.seriesId, language));
    if (language === "zh-CN") {
      expect(new Set(labels).size).toBe(16);
      expect(labels.every((name) => name && displayWidth(name) <= 32)).toBe(true);
      expect(creditIndexName("BAMLH0A3HYC", language)).toContain("CCC 及以下");
      expect(creditIndexName("BAMLHE00EHYIOAS", language)).toBe("欧元高收益债");
      expect(creditIndexName("Settings", language)).toBeUndefined();
    } else {
      expect(labels.every((name) => name === undefined)).toBe(true);
    }
    expect(JSON.stringify(CREDIT_SERIES)).toBe(original);
  }
});

test("only the credit loader's own outage summary is translated", () => {
  const message = "Gloom couldn't reach its data service";
  const summary = `${message} (16 series)`;
  expect(creditLoadError(summary, 16, "zh-CN")).toBe("Gloom 无法连接数据服务（16 个序列）");
  expect(creditLoadError(message, 1, "zh-CN")).toBe("Gloom 无法连接数据服务");
  expect(creditLoadError(summary, 16, "en")).toBe(summary);
  expect(creditLoadError(summary, 6, "zh-CN")).toBe(summary);
  expect(creditLoadError("Provider: Settings (16 series)", 16, "zh-CN")).toBe("Provider: Settings (16 series)");
});

test("an isolated spread observation has no daily change or rank and retains the publisher limit", () => {
  const definition = CREDIT_SERIES[0]!;
  const payload = {
    info: { id: definition.seriesId, title: "Option-Adjusted Spread", units: "Percent", frequency: "Daily",
      notes: "Starting in April 2026, this series will only include 3 years of observations." },
    observations: [{ date: "2026-12-24", value: 1.399 }],
  };
  const row = normalizeCreditSeries(definition, payload as Parameters<typeof normalizeCreditSeries>[1], true);
  expect(row).toMatchObject({ oasBp: 139.9, dailyChangeBp: null, percentile1Y: null, stale: true, date: "2026-12-24" });
  expect(row.historyLimit).toBe("History limited to 3 years by the publisher.");
  expect(row.history).toHaveLength(1);
});

test("a word one part of the app needs stays out of the other panes in Simplified Chinese", () => {
  const fieldText = (text: string) => tc("form:", text);
  const scoped: ReadonlyArray<[read: (text: string) => string, meanings: Record<string, string>]> = [
    [fieldText, {
      Kind: "类型", Event: "事件", Direction: "方向", Up: "上涨", Down: "下跌", Enters: "进入", Release: "数据发布", Measure: "指标", Agency: "机构",
      above: "高于", below: "低于", high: "创新高", low: "创新低", any: "不限", either: "不限", buy: "买入", sell: "卖出", calls: "认购期权", puts: "认沽期权",
      "52-week range": "52 周新高或新低", Crossing: "穿越方向", "RSI level": "RSI 阈值", "Days before": "提前天数", "any print": "不限",
      increase: "增加", decrease: "减少", started: "开始回购", stopped: "停止回购", Owner: "归属", Me: "我", "Short interest": "空头持仓",
    }],
    [alertsText, { Up: "上涨", Down: "下跌", Neutral: "中性", Catalyst: "催化事件", Measure: "指标", From: "比较基准", Alerted: "提醒时间", Checked: "上次检查", "52-week range": "52 周新高或新低" }],
    [(text) => scopedText("notifications:", text), { Blocked: "已阻止", From: "来自", Catalyst: "催化事件" }],
    [(text) => scopedText("window mode:", text), { left: "左侧", right: "右侧", above: "上方", below: "下方" }],
    // An insider's 10b5-1 plan is a 计划, never a subscription.
    [accountText, { Plan: "方案", Billing: "计费周期" }],
  ];
  setLanguage("zh-CN");
  for (const [read, meanings] of scoped) {
    for (const [word, meaning] of Object.entries(meanings)) expect([word, t(word), read(word)]).toEqual([word, word, meaning]);
  }
  // Read by any label, and left out: these say something else in the panes that have them.
  for (const word of ["Security", "Focus", "Data", "Command", "Pane"]) expect(t(word)).toBe(word);
  // A move of a price, not moving a window; a column of senders, not a button.
  expect([t("Move"), alertsText("Move"), t("Message"), scopedText("notifications:", "Message")]).toEqual(["移动", "涨跌幅", "发私信", "消息"]);

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    for (const [read, meanings] of scoped.slice(1)) {
      for (const word of Object.keys(meanings)) expect(read(word)).toBe(word);
    }
  }
});

test("a long choice list is searched by the Chinese it draws beside its English, never by a user's own names", () => {
  const all = { id: "all", label: "All" };
  const own = { id: "own", label: "All", translate: false };
  expect(["全部", "all"].map((needle) => choiceMatches(all, needle, "zh-CN"))).toEqual([true, true]);
  expect(["全部", "all"].map((needle) => choiceMatches(own, needle, "zh-CN"))).toEqual([false, true]);
  expect(["全部", "all"].map((needle) => choiceMatches(all, needle, "ja"))).toEqual([false, true]);
});

test("a filtered choice follows its id when translated matches change above two identical labels", () => {
  const choices = [
    { id: "extra", label: "All" },
    { id: "first", label: "全部", translate: false },
    { id: "second", label: "全部", translate: false },
  ];
  for (const language of ["en", "zh-CN", "en"] as const) {
    const matches = choices.filter((choice) => choiceMatches(choice, "全部", language));
    expect(matches.map((item) => item.id)).toEqual(language === "en" ? ["first", "second"] : ["extra", "first", "second"]);
    expect(matches[choiceIndex(matches, "second")]?.id).toBe("second");
  }
  expect(choiceIndex([], "second")).toBe(-1);
  expect(choiceIndex([{ id: "heading", label: "", disabled: true }, choices[1]!], "second")).toBe(1);
});

test("an open sort filter still blocks Enter when the automatic name column disappears", () => {
  const columns = Array.from({ length: 12 }, (_, i) => ({ id: String(i), label: `Column ${i}` }));
  const withName = [{ id: "name", label: "名称" }, ...columns];
  expect(choiceList(columns, null, "en").searchable).toBe(false);
  expect(choiceList(withName, null, "zh-CN").searchable).toBe(true);
  const filtered = choiceList(withName, "zzz", "zh-CN");
  const switched = choiceList(columns, "zzz", "en");
  for (const list of [filtered, switched]) {
    expect(list.searchable).toBe(true);
    expect(list.items[choiceIndex(list.items, "0")]).toBeUndefined();
  }
  expect(choiceList(columns, "", "en").searchable).toBe(true);
  const edited = choiceList(columns, "column 7", "en");
  expect(edited.items[edited.firstIndex]?.id).toBe("7");
});

test("clearing a filter and immediately pressing Enter skips group headings and disabled choices", () => {
  const choices = Array.from({ length: 13 }, (_, i) => ({
    id: String(i), label: `Item ${i}`, group: "Group", disabled: i === 0,
  }));
  const empty = choiceList(choices, "zzz", "en");
  expect(empty.firstIndex).toBe(-1);
  const cleared = choiceList(choices, "", "en");
  expect(cleared.items[0]?.kind).toBe("heading");
  expect(cleared.items[cleared.firstIndex]?.id).toBe("1");
  expect(cleared.firstIndex).toBe(choiceIndex(cleared.items, undefined));
});

test("a filter's option is looked up in every language, unless it is marked as someone's own name", () => {
  const summary = (translate?: boolean) => queryBarFilterSummary({
    id: "view", label: "View", value: "settings", options: [{ value: "settings", label: "Settings", translate }], onChange() {},
  });
  for (const language of ["zh-CN", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    expect(t("Settings")).not.toBe("Settings");
    expect([summary(), summary(false)]).toEqual([`${t("View")}: ${t("Settings")}`, `${t("View")}: Settings`]);
  }
});

test("Macro keeps its translated name before and after credit spreads moved into Fixed Income", () => {
  const macro = createDefaultConfig("").layouts.find(tab => tab.name === "Macro")!;
  const legacy = { ...macro, nameIsDefault: undefined, layout: { ...macro.layout, instances: macro.layout.instances.map(pane =>
    pane.instanceId === "credit-conditions:macro" ? { ...pane, paneId: "credit-conditions", params: undefined } : pane) } };
  setLanguage("zh-CN");
  expect(layoutDisplayName(legacy, [legacy])).toBe("宏观");
  for (const configVersion of [26, 28]) {
    const { config } = normalizeLoadedConfig({ configVersion, layouts: [legacy] }, "test");
    expect(layoutDisplayName(config.layouts[0]!, config.layouts)).toBe("宏观");
  }
  expect(layoutDisplayName(macro, [macro])).toBe("宏观");
});

test("the first run's Starters list is named in Chinese, and one the user called Starters is not", () => {
  const base = createDefaultConfig("/tmp/gloomberb-starters");
  const own = { ...base, watchlists: [{ id: "watchlist", name: "Watchlist", nameIsDefault: false }] };
  const { config, watchlistId } = firstRunWatchlist(own, new Map());
  const setup = applyFirstRunLayout(config, buildFirstRunLayout({ symbol: "AAPL", portfolioId: "main", watchlistId, hasPane: () => true }));
  const starters = setup.watchlists.find((list) => list.id === watchlistId)!;
  const typed = createManualWatchlist("Starters");
  // Neither says which it is where it is saved: the name alone, as every other language reads it.
  expect([starters, typed]).toEqual([{ id: watchlistId, name: "Starters" }, { id: "starters", name: "Starters" }]);
  const names = () => [collectionDisplayName(starters, setup), collectionDisplayName(typed, { ...base, watchlists: [...base.watchlists, typed] })];
  expect(names()).toEqual(["Starters", "Starters"]);
  setLanguage("zh-CN");
  expect(names()).toEqual(["初始列表", "Starters"]);
  setLanguage("ja");
  expect(names()).toEqual(["Starters", "Starters"]);
});

test("form and price errors keep their figures in Chinese and their English elsewhere", () => {
  const read = parseTypedNumber("1,234");
  const typedOneWay = read.kind === "ambiguous" ? `Average cost ${ambiguousNumberMessage("1,234", read)}.` : "";
  const lots = "Shares 1.250 could be 1250 (thousands) or 1.25 (decimal point), and NVDA:NASDAQ trades in whole shares; type 1250 or 1.2500.";
  const errors: ReadonlyArray<[english: string, chinese: string]> = [
    ['The quote for "AAPL" is stale.', "AAPL 的行情已过期。"],
    ["Waiting for the 2026-11-20 daily close of SPY.", "正在等待 SPY 在 2026-11-20 的日收盘。"],
    [lots, "股数 1.250 既可读作 1250（千分位），也可读作 1.25（小数点），且 NVDA:NASDAQ 只能按整股交易；请输入 1250 或 1.2500。"],
    ['Unknown broker "IBKR".', "未知券商“IBKR”。"],
    ['Watchlist "Tech" already exists.', "自选列表“Tech”已存在。"],
    ["provider said: rate limited", "provider said: rate limited"],
  ];
  setLanguage("zh-CN");
  expect(localizedUiError(typedOneWay)).toMatch(/^平均成本 1,234 既可读作 1234（千分位），也可读作 1\.234（小数逗号）/);
  for (const [english, chinese] of errors) expect(localizedUiError(english)).toBe(chinese);
  for (const language of ["en", "zh-TW", "es", "ko"] as const) {
    setLanguage(language);
    for (const [english] of errors.slice(0, 3)) expect(localizedUiError(english)).toBe(english);
  }
});

test("an app error is thrown in English and drawn in Chinese, a plugin's or server's own words as they came", async () => {
  const thrown = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("Nothing was thrown.");
  };
  const notices: string[] = [];
  const notify = (notice: { body?: string }) => { notices.push(notice.body ?? ""); };
  const spies = [spyOn(apiClient, "isSignedIn").mockReturnValue(true), spyOn(apiClient, "isVerified").mockReturnValue(true),
    spyOn(apiClient, "sendVerification").mockRejectedValue(new Error(""))];
  const leaveChat = registerPaneChatSharing({ prepare: async () => {}, post: async () => ({ messageId: "" }), openMessage: () => {} });

  const gone = () => paneToCapture(new Map(), "gone");
  const hidden = () => capturePaneCells({ requestRender: () => {} }, undefined, 1);
  const share = () => sharePaneLink({ notify, promptDialog: async () => undefined, copyText: async () => {}, readShareView: async () => gone() as never }, "gone");
  const report = () => reportPaneBug({ notify, capturePaneImage: hidden } as unknown as PluginRegistry, "gone");

  // The install row's confirm, on a manager that fails the way `outcome` says.
  const install = (outcome: { failed: string } | { broken: string }) => {
    let confirm: Pick<ConfirmModalOptions, "onConfirm"> | undefined;
    const plugin = { id: "tool", name: "Example Tool", repo: "example/tool", tier: "official", targets: ["tui"], hosts: [], shortcuts: [] };
    const shortcut = { code: "TOOL", name: "Tool", description: "" };
    buildPluginInstallItem({ plugin, shortcut, argText: "" } as never, "TOOL", {
      target: "tui",
      manager: {
        install: async () => ("failed" in outcome ? { ok: false, error: outcome.failed } : { ok: true, directory: "tool" }),
        load: async () => ({ plugin: { id: "tool", name: "Example Tool" }, error: "broken" in outcome ? outcome.broken : undefined }),
      } as never,
      host: { activate: async () => {} } as never,
      openInlineConfirm: (options) => { confirm = options; },
      runQuery: () => {}, notify: () => {}, openUrl: () => {}, language: getLanguage(),
    }).action?.();
    return confirm!.onConfirm();
  };

  const commands = new Map<string, CommandDef>();
  registerCloudAuthCommands({ registerCommand: (command: CommandDef) => { commands.set(command.id, command); } } as unknown as GloomPluginContext);
  const resend = commands.get("auth-resend-verification")!;
  const runResend = () => runPluginCommandDirect({ command: resend, pluginRegistry: {} as PluginRegistry, closeAll: () => {}, notify: (body) => notify({ body }) });

  const cases: ReadonlyArray<[run: () => unknown, english: string, chinese: string, show?: () => Promise<void>]> = [
    [gone, "Focus a pane to share it.", "请先聚焦要分享的面板。", share],
    [hidden, "Show the pane on screen to share it.", "请先将面板显示在屏幕上，再分享。", report],
    [() => copyPanePicture({}, "gone"), "Image clipboard is unavailable.", "无法将图片复制到剪贴板。"],
    [() => resend.execute(), "Couldn't send the email. Try again.", "邮件发送失败，请重试。", runResend],
    [() => install({ failed: "fatal: could not read from remote" }), "Could not install Example Tool: fatal: could not read from remote",
      "无法安装 Example Tool：fatal: could not read from remote"],
    [() => install({ failed: CLOUD_OFF_MESSAGE }), `Could not install Example Tool: ${CLOUD_OFF_MESSAGE}`, "无法安装 Example Tool：Gloom Cloud 已关闭。请在插件中启用后重新加载。"],
    [() => install({ broken: "Unexpected token\n  at index.ts:3" }), "Example Tool installed but did not load: Unexpected token\n  at index.ts:3",
      "Example Tool 已安装，但未能加载：Unexpected token\n  at index.ts:3"],
  ];
  try {
    for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko"] as const) {
      setLanguage(language);
      for (const [run, english, chinese, show] of cases) {
        expect(await thrown(run)).toBe(english);
        const drawn = language === "zh-CN" ? chinese : english;
        expect(localizedUiError(english)).toBe(drawn);
        if (!show) continue;
        notices.length = 0;
        await show();
        expect(notices).toEqual([drawn]);
      }
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    leaveChat();
  }
});

test("a button passes its own label in Simplified Chinese alone, so the kit translates it in the other languages", () => {
  const label = (language: "en" | "zh-CN" | "ja") => ownLabel("Add alert", alertsText("Add alert", language));
  expect([label("zh-CN"), label("en"), label("ja")]).toEqual(["添加提醒", undefined, undefined]);
});

test("the Fear & Greed dial reads in Simplified Chinese alone, and its report keeps the source's words", () => {
  const updatedAt = new Date("2026-03-06T12:00:00Z");
  const report = () => JSON.stringify(fearGreedReport({
    data: {
      overall: { score: 100, rating: "extreme greed", updatedAt, previousClose: 55, previousWeek: 41, previousMonth: null, previousYear: 78, history: [] },
      indicators: [{
        definition: { id: "volatility", title: "Market Volatility", subtitle: "", primaryKey: "market_volatility_vix", primaryLabel: "VIX", secondaryLabel: "50-day moving average", valueFormat: "number" },
        score: 24.6, rating: "extreme fear", updatedAt, points: [], secondaryPoints: [], latestValue: 17, latestSecondaryValue: 18,
      }],
    },
    fetchedAt: updatedAt.getTime(), stale: false,
  }));
  const dial = () => fearGreedGaugeSegments(colors).map(({ label, shortLabel }) => [label, shortLabel ?? label].map(sentimentText));
  const [english, words] = [report(), dial()];
  for (const language of ["zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    expect(report()).toBe(english);
    expect(dial()).toEqual(language === "zh-CN"
      ? [["极度恐惧", "恐惧"], ["恐惧", "恐惧"], ["中性", "中性"], ["贪婪", "贪婪"], ["极度贪婪", "贪婪"]]
      : words);
    expect(formatUpdatedAt(updatedAt)).toMatch(language === "zh-CN" ? /^更新时间：.*3月6日 \d\d:\d\d / : /^Last updated 6 Mar at \d\d:\d\d /);
  }
});

test("series searches match the Chinese names beside the English ones, in Simplified Chinese only", () => {
  const entries = [
    { id: "field:valuation.trailingPE", pluginId: "charts", name: "Trailing P/E", group: "Valuation", unit: "x", frequency: "daily" as const, expression: "{ticker}:valuation.trailingPE", input: "ticker" as const },
    { ...SINGLE_NAME_CDS_SERIES[0]!, pluginId: "cds", expression: "CAP:cds:5y~{ticker}" },
  ];
  const catalog = (query: string) => filterCatalogRows(catalogRowsFromEntries(entries), "all", query).map((row) => row.label);
  const added = (query: string) => buildSeriesCatalogSuggestions(query, { symbol: "AAPL" }, [], 8, entries).map((row) => row.label);
  const english = () => [catalog("trailing p/e"), catalog("credit"), added("trailing p/e"), added("MSFT gross margin"), added("cds spread")];
  const found = english();
  expect(found).toEqual([["Trailing P/E"], ["5Y CDS spread"], ["AAPL · Trailing P/E"], ["MSFT · Gross Margin"], ["AAPL · 5Y CDS spread"]]);
  const unread = added("市盈率");
  expect([catalog("市盈率"), unread[0]]).toEqual([[], "AAPL · Price (OHLCV)"]);

  setLanguage("ja");
  expect([english(), catalog("市盈率"), added("市盈率"), added("股价")]).toEqual([found, [], unread, unread]);

  setLanguage("zh-CN");
  expect(english()).toEqual(found);
  expect([catalog("市盈率"), catalog("信用")]).toEqual([["Trailing P/E"], ["5Y CDS spread"]]);
  // A whole name finds its metric, a part of one every metric that has it, and either takes a ticker beside it.
  expect([added("滚动市盈率"), added("MSFT 毛利率"), added("利差")]).toEqual([["AAPL · Trailing P/E"], ["MSFT · Gross Margin"], ["AAPL · 5Y CDS spread"]]);
  // The everyday word for a field finds it, not only the ratios that have the word in their name.
  expect(["股价", "MSFT 营收", "MSFT 营业收入", "MSFT 销售额", "总资产", "总债务"].map((query) => added(query)[0])).toEqual([
    "AAPL · Price (OHLCV)", "MSFT · Revenue", "MSFT · Revenue", "MSFT · Revenue", "AAPL · Total Assets", "AAPL · Total Debt",
  ]);
  expect(added("MSFT 市盈率")).toEqual(["MSFT · Forward P/E", "MSFT · Realized NTM P/E", "MSFT · Trailing P/E"]);
});

test("the full browser storage notice is translated in every language", async () => {
  const notice = "Browser storage is full. Changes made here are lost when this tab closes or reloads, unless they sync to your account.";
  // The English sentence is the lookup key: rewording it at the call would silently fall back to English.
  expect(await Bun.file(new URL("../sync/react.ts", import.meta.url)).text()).toContain(`t("${notice}")`);
  for (const language of ["es", "ja", "ko", "zh-CN", "zh-TW"] as const) {
    setLanguage(language);
    expect(t(notice)).not.toBe(notice);
  }
});

test("the Plus offer is translated in every language and its features keep to one line each", () => {
  const title = planPitch("plus");
  const quotes = planFeatureRows("plus")[0]!.value;
  for (const language of ["es", "ja", "ko", "zh-CN", "zh-TW"] as const) {
    setLanguage(language);
    expect(planPitch("plus")).not.toBe(title);
    expect(planFeatureRows("plus")[0]!.value).not.toBe(quotes);
  }
  // One value past 48 cells wraps every feature of both plans. Spanish and Japanese already wrap.
  for (const language of ["en", "ko", "zh-CN", "zh-TW"] as const) {
    setLanguage(language);
    for (const { value } of [...planFeatureRows("plus"), ...planFeatureRows("pro")]) {
      expect(`${value}: ${displayWidth(value) <= 48}`).toBe(`${value}: true`);
    }
  }
});

test("the book uses its own clock and closed-market deviation, while monitor settings keep period ids", () => {
  const quote = createTestQuote({ price: 100, bid: 95, ask: 101, bidAskTime: undefined, marketState: "CLOSED", dataSource: "live" });
  const fields = buildQuoteMonitorSettingsDef({}).fields;
  for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    const zh = language === "zh-CN";
    expect(displayQuoteBookTime(quote)).toBe(zh ? "时间未知 · 最后报价 · 实时" : "not dated · last quote · real-time");
    expect(displayQuoteBookTime({ ...quote, bid: 94 })).toContain(zh ? "偏离最新成交价" : "off-market");
    expect(displayBookCell("◷AH not dated", language)).toBe(zh ? "◷盘后 时间未知" : "◷AH not dated");
    const [columns] = shownPaneSettings("portfolio-list", [{
      type: "ordered-multi-select", key: "columnIds", label: "Columns",
      options: [{ value: "book_time", label: "BOOK UTC" }, { value: "spread_pct", label: "SPR%" }],
    }]);
    if (columns?.type !== "ordered-multi-select") throw new Error("Missing column options");
    expect(columns.options.map(option => option.label)).toEqual(zh ? ["盘口时间", "价差%"] : ["BOOK UTC", "SPR%"]);
    const period = shownPaneSettings("quote-monitor", fields).find(field => field.key === "chartPeriod");
    if (period?.type !== "select") throw new Error("Missing chart period");
    expect(period.options.map(option => option.value)).toEqual(["1D", "1W", "1M", "1Y"]);
    expect(period.options[2]?.label).toBe(zh ? "1个月" : "1M");
  }
});

test("ticket quote warnings combine only host messages, preserving broker text and order", () => {
  const delayed = "The broker quote is delayed.";
  const stale = "The broker quote is stale. Prices may have changed.";
  const combined = "Delayed, stale broker quote. Execution prices may differ.";
  for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    const zh = language === "zh-CN";
    expect(["Bid", "Mid", "Ask", "Last"].map(word => ticketText(word))).toEqual(
      zh ? ["买价", "中间价", "卖价", "最新价"] : ["Bid", "Mid", "Ask", "Last"]);
    expect(["Age unknown", "45s old", "12m old", "10h 0m old"].map(age => ticketAge(age))).toEqual(
      zh ? ["时间未知", "45秒前", "12分钟前", "10小时0分钟前"] : ["Age unknown", "45s old", "12m old", "10h 0m old"]);
    const ownStale = zh ? "券商报价已过期，价格可能已变。" : stale;
    const ownDelayed = zh ? "券商报价有延迟。" : delayed;
    const ownCombined = zh ? "券商报价延迟且已过期，成交价可能不同。" : combined;
    expect(ticketWarnings([delayed, stale])).toEqual([ownCombined]);
    expect(ticketWarnings(["Settings", delayed, stale], { warnings: ["Settings"] })).toEqual(["Settings", ownCombined]);
    // A broker's own delayed or stale line is never rewritten, whichever field it came in and whatever the ticket adds.
    expect(ticketWarnings([delayed, stale], { warnings: [delayed, stale] })).toEqual([delayed, stale]);
    expect(ticketWarnings([delayed, stale], { warnings: [delayed] })).toEqual([delayed, ownStale]);
    expect(ticketWarnings([stale, delayed], { warningText: stale })).toEqual([stale, ownDelayed]);
    expect(ticketWarnings([combined, delayed, stale], { warnings: [combined] })).toEqual([combined]);
    expect(ticketWarnings(["This order exceeds 25% of the account's buying power."])).toEqual([
      zh ? "此订单超过账户购买力的 25%。" : "This order exceeds 25% of the account's buying power."]);
  }
});

test("economic statistics keep regional measures distinct across language changes", () => {
  const boards = countryOptions.flatMap(({ value }) => countryStats(value));
  const labels = new Map(boards.map((stat) => [stat.seriesId, statName(stat, "name", "zh-CN")]));
  expect(boards.length).toBe(72);
  const references = new Map(boards.map((stat) => [stat.seriesId, stat.reference?.label]));
  for (const [code, label] of [
    ["NFCI", "长期平均水平"], ["STLFSI4", "长期平均水平"], ["T10Y2Y", "倒挂分界"],
    ["DFII10", "零值"], ["BOPGSTB", "收支平衡"],
  ] as const) {
    const reference = references.get(code)!;
    expect(statText(reference, "zh-CN")).toBe(label);
    expect(statText(reference, "en")).toBe(reference);
    expect(label).not.toBe(statText("mean", "zh-CN"));
  }
  expect(labels.get("GDPC1")).toBe("实际GDP季环比折年率");
  expect(labels.get("macro:cn-gdp-qoq")).toBe("实际GDP季环比");
  expect(labels.get("macro:cn-unemployment")).toBe("城镇调查失业率");
  expect(labels.get("macro:hk-cpi-yoy")).toBe("综合CPI同比");
  expect(labels.get("macro:hk-policy-rate")).toBe("基本利率");
  expect(labels.get("macro:cn-lpr")).toContain("LPR");
  for (const stat of boards) {
    expect(displayWidth(statName(stat, "short", "zh-CN"))).toBeLessThanOrEqual(14);
    expect(statName(stat, "name", "zh-CN")).not.toBe(stat.label);
    for (const language of ["en", "zh-TW", "ja", "ko", "es"] as const) {
      expect(statName(stat, "short", language)).toBe(stat.shortLabel);
    }
  }
});
