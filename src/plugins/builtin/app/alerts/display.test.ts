import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildPluginCommandItem } from "../../../../components/command-bar/commands/plugin/items";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { CommandDef } from "../../../../types/plugin";
import { localizedUiError } from "../../../../utils/ui-error-text";
import { parseAlertCommandValues, parseAlertEdit } from "./command";
import { alertsPlugin } from "./index";
import { createScheduledAlert } from "./scheduled";
import { setLanguage } from "../../../../i18n";
import { displayWidth } from "../../../../utils/format";
import { formatAlertDescription } from "./alert-engine";
import { eventAlertTarget, type EventAlertRule } from "./events";
import { ruleTarget } from "./event-rows";
import { formatAlertTargetPrice, formatCurrentPrice, formatQuoteChecked, quoteAsOfText, triggerLabel } from "./format";
import { ruleStateText, type AlertRuleState } from "./history";
import { ivLevelCheckText } from "./iv-level";
import type { AlertMetric } from "./metric-model";
import type { ResearchAlertKind } from "./research-rules";
import type { AlertRule } from "./types";
import {
  displayAlertDescription,
  displayPriceAlertError,
  duplicateAlertNotice,
  priceAlertNotice,
  displayAlertError,
  displayAlertTargetPrice,
  displayAlertTitle,
  displayCurrentPrice,
  displayEventAlertTarget,
  displayIvLevelCheckText,
  displayQuoteSource,
  displayQuoteAsOfText,
  displayQuoteChecked,
  displayRuleStateText,
  displayRuleTarget,
  displayTriggerLabel,
} from "./display";
import { alertsCell, alertStateText, alertsText } from "./words";

const OTHERS = ["en", "zh-TW", "es", "ja", "ko"] as const;
const UTC_DAY = Date.UTC(2026, 10, 20, 20, 0, 59);

const alert = (overrides: Partial<AlertRule> = {}): AlertRule => ({
  id: "alert-1", symbol: "AAPL", exchange: "NASDAQ", condition: "above", targetPrice: 200, createdAt: 1, status: "active", ...overrides,
});
test("price form notices preserve identity, units, timing, and external errors", () => {
  const rule = alert({ symbol: "600519", exchange: "SSE", targetPrice: 1700, lastQuoteCurrency: "CNY", lastQuoteUpdatedAt: UTC_DAY });
  const notice = priceAlertNotice(rule, 1532.19, true, true, "zh-CN");
  expect(notice).toContain("600519:SSE 高于每股 1,700.00 CNY");
  expect(notice).toContain("当前价 1,532.19 CNY");
  expect(notice).toContain("登录并启用云同步");
  expect(notice).not.toContain("已达条件");
  expect(priceAlertNotice(rule, 1800, true, true, "zh-CN")).toContain("下次检查");
  expect(priceAlertNotice(rule, 1800, true, false, "zh-CN")).toContain("下个常规交易时段");
  expect(priceAlertNotice(rule, undefined, true, false, "zh-CN")).toContain("等待常规交易时段报价");
  expect(priceAlertNotice(alert({ symbol: "0700", exchange: "HKEX", lastQuoteCurrency: "HKD" }), 201, true, true, "zh-CN")).toContain("0700:HKEX");
  expect(priceAlertNotice(alert({ lastQuotePence: true, targetPrice: 0.7 }), 0.8, true, true, "zh-CN")).toContain("70.00p");
  expect(priceAlertNotice(alert({ symbol: "GBPUSD=X", exchange: "CCY", targetPrice: 1.3375 }), 1.3, false, true, "zh-CN")).toContain("1.33750");
  expect(duplicateAlertNotice(rule, "id-123", "zh-CN")).toContain("id-123");
  expect(duplicateAlertNotice(rule, "id-123", "en")).toBe(formatAlertDescription(rule) + " already exists (alert id-123). Nothing was added.");
  for (const lang of OTHERS) expect(priceAlertNotice(rule, 1532, true, true, lang)).toBeUndefined();
  expect(displayPriceAlertError('The quote for "AAPL" is stale.', "zh-CN")).toContain("过期");
  expect(displayPriceAlertError('No quote found for "AAPL".', "zh-CN")).toContain("未找到");
  expect(displayPriceAlertError("No quote provider available for AAPL", "zh-CN")).toContain("暂无可用报价源");
  expect(displayPriceAlertError("Gloom's data service did not answer for AAPL. Try again in a moment.", "zh-CN")).toContain("行情服务未响应");
  const external = "Vendor response: No quote provider available for AAPL (ID #17)";
  expect(displayPriceAlertError(external, "zh-CN")).toBe(external);
});

const measured = (metric: AlertMetric, condition: AlertRule["condition"], targetPrice = 0) => alert({ metric, condition, targetPrice });
const rule = (kind: ResearchAlertKind, value: object, rest: Partial<EventAlertRule> = {}): EventAlertRule => ({
  id: "event-1", kind, target: "rule", value: JSON.stringify({ version: 1, ...value }), createdAt: 1, status: "active", ...rest,
});
const AAPL = { symbol: "AAPL", exchange: "US" };

/** Every rule the price list keeps: its Trigger and Target cells, and the sentence that says what it does. */
const PRICE_RULES: ReadonlyArray<[AlertRule, trigger: string, target: string, sentence: string]> = [
  [alert(), "高于", "200.00", "AAPL:NASDAQ > 200.00"],
  [alert({ condition: "below" }), "低于", "200.00", "AAPL:NASDAQ < 200.00"],
  [alert({ condition: "crosses" }), "穿越", "200.00", "AAPL:NASDAQ ↕ 200.00"],
  [alert({ move: true, targetPrice: 5 }), "上涨", "+5.00%", "AAPL:NASDAQ 较前收盘上涨达 5.00%"],
  [alert({ move: true, targetPrice: 5, condition: "below" }), "下跌", "-5.00%", "AAPL:NASDAQ 较前收盘下跌达 5.00%"],
  [alert({ move: true, targetPrice: 5, condition: "crosses" }), "涨跌", "±5.00%", "AAPL:NASDAQ 较前收盘涨跌达 5.00%"],
  [measured({ kind: "pe" }, "above", 25), "高于", "25.00", "AAPL 市盈率（TTM）高于 25"],
  [measured({ kind: "ps" }, "below", 8), "低于", "8.00", "AAPL 市销率（TTM）低于 8"],
  [measured({ kind: "rsi", period: 14 }, "below", 30), "低于", "30.00", "AAPL RSI(14) 低于 30 · 按日收盘检查"],
  [measured({ kind: "close_ma", period: 200 }, "above"), "高于", "200 日均线", "AAPL 收盘价高于 200 日均线 · 按日收盘检查"],
  [measured({ kind: "ma_cross", period: 50, slowPeriod: 200, direction: "above" }, "crosses"), "上穿", "200 日均线",
    "AAPL 50 日均线上穿 200 日均线 · 按日收盘检查"],
  [measured({ kind: "ma_cross", period: 50, slowPeriod: 200, direction: "below" }, "crosses"), "下穿", "200 日均线",
    "AAPL 50 日均线下穿 200 日均线 · 按日收盘检查"],
  [measured({ kind: "rs_ratio", benchmark: "SPY" }, "crosses", 0.25), "穿越", "0.2500", "AAPL 相对 SPY 的比率穿越 0.25 · 按日收盘检查"],
  [measured({ kind: "rrg", quadrant: "leading", benchmark: "SPY" }, "crosses"), "进入", "领先",
    "AAPL 相对 SPY 的 RRG 进入领先象限 · 按周收盘检查"],
];

const PERPS = { marketId: "hyperliquid:default:BTC", threshold: 0.0005 };
/** Every kind of event rule, and each choice its form offers that changes what sets it off. */
const EVENT_RULES: ReadonlyArray<[EventAlertRule, string]> = [
  [rule("perps_threshold", { ...PERPS, metric: "funding8h", direction: "above" }), "hyperliquid:default:BTC · 资金费率（8 小时）上穿 0.050%"],
  [rule("perps_threshold", { ...PERPS, metric: "oiChange24h", direction: "below" }), "hyperliquid:default:BTC · 未平仓量变化（24 小时）下穿 0.050%"],
  [rule("perps_threshold", { ...PERPS, metric: "premium", direction: "above" }), "hyperliquid:default:BTC · 较预言机价格的溢价上穿 0.050%"],
  [rule("perps_threshold", { ...PERPS, metric: "closedMarketPremium", direction: "below" }), "hyperliquid:default:BTC · 休市时段溢价下穿 0.050%"],
  [rule("earnings_date", { ...AAPL, leadDays: 3 }), "AAPL · 提前 3 天"],
  [rule("earnings_date", { ...AAPL, leadDays: 0 }), "AAPL · 当天"],
  [rule("earnings_date", { ...AAPL, when: "results" }), "AAPL · 财报公布后"],
  [rule("macro_event", { event: "cpi", leadDays: 2 }), "CPI 发布 · 提前 2 天"],
  [rule("macro_event", { event: "fomc" }), "FOMC 利率决议 · 提前 1 天"],
  [rule("calendar_event", { event: "GDP", country: "JP" }), "GDP (JP) · 提前 1 天"],
  [rule("filing_type", { ...AAPL, form: "8-K" }), "AAPL · 8-K"],
  [rule("news_keyword", { keyword: "tariff" }), "全部代码 · tariff"],
  [rule("ipo", { keyword: "Stripe" }), "Stripe"],
  [rule("analyst_change", { ...AAPL, direction: "any" }), "AAPL · 评级有任何变动"],
  [rule("analyst_change", { ...AAPL, direction: "upgrade" }), "AAPL · 评级上调"],
  [rule("analyst_change", { ...AAPL, direction: "downgrade" }), "AAPL · 评级下调"],
  [rule("fifty_two_week", { ...AAPL, direction: "high" }), "AAPL · 创 52 周新高"],
  [rule("fifty_two_week", { ...AAPL, direction: "low" }), "AAPL · 创 52 周新低"],
  [rule("unusual_volume", { ...AAPL, threshold: 3 }), "AAPL · 成交量 ≥ 前 20 个交易日均量的 3 倍"],
  [rule("short_interest_change", { ...AAPL, direction: "either", threshold: 10 }), "AAPL · 空头持仓较上次结算增减 ≥10%"],
  [rule("short_interest_change", { ...AAPL, direction: "increase", threshold: 10 }), "AAPL · 空头持仓较上次结算增加 ≥10%"],
  [rule("short_interest_change", { ...AAPL, direction: "decrease", threshold: 10 }), "AAPL · 空头持仓较上次结算减少 ≥10%"],
  [rule("insider_trade", { ...AAPL, direction: "either" }), "AAPL · 内部人买入或卖出"],
  [rule("insider_trade", { ...AAPL, direction: "buy" }), "AAPL · 内部人买入"],
  [rule("insider_trade", { ...AAPL, direction: "sell" }), "AAPL · 内部人卖出"],
  [rule("iv_spike", { contract: "AAPL270219C00300000", threshold: 10 }), "AAPL270219C00300000 · IV 上升 ≥10 个百分点"],
  [rule("iv_level", { ...AAPL, metric: "atm", direction: "above", threshold: 50 }), "AAPL · 30 天 ATM IV 高于 50%"],
  [rule("iv_level", { ...AAPL, metric: "rr", direction: "below", threshold: -5 }), "AAPL · 30 天 25D 风险逆转低于 -5 个波动率点"],
  [rule("options_flow", { ...AAPL, direction: "calls", threshold: 1_500_000, print: "sweep" }), "AAPL · ≥$1.5M · 仅认购期权 · 仅扫单"],
  [rule("options_flow", { direction: "puts", threshold: 500_000, print: "block" }), "投资组合与自选列表 · ≥$500K · 仅认沽期权 · 仅大宗"],
  [rule("hiring_move", { symbol: "NVDA", direction: "either" }), "NVDA · 招聘加速或放缓"],
  [rule("hiring_move", { symbol: "NVDA", direction: "accelerating" }), "NVDA · 招聘加速"],
  [rule("hiring_move", { symbol: "NVDA", direction: "slowing" }), "NVDA · 招聘放缓"],
  [rule("buyback", { symbol: "0700", direction: "either" }), "0700:HKEX · 开始或停止回购"],
  [rule("buyback", { symbol: "0700", direction: "started" }), "0700:HKEX · 开始回购"],
  [rule("buyback", { symbol: "0700", direction: "stopped" }), "0700:HKEX · 停止回购"],
];

beforeEach(() => setLanguage("zh-CN"));
afterEach(() => setLanguage("en"));

describe("alerts in Simplified Chinese", () => {
  test("each price rule says what sets it off, and stays as it was in every other language", () => {
    for (const [entry, trigger, target, sentence] of PRICE_RULES) {
      expect([displayTriggerLabel(entry), displayAlertTargetPrice(entry), displayAlertDescription(entry)]).toEqual([trigger, target, sentence]);
      for (const language of OTHERS) {
        expect([displayTriggerLabel(entry, language), displayAlertTargetPrice(entry, 9, language), displayAlertDescription(entry, language)])
          .toEqual([triggerLabel(entry), formatAlertTargetPrice(entry), formatAlertDescription(entry)]);
      }
    }
    expect(displayAlertTitle(alert({ condition: "below" }))).toBe("AAPL:NASDAQ 低于 200.00");
    expect(displayAlertTitle(alert({ condition: "below" }), "ja")).toBe("AAPL:NASDAQ below 200.00");
  });

  test("each event rule says what sets it off, and stays as it was in every other language", () => {
    for (const [entry, chinese] of EVENT_RULES) {
      expect(displayEventAlertTarget(entry)).toBe(chinese);
      for (const language of OTHERS) {
        expect(displayEventAlertTarget(entry, language)).toBe(eventAlertTarget(entry));
        expect(displayRuleTarget(entry, null, language)).toBe(ruleTarget(entry));
      }
    }
    const dated = rule("earnings_date", { ...AAPL, leadDays: 1 }, { eventDate: "2026-11-24" });
    expect(displayRuleTarget(dated)).toBe("AAPL · 提前 1 天 · 2026-11-24");
    // The delete dialog names the rule, without the day it waits for.
    expect(displayEventAlertTarget(dated, "en")).toBe(eventAlertTarget(dated));
  });

  test("quotes, checks and readings keep their figures, sessions and time zone", () => {
    const quoted = { lastCheckedAt: Date.now() - 180_000, lastCheckedPrice: 151, lastQuoteUpdatedAt: UTC_DAY };
    const rsi: AlertMetric = { kind: "rsi", period: 14 };
    const rows: Array<[AlertRule, checked: string | RegExp, asOf: string]> = [
      [alert({ ...quoted, lastQuoteSession: "POST", lastQuoteSource: "delayed" }), / 盘后$/, "2026-11-20T20:00:59Z · 盘后 · 延迟"],
      [alert({ ...quoted, lastQuoteSession: "PRE", lastQuoteSource: "live" }), / 盘前$/, "2026-11-20T20:00:59Z · 盘前 · 实时"],
      [alert({ ...quoted, lastQuoteUpdatedAt: undefined }), "3分钟前检查", "3分钟前检查"],
      [alert({ ...quoted, metric: rsi, lastDailyClose: "2026-11-20" }), "11月20日收盘", "2026-11-20 收盘"],
      [alert({ ...quoted, metric: { kind: "rrg", quadrant: "leading", benchmark: "SPY" }, lastDailyClose: "2026-11-20" }), "11月20日周收盘", "2026-11-20 周收盘"],
      [alert({ metric: rsi }), "按日收盘检查", "按日收盘检查"],
      [alert({ ...quoted, lastCheckError: 'The quote for "AAPL" is stale.' }), "行情过期", "行情过期"],
    ];
    for (const [entry, checked, asOf] of rows) {
      expect(displayQuoteChecked(entry)).toMatch(checked instanceof RegExp ? checked : new RegExp(`^${checked}$`));
      expect(displayQuoteAsOfText(entry)).toBe(asOf);
      for (const language of OTHERS) {
        setLanguage(language);
        expect([displayQuoteChecked(entry, language), displayQuoteAsOfText(entry, language), displayCurrentPrice(entry, 24, { words: true }, language)])
          .toEqual([formatQuoteChecked(entry), quoteAsOfText(entry), formatCurrentPrice(entry, 24, { words: true })]);
      }
      setLanguage("zh-CN");
    }

    const state = (rest: Partial<AlertRuleState>): AlertRuleState => ({
      ruleId: "r", asOf: "2026-09-21T13:30:00Z", conditionMet: true, value: 1.84, unit: "times prior 20-session volume",
      percentile: 97, samples: 20, warning: null, checkedAt: "2026-09-21T13:30:00Z", ...rest,
    });
    const states: Array<[AlertRuleState | undefined, string]> = [
      [state({}), "前 20 个交易日均量的 1.84 倍 · 第 97 百分位 · 2026-09-21"],
      [state({ value: 1_500_000, unit: "USD", percentile: null }), "最近一笔 $1.5M · 2026-09-21 09:30 ET"],
      [state({ value: 12.3, unit: "percent versus prior settlement", percentile: null }), "较上次结算变动 12.30% · 2026-09-21"],
      [state({ value: 11.2, unit: "IV percentage points", percentile: null }), "IV 变动 11.20 个百分点 · 2026-09-21"],
    ];
    for (const [entry, chinese] of states) {
      expect(displayRuleStateText(entry)).toBe(chinese);
      for (const language of OTHERS) expect(displayRuleStateText(entry, language)).toBe(ruleStateText(entry));
    }

    const level = rule("iv_level", { ...AAPL, metric: "atm", direction: "above", threshold: 50 });
    const check = { checkedAt: 1, value: 52.31, quoteAt: "2026-11-20T04:00:00Z", source: "15 min delayed" };
    expect(displayIvLevelCheckText(level, check)).toMatch(/^52\.31% · 报价 .+，延迟 15 分钟$/);
    expect(displayIvLevelCheckText(level, { checkedAt: 1, value: null, error: "No clean option quotes near 30 days" }))
      .toBe("没有可用读数：30 天附近没有可用的期权报价");
    expect(displayIvLevelCheckText(level, check, "ko")).toBe(ivLevelCheckText(level, check));
    expect(["real-time", "15 min delayed", "delayed"].map((source) => displayQuoteSource(source))).toEqual(["实时", "延迟 15 分钟", "延迟"]);
    expect(displayQuoteSource("15 min delayed", "es")).toBe("15 min delayed");
  });

  test("cells keep their English for CSV and reports, and the Via column's 10 cells hold both senders", () => {
    expect(alertsCell("Above")).toEqual({ text: "高于", value: "Above", reportText: "Above" });
    // The same word as a column and as a state.
    expect([alertsText("Alerted"), alertStateText("Alerted")]).toEqual(["提醒时间", "已提醒"]);
    expect(displayWidth(alertsText("App, Cloud"))).toBeLessThanOrEqual(10);
    for (const language of OTHERS) {
      setLanguage(language);
      expect(alertsCell("Above")).toEqual({ text: "Above" });
      expect(["App", "Cloud", "App, Cloud", "Alerted"].map((text) => alertsText(text))).toEqual(["App", "Cloud", "App, Cloud", "Alerted"]);
      expect(alertStateText("Needs Pro")).toBe("Needs Pro");
    }
  });

  test("the forms throw their errors in English and draw them in Chinese with the figures typed", () => {
    const thrown = (run: () => unknown) => {
      try { run(); } catch (error) { return (error as Error).message; }
      throw new Error("Expected validation to fail");
    };
    const errors: ReadonlyArray<[thrown: string, english: string, chinese: string]> = [
      [thrown(() => parseAlertCommandValues({ kind: "move", symbol: "AAPL", "move:percent": "abc" })),
        'A move is a percent from the previous close, above 0 and up to 100, not "abc".',
        "涨跌幅是相对前收盘的百分比，需大于 0 且不超过 100，不能是“abc”。"],
      [thrown(() => createScheduledAlert({ kind: "macro", event: "cpi" }, 15, null)),
        "Days before must be a whole number from 1 to 14.",
        "提前天数必须是 1 到 14 的整数。"],
    ];
    for (const [raw, english, chinese] of errors) {
      expect(raw).toBe(english);
      expect(displayAlertError(raw)).toBe(chinese);
      for (const language of OTHERS) expect(displayAlertError(raw, language)).toBe(raw);
    }
    // The edit row names the form it takes: a condition reworded in the parser must not fall back to English.
    const edits: [Partial<AlertRule>, string][] = [
      [{}, "AAPL"], [{}, "AAPL xxx 5"], [{}, "AAPL pe below 0"], [{ move: true }, "AAPL"], [{}, "AAPL above abc def"],
      [{}, "AAPL pe"], [{}, "AAPL rs above 100"], [{}, "AAPL rrg invalid"], [{}, "AAPL pe below 5"],
      [{ metric: { kind: "rs_ratio", benchmark: "SPY" } }, "AAPL pe below 5"],
    ];
    for (const [selected, input] of edits) {
      setLanguage("zh-CN");
      const raw = thrown(() => parseAlertEdit(alert(selected), input));
      expect([raw, localizedUiError(raw)]).toEqual([expect.not.stringMatching(/\p{Script=Han}/u), expect.stringMatching(/\p{Script=Han}/u)]);
      setLanguage("es");
      expect(localizedUiError(raw)).toBe(raw);
    }
  });

  test("an error of ours reads in Chinese with its figures; any other comes through as it was", () => {
    expect(displayAlertError('The quote for "AAPL" is stale.')).toBe("AAPL 的行情已过期。");
    expect(displayAlertError("AAPL: Trailing P/E is unavailable or not meaningful.")).toBe("AAPL：滚动市盈率不可用或没有意义。");
    expect(displayAlertError("AAPL is quoted in USD, not EUR. Set the target in USD.")).toBe("AAPL 以 USD 报价，不是 EUR。请以 USD 设置目标价。");
    expect(displayAlertError("AAPL: provider said: rate limited")).toBe("AAPL: provider said: rate limited");
    for (const language of OTHERS) expect(displayAlertError('The quote for "AAPL" is stale.', language)).toBe('The quote for "AAPL" is stale.');
  });

  test("SA asks for a target after a direction in zh-CN while allowing bare symbols and keeping Edit Alert copy separate", async () => {
    let setAlert: CommandDef | undefined;
    alertsPlugin.setup?.({
      runtime: "command",
      resume: { get: () => null, set: () => {} },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      registerCommand: (command: CommandDef) => { if (command.id === "set-alert") setAlert = command; },
      registerPane: () => {},
      registerPaneTemplate: () => {},
    } as unknown as Parameters<NonNullable<typeof alertsPlugin.setup>>[0]);
    expect(setAlert?.shortcutArg?.parse).toBeDefined();

    const runShortcut = (shortcutArg: string) => {
      const opened: Array<Record<string, string> | undefined> = [];
      const notices: string[] = [];
      const item = buildPluginCommandItem({
        command: setAlert!,
        shortcutArg,
        activeTicker: "600519:SSE",
        pluginRegistry: { getCommandPluginId: () => "alerts", allPlugins: new Map() } as unknown as PluginRegistry,
        openPluginCommandWorkflow: (_command, options) => { opened.push(options?.values); },
        resolvePluginCommandConfirm: () => null,
        openInlineConfirm: () => {},
        runPluginCommandDirect: () => {},
        notify: (body) => { notices.push(body); },
      });
      void item.action();
      return { opened, notices };
    };

    expect(runShortcut("600519:SSE")).toEqual({ opened: [{ symbol: "600519:SSE" }], notices: [] });
    expect(runShortcut("600519:SSE 高于 1700")).toEqual({ opened: [{ symbol: "600519:SSE", condition: "above", price: "1700" }], notices: [] });
    for (const typed of ["600519:SSE 高于", "600519:SSE 低于", "600519:SSE 穿越", "600519:SSE >", "600519:SSE ＞", "600519:SSE ＜"]) {
      const result = runShortcut(typed);
      expect(result.opened).toEqual([]);
      expect(result.notices[0]).toContain("SA AAPL 高于 200");
    }
    expect(runShortcut("600519:SSE 错 1700").notices[0]).toContain("高于、低于、穿越");
    expect(localizedUiError((() => { try { parseAlertEdit(alert({}), "AAPL xxx 5"); } catch (e) { return (e as Error).message; } return ""; })()))
      .not.toContain("SA ");
    await expect(setAlert!.execute({})).rejects.toThrow("Use a symbol, condition, and target price.");
    expect(localizedUiError("Use a symbol, condition, and target price.")).toBe("请填写代码、条件和目标价。");

    setLanguage("en");
    expect(runShortcut("AAPL above")).toEqual({ opened: [{ symbol: "AAPL", condition: "above" }], notices: [] });
  });
});
