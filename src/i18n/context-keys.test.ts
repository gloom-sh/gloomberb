import { afterEach, expect, test } from "bun:test";
import { CLOUD_OFF_MESSAGE } from "../api-client/cloud-switch";
import { translatedFieldOptionLabel } from "../components/command-bar/workflow/fields";
import { loadingErrorFooterInfo } from "../components/data-table/table-pane";
import { buildPaneStatusInfo, STALE_SEGMENT, staleFooterSegment } from "../components/layout/pane/status-footer";
import { pinnedMomentFooterSegment } from "../components/use-pinned-moment";
import { earningsText } from "../plugins/builtin/equities/earnings/display";
import { earningsBoardHeadless, earningsCalendarHeadless } from "../plugins/builtin/equities/earnings/headless";
import { displayPeriodText, periodText } from "../plugins/builtin/equities/earnings/history-model";
import { renderHistoryCell } from "../plugins/builtin/equities/earnings/history-table";
import { earningsModule } from "../plugins/builtin/equities/earnings";
import { localizedListAlertRefusal } from "../plugins/builtin/equities/earnings/list-alerts";
import { scopedSymbolsFromSettings } from "../plugins/builtin/equities/earnings/model";
import {
  BREAKING_MUTED_SECTOR_OPTIONS,
  breakingMutedSectorOptions,
  breakingScopeOptions,
} from "../plugins/builtin/markets/news/wire/breaking/filters";
import { formatNewsCategory, formatNewsCategoryForColumn } from "../plugins/builtin/markets/news/wire/categories";
import {
  LETTERS_UNAVAILABLE_ERROR,
  LETTERS_UNREADABLE_ERROR,
  letterColumns,
  letterDateBasisLabel,
  letterKindLabel,
  letterKindOptions,
  lettersErrorText,
  lettersText,
} from "../plugins/builtin/markets/news/wire/letters/model";
import { newsWireModule } from "../plugins/builtin/markets/news/wire";
import { newsCategories, newsLabel } from "../plugins/builtin/markets/news/wire/news-labels";
import { tickerNewsModule } from "../plugins/builtin/markets/news";
import { newsFallbackNotice } from "../sources/gloomberb-cloud/news";
import { reportFooterInfo } from "../plugins/builtin/shared/source-footer";
import { appendPaneTicker, parseTickerListInput } from "../tickers/list";
import type { PaneDef, PaneSettingsContext } from "../types/plugin";
import { localizedUiError } from "../utils/ui-error-text";
import { readerClockSetting, setReaderClockZone } from "../utils/utc-time";
import { financialTemplate, financialText } from "../plugins/builtin/equities/ticker-detail/financials/display";
import { setLanguage, t, tc, tf } from ".";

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

const PR4A_RAW_SCOPED_KEY = /(?:news:|table-header|earnings[A-Z]|letters:|disclosure:|sec:)/;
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

test("PR-4A scoped news and earnings labels switch at runtime without leaking keys", () => {
  for (const language of ["en", "zh-CN", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    const values = [
      newsLabel("Filings"),
      newsLabel("M&A"),
      formatNewsCategory("m&a"),
      formatNewsCategoryForColumn("m&a"),
      ...newsCategories(["m&a"]),
      earningsText("Ticker"),
      earningsText("Analysts"),
      earningsText("Portfolio"),
      earningsText("Watchlist"),
      tc("table-header", "STATUS"),
      tc("table-header", "NAME"),
      lettersText("Filed"),
      lettersText("Published"),
      lettersText("File updated"),
      lettersText("Kind"),
      lettersText("All but annual reports"),
      letterKindLabel(SAMPLE_LETTER),
      letterDateBasisLabel(SAMPLE_LETTER),
      lettersErrorText(LETTERS_UNREADABLE_ERROR),
      lettersErrorText(LETTERS_UNAVAILABLE_ERROR),
      ...letterColumns(140).map((column) => column.displayLabel ?? column.label),
      ...letterKindOptions().map((option) => option.label),
      ...breakingMutedSectorOptions().map((option) => option.label),
      ...breakingScopeOptions().flatMap((option) => [option.label, option.description]),
      translatedFieldOptionLabel({ label: "General", translation: "news" }),
    ];
    for (const value of values) expect(value, `${language}: ${value}`).not.toMatch(PR4A_RAW_SCOPED_KEY);

    if (language === "zh-CN") {
      expect(newsLabel("Filings")).toBe("监管申报");
      expect(newsLabel("M&A")).toBe("并购");
      expect(formatNewsCategory("m&a")).toBe("M&A");
      expect(newsCategories(["m&a"])).toEqual(["并购"]);
      expect(earningsText("Ticker")).toBe("股票代码");
      expect(earningsText("Analysts")).toBe("分析师");
      expect(earningsText("Portfolio")).toBe("投资组合");
      expect(earningsText("Watchlist")).toBe("自选列表");
      expect(tc("table-header", "STATUS")).toBe("状态");
      expect(tc("table-header", "NAME")).toBe("名称");
      expect(lettersText("Filed")).toBe("提交日期");
      expect(lettersText("Published")).toBe("发布日期");
      expect(lettersText("File updated")).toBe("文件更新日期");
      expect(letterKindLabel(SAMPLE_LETTER)).toBe("信件");
      expect(letterDateBasisLabel(SAMPLE_LETTER)).toBe("提交日期");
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
      expect(BREAKING_MUTED_SECTOR_OPTIONS.map((option) => option.displayLabel)).toEqual([
        "科技", "能源", "金融", "医疗健康", "工业", "可选消费", "必需消费", "通信服务", "原材料", "公用事业",
      ]);
      expect(breakingScopeOptions().map((option) => option.label)).toEqual(["自选股与宏观新闻", "仅自选股", "仅宏观新闻", "全部"]);
      expect(breakingScopeOptions().map((option) => option.description)).toEqual([
        "关注标的的新闻及全市场事件。",
        "仅限与自选股或持仓相关的新闻。",
        "仅限不涉及单一标的的市场事件。",
        "所有突发新闻。",
      ]);
      expect(translatedFieldOptionLabel({ label: "General", translation: "news" })).toBe("综合");
    }

    if (language === "en") {
      expect(newsLabel("Filings")).toBe("Filings");
      expect(newsLabel("M&A")).toBe("M&A");
      expect(formatNewsCategory("m&a")).toBe("M&A");
      expect(earningsText("Ticker")).toBe("Ticker");
      expect(lettersText("Filed")).toBe("Filed");
      expect(letterKindLabel(SAMPLE_LETTER)).toBe("Letter");
      expect(letterDateBasisLabel(SAMPLE_LETTER)).toBe("Filed");
      expect(letterColumns(140).every((column) => column.displayLabel === undefined)).toBe(true);
      expect(letterKindOptions().map((option) => option.label)).toEqual([
        "All but annual reports", "Shareholder letters", "Memos", "Commentary", "Annual reports", "Everything",
      ]);
      expect(breakingMutedSectorOptions().map((option) => option.label)).toEqual([
        "Tech", "Energy", "Financials", "Health", "Industry", "Cons disc", "Cons stap", "Comms", "Materials", "Utilities",
      ]);
      expect(BREAKING_MUTED_SECTOR_OPTIONS.every((option) => option.displayLabel === undefined)).toBe(true);
      expect(breakingScopeOptions().map((option) => option.label)).toEqual([
        "Watchlist + macro", "Watchlist only", "Macro only", "Everything",
      ]);
      expect(translatedFieldOptionLabel({ label: "General", translation: "news" })).toBe("General");
    }
  }
});

test("PR-4A error text localizes counts and known failures while preserving provider detail", () => {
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
  expect(localizedUiError("News feed settings are not available right now.")).toBe("新闻订阅源设置暂不可用。");
  expect(localizedUiError("Story detail unavailable.")).toBe("新闻详情暂不可用。");
  expect(localizedUiError("Story detail identity mismatch.")).toBe("新闻详情暂不可用。");
  expect(localizedUiError("The earnings calendar is not available yet.")).toBe("财报日历暂不可用。");
  expect(localizedUiError("Earnings history is not available yet.")).toBe("历史财报暂不可用。");
  expect(localizedUiError("The server returned an invalid earnings calendar")).toBe("服务器返回的财报日历数据无效。");
  expect(localizedUiError("The server returned an invalid earnings history")).toBe("服务器返回的历史财报数据无效。");
  expect(localizedUiError(CLOUD_OFF_MESSAGE)).toBe("Gloom Cloud 已关闭。请在插件中启用后重新加载。");
  expect(localizedUiError("You can compare up to 10 tickers.")).toBe("最多可比较 10 只股票。");
  expect(localizedUiError("This pane accepts up to 3 tickers.")).toBe("此面板最多可添加 3 只股票。");
  expect(localizedUiError("Enter at least one ticker.")).toBe("请至少输入一只股票。");
  expect(localizedUiError("Invalid ticker list.")).toBe("股票列表无效。");
  expect(localizedUiError(provider)).toBe(provider);
  expect(tf("No stories are filed under {ticker}; these mention {searchedFor}.", {
    ticker: "GC=F",
    searchedFor: "cocoa",
  })).toBe("GC=F 暂无归档新闻；以下为提及 cocoa 的报道。");
  expect(tf("{title} (+{count} more)", { title: "Headline", count: 2 })).toBe("Headline（另有 2 条）");
  expect(tf("{action} with Plus", { action: t("Get live news") })).toBe("使用 Plus 获取实时新闻");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    expect(localizedUiError("1 of 2 news sources unavailable.")).toBe("1 of 2 news sources unavailable.");
    expect(localizedUiError("You can compare up to 10 tickers.")).toBe("You can compare up to 10 tickers.");
    expect(localizedUiError(CLOUD_OFF_MESSAGE)).toBe(CLOUD_OFF_MESSAGE);
  }
});

test("PR-4A shared footer status and non-today source dates stay localized while defaults stay English", () => {
  const previousZone = readerClockSetting();
  setReaderClockZone("Asia/Shanghai");
  try {
    setLanguage("zh-CN");
    expect(loadingErrorFooterInfo(true, null)[0]?.parts[0]?.text).toBe("加载中");
    expect(loadingErrorFooterInfo(false, "1 of 2 news sources unavailable.")[0]?.parts[0]?.text)
      .toBe("2 个新闻源中有 1 个暂不可用。");
    expect(staleFooterSegment().parts[0]?.text).toBe("过期");
    expect(STALE_SEGMENT.parts[0]?.text).toBe("stale");
    expect(buildPaneStatusInfo({ stale: true })[0]?.parts[0]?.text).toBe("过期");
    expect(buildPaneStatusInfo({
      stale: true,
      info: [{ id: "source", asOf: true, parts: [{ text: "已过期（23 天前）", tone: "muted" }] }],
    })).toHaveLength(1);

    const asOf = "2026-12-18T12:00:00Z";
    const result = { rows: [], metadata: { asOf } };
    const localizedTs = reportFooterInfo(earningsBoardHeadless, result)[0]?.parts[0]?.text;
    const localizedDate = reportFooterInfo(earningsBoardHeadless, { rows: [], metadata: { asOf: "2026-12-18" } })[0]?.parts[0]?.text;
    const defaultTs = reportFooterInfo(earningsBoardHeadless, result, { localizeDate: false })[0]?.parts[0]?.text;
    expect(localizedTs).toBe("周五 2026年12月18日 20:00 上海");
    expect(localizedDate).toBe("周五 2026年12月18日");
    expect(defaultTs).toBe("Fri 18 Dec 2026 20:00 上海");
    expect(reportFooterInfo(earningsCalendarHeadless, result, { localizeDate: true })[0]?.parts[0]?.text)
      .toBe("周五 2026年12月18日 20:00 上海");

    setLanguage("en");
    expect(loadingErrorFooterInfo(true, null)[0]?.parts[0]?.text).toBe("loading");
    expect(staleFooterSegment().parts[0]?.text).toBe("stale");
    expect(reportFooterInfo(earningsBoardHeadless, result, { localizeDate: true })[0]?.parts[0]?.text)
      .toBe("Fri 18 Dec 2026 20:00 Shanghai");

    setLanguage("zh-TW");
    expect(loadingErrorFooterInfo(true, null)[0]?.parts[0]?.text).toBe("loading");
    expect(staleFooterSegment().parts[0]?.text).toBe("stale");
  } finally {
    setReaderClockZone(previousZone);
  }
});

test("PR-4A earnings periods, pinned moments and target settings follow the display language", () => {
  const period = {
    periodKind: "quarter" as const,
    periodMonths: 3,
    periodFiscalYear: null,
    fiscalHalf: null,
    fiscalQuarter: null,
    fiscalPeriod: "2026-09",
  };
  const q3 = { ...period, fiscalQuarter: { fiscalQuarter: 3, fiscalYear: 2027 } };
  const at = Date.parse("2026-12-18T12:00:00Z");
  const now = Date.parse("2026-12-18T14:00:00Z");
  setLanguage("zh-CN");
  expect(displayPeriodText(period)).toBe("2026年9月");
  expect(periodText(period)).toBe("Sep 2026");
  expect(renderHistoryCell(period as never, { id: "period", label: "QTR", width: 8, align: "left" } as never)).toMatchObject({
    text: "2026年9月",
    value: "Sep 2026",
    reportText: "Sep 2026",
  });
  expect(displayPeriodText(q3)).toBe("Q3 FY27");
  expect(pinnedMomentFooterSegment(at, now, "Asia/Shanghai")).toEqual({
    id: "pinned-moment",
    capture: true,
    title: "十字光标已固定于 2026年12月18日, 20:00 上海",
    parts: [{ text: "已固定 12月18日 20:00 上海", tone: "muted" }],
    variants: [[{ text: "已固定", tone: "muted" }]],
  });
  expect(t("unpin")).toBe("取消固定");
  expect(t("Pin Crosshair")).toBe("固定十字光标");
  expect(t("Unpin Crosshair")).toBe("取消固定十字光标");

  const row = { periodKind: "quarter", periodMonths: 3, periodFiscalYear: null, fiscalHalf: null, fiscalQuarter: null, fiscalPeriod: "2026-09" } as const;
  const context = {
    config: { pluginConfig: { news: {} } },
    settings: { symbolsText: "AAPL, MSFT" },
    paneState: {},
    paneType: "ticker-news",
    activeTicker: null,
  } as unknown as PaneSettingsContext;
  const tickerDef = tickerNewsModule.panes!.find((pane) => pane.id === "ticker-news")!;
  const tickerSettings = settingsOf(tickerDef, context)!;
  expect(tickerSettings.title).toBe("个股新闻设置");
  expect(tickerSettings.fields.map((field) => field.label)).toEqual(["屏蔽来源", "屏蔽关键词"]);
  expect(tickerSettings.fields.map((field) => field.description)).toEqual([
    "在新闻源、主题新闻和个股新闻中隐藏这些出版商的报道；头条新闻和突发新闻仍会显示。",
    "在新闻源、主题新闻和个股新闻中隐藏标题包含任一关键词的报道，多个关键词用逗号分隔。",
  ]);
  expect(tickerSettings.fields.find((field) => field.key === "newsMutedKeywords")?.placeholder).toBe("加密货币, 财报电话会");
  const breakingDef = newsWireModule.panes!.find((pane) => pane.id === "news-breaking")!;
  const breakingSettings = settingsOf(breakingDef, context)!;
  expect(breakingSettings.title).toBe("突发新闻设置");
  expect(breakingSettings.fields.map((field) => field.label)).toEqual(["通知", "通知范围", "已屏蔽行业"]);
  expect(breakingSettings.fields[1]?.options?.map((option) => option.label)).toEqual([
    "自选股与宏观新闻", "仅自选股", "仅宏观新闻", "全部",
  ]);
  expect(breakingSettings.fields[2]?.options?.map((option) => option.label)).toEqual([
    "科技", "能源", "金融", "医疗健康", "工业", "可选消费", "必需消费", "通信服务", "原材料", "公用事业",
  ]);
  const earningsDef = earningsModule.panes!.find((pane) => pane.id === "earnings-calendar")!;
  const earningsSettings = settingsOf(earningsDef, context)!;
  expect(earningsSettings.title).toBe("财报范围");
  expect(earningsSettings.fields[0]?.label).toBe("股票代码");
  expect(t(earningsSettings.fields[0]?.description ?? "")).toBe("留空以显示市场全部财报日。");
  expect(t(newsWireModule.paneTemplates!.find((template) => template.id === "news-industry-pane")!.description!))
    .toBe("按新闻主题代码（MNA、CB、ENERGY、METALS、REG、CRYPTO、EARN、IPO）或板块浏览市场新闻，并查看公开基金投资者信函（LTR）。");
  expect(t(earningsModule.paneTemplates!.find((template) => template.id === "earnings-calendar-pane")!.description!))
    .toBe("单家公司的财报历史、业绩偏差与股价波动，或多只股票的下次财报；留空则显示全市场财报日历。");

  setLanguage("en");
  expect(displayPeriodText(row)).toBe("Sep 2026");
  expect(pinnedMomentFooterSegment(at, now, "Asia/Shanghai").title).toBe("Crosshair pinned at 18 Dec 2026, 20:00 Shanghai");
  expect(settingsOf(tickerDef, context)!.title).toBe("Ticker News Settings");
  expect(settingsOf(breakingDef, context)!.title).toBe("Breaking News Settings");
  expect(settingsOf(earningsDef, context)!.title).toBe("Earnings Scope");
  expect(settingsOf(earningsDef, context)!.fields[0]?.label).toBe("Tickers");
});

test("PR-4A internal errors and machine-oriented helpers keep their English boundary", () => {
  setLanguage("zh-CN");
  expect(newsFallbackNotice("GC=F", "cocoa")).toBe("No stories are filed under GC=F; these mention cocoa.");
  expect(() => parseTickerListInput("A B C D E F G H I J K")).toThrow("You can compare up to 10 tickers.");
  expect(() => parseTickerListInput(",")).toThrow("Enter at least one ticker.");
  expect(() => appendPaneTicker(["AAPL", "MSFT", "NVDA"], "AMZN", 3)).toThrow("This pane accepts up to 3 tickers.");
  expect(scopedSymbolsFromSettings({ symbolsText: "A B C D E F G H I J K" }).error)
    .toBe("You can compare up to 10 tickers.");
  expect(localizedListAlertRefusal("This event is already followed.")).toBe("此事件已有提醒。");
  expect(localizedListAlertRefusal("Unknown provider refusal")).toBe("Unknown provider refusal");
});
