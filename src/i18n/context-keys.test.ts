import { afterEach, expect, test } from "bun:test";
import { CLOUD_OFF_MESSAGE } from "../api-client/cloud-switch";
import { deriveRenderedFreshness } from "../cli/pane-functions/freshness";
import { loadingErrorFooterInfo } from "../components/data-table/table-pane";
import { combinePaneFooterRegistrations } from "../components/layout/pane/footer/model";
import { buildPaneStatusInfo, STALE_SEGMENT, staleFooterSegment } from "../components/layout/pane/status-footer";
import { getBasePaneDisplayTitle } from "../components/layout/pane/title";
import { pinnedMomentFooterSegment } from "../components/use-pinned-moment";
import { earningsText } from "../plugins/builtin/equities/earnings/display";
import { earningsBoardHeadless } from "../plugins/builtin/equities/earnings/headless";
import { displayPeriodText, periodText } from "../plugins/builtin/equities/earnings/history-model";
import { historyColumns, renderHistoryCell } from "../plugins/builtin/equities/earnings/history-table";
import { earningsModule } from "../plugins/builtin/equities/earnings";
import { listAlertsConfirm, nothingToAddText } from "../plugins/builtin/equities/earnings/list-alerts";
import { scopedSymbolsFromSettings } from "../plugins/builtin/equities/earnings/model";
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
import { saysStale } from "../utils/stale-words";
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

  // What the ticker lists throw, as they throw it: English, and translated only where a pane shows it.
  const thrown = (run: () => unknown) => {
    try { run(); } catch (error) { return (error as Error).message; }
    return null;
  };
  const refusals = [
    thrown(() => parseTickerListInput("A B C D E F G H I J K")),
    thrown(() => parseTickerListInput(",")),
    thrown(() => appendPaneTicker(["AAPL", "MSFT", "NVDA"], "AMZN", 3)),
    scopedSymbolsFromSettings({ symbolsText: "A B C D E F G H I J K" }).error,
  ];
  expect(refusals).toEqual([
    "You can compare up to 10 tickers.", "Enter at least one ticker.", "This pane accepts up to 3 tickers.", "You can compare up to 10 tickers.",
  ]);
  expect(refusals.map((message) => localizedUiError(message!))).toEqual([
    "最多可比较 10 只股票。", "请至少输入一只股票。", "此面板最多可添加 3 只股票。", "最多可比较 10 只股票。",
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
    expect(STALE_SEGMENT.parts[0]?.text).toBe("stale");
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
  ])).info.map((segment) => segment.parts[0]?.text);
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

test("the full browser storage notice is translated in every language", async () => {
  const notice = "Browser storage is full. Changes made here are lost when this tab closes or reloads, unless they sync to your account.";
  // The English sentence is the lookup key: rewording it at the call would silently fall back to English.
  expect(await Bun.file(new URL("../sync/react.ts", import.meta.url)).text()).toContain(`t("${notice}")`);
  for (const language of ["es", "ja", "ko", "zh-CN", "zh-TW"] as const) {
    setLanguage(language);
    expect(t(notice)).not.toBe(notice);
  }
});
