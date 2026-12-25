import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../i18n";
import { formatAlertDescription } from "./alert-engine";
import { conditionLabel, formatCurrentPrice } from "./format";
import type { AlertRule } from "./types";
import type { EventAlertRule } from "./events";
import {
  displayAlertAwaitingText,
  displayAlertDescription,
  displayAlertDistance,
  displayAlertError,
  displayAlertExample,
  displayAlertKindLabel,
  displayAlertRowStatus,
  displayAlertSessionLabel,
  displayAlertTargetPrice,
  displayAlertTabs,
  displayAlertTitle,
  displayConditionLabel,
  displayCurrentPrice,
  displayFxRateBasis,
  displayIvLevelCheckText,
  displayMeasureLabel,
  displayMetricName,
  displayQuoteAsOfText,
  displayQuoteChecked,
  displayRelativeTime,
  displayRuleState,
  displayRuleStateText,
  displayScheduledTriggerText,
  displayTriggerLabel,
  displayViaLabel,
} from "./display";
import { alertStarters } from "./starters";
import type { TickerRecord } from "../../../../types/ticker";

const LANGS = ["en", "zh-TW", "es", "ja", "ko"] as const;

function alert(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "alert-1",
    symbol: "AAPL",
    exchange: "NASDAQ",
    condition: "above",
    targetPrice: 200,
    createdAt: Date.UTC(2026, 10, 1),
    status: "active",
    ...overrides,
  };
}

function ticker(symbol = "AAPL"): TickerRecord {
  return {
    metadata: {
      ticker: symbol,
      name: "Apple Inc.",
      exchange: "NASDAQ",
      currency: "USD",
      assetCategory: "STK",
      portfolios: [],
      watchlists: ["mine"],
      positions: [],
      custom: {},
      tags: [],
    },
  } as unknown as TickerRecord;
}

const researchRule = (kind: string, value: unknown): EventAlertRule => ({
  id: "event-1",
  kind: kind as EventAlertRule["kind"],
  target: "rule",
  value: JSON.stringify({ version: 1, ...(value as object) }),
  createdAt: Date.UTC(2026, 10, 1),
  status: "active",
});

describe("alerts Simplified Chinese display", () => {
  test("tabs, empty example and starters translate fixed UI while keeping symbols and values", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      expect(displayAlertTabs("zh-CN")).toEqual([
        { label: "价位提醒", value: "prices" },
        { label: "事件", value: "events" },
        { label: "历史", value: "history" },
      ]);
      expect(displayAlertTabs("en").map((tab) => tab.label)).toEqual(["Levels", "Events", "History"]);
      expect(displayAlertExample("zh-CN")).toEqual({
        columns: [
          { label: "代码", width: 8 },
          { label: "提醒", width: 26 },
          { label: "状态", width: 14 },
        ],
        rows: [
          ["NVDA", "价格高于 $150.00", "监控中"],
          ["AAPL", "单日涨跌 5%", "监控中"],
          ["EURUSD", "价格低于 1.0500", "已触发"],
        ],
      });
      const starters = alertStarters(
        "price",
        { portfolios: [], watchlists: [{ id: "mine", name: "Mine" }] },
        [ticker()],
        undefined,
        "zh-CN",
      );
      expect(starters).toHaveLength(1);
      expect(starters[0]?.label).toBe("为 AAPL 添加提醒");
      expect(starters[0]?.values).toEqual({ symbol: "AAPL:NASDAQ" });
      const earnings = alertStarters(
        "earnings",
        { portfolios: [], watchlists: [{ id: "mine", name: "Mine" }] },
        [ticker()],
        undefined,
        "zh-CN",
      );
      expect(earnings[0]?.text).toBe("AAPL 财报");
      expect(earnings[0]?.label).toBe("为 AAPL 添加财报提醒");
    } finally {
      setLanguage(previous);
    }
  });

  test("condition, measure, trigger and metric names use alert terminology", () => {
    expect(displayConditionLabel("above", "zh-CN")).toBe("高于");
    expect(displayConditionLabel("below", "zh-CN")).toBe("低于");
    expect(displayConditionLabel("crosses", "zh-CN")).toBe("穿越");
    expect(displayConditionLabel("above", "en")).toBe("Above");
    expect(displayMeasureLabel(alert({ move: true }), "zh-CN")).toBe("变动");
    expect(displayMeasureLabel(alert({ metric: { kind: "ps" } }), "zh-CN")).toBe("市销率（TTM）");
    expect(displayTriggerLabel(alert({ move: true, condition: "above" }), "zh-CN")).toBe("上涨");
    expect(displayTriggerLabel(alert({ metric: { kind: "ma_cross", period: 50, slowPeriod: 200, direction: "below" } }), "zh-CN")).toBe("下穿");
    expect(displayTriggerLabel(alert({ metric: { kind: "rrg", quadrant: "leading", benchmark: "SPY" } }), "zh-CN")).toBe("进入");
    expect(displayMetricName({ kind: "rsi", period: 14 }, "zh-CN")).toBe("RSI(14)");
    expect(displayMetricName({ kind: "rs_ratio", benchmark: "SPY" }, "zh-CN")).toBe("相对 SPY 比率");
    expect(displayMetricName({ kind: "ma_cross", period: 50, slowPeriod: 200, direction: "above" }, "zh-CN")).toBe("50 日均线");
  });

  test("raw alert formatters stay English for headless and non-zh display", () => {
    const moved = alert({ move: true, targetPrice: 5, lastCheckedPrice: 5 });
    expect(formatAlertDescription(moved)).toBe("AAPL:NASDAQ up 5.00% from the previous close");
    expect(conditionLabel("above")).toBe("Above");
    expect(formatCurrentPrice(moved)).toBe("+5.00%");
    for (const language of LANGS) {
      expect(displayAlertDescription(moved, language)).toBe("AAPL:NASDAQ up 5.00% from the previous close");
      expect(displayConditionLabel("above", language)).toBe("Above");
      expect(displayMeasureLabel(moved, language)).toBe("Move");
      expect(displayTriggerLabel(moved, language)).toBe("Up");
      expect(displayAlertTitle(alert(), language)).toBe("AAPL:NASDAQ above 200.00");
    }
    expect(displayAlertDescription(moved, "zh-CN")).toBe("AAPL:NASDAQ 上涨 5.00%（相对前收盘）");
    expect(displayAlertDescription(alert({ metric: { kind: "pe" } }), "zh-CN")).toBe("AAPL 市盈率（TTM） 高于 200");
    expect(displayAlertTitle(alert(), "zh-CN")).toBe("AAPL:NASDAQ 高于 200.00");
  });

  test("sessions, targets, distances, prices and quote labels translate only zh-CN", () => {
    expect(displayAlertSessionLabel(alert(), false, "zh-CN")).toBe("常规及延长时段");
    expect(displayAlertSessionLabel(alert({ regularHoursOnly: true }), true, "zh-CN")).toBe("仅常规");
    expect(displayAlertSessionLabel(alert({ symbol: "EURUSD=X" }), false, "zh-CN")).toBe("外汇交易周（含未标注成交）");
    expect(displayAlertSessionLabel(alert({ symbol: "EURUSD=X", regularHoursOnly: true }), true, "zh-CN")).toBe("外汇常规");
    expect(displayAlertTargetPrice(alert({ metric: { kind: "ma_cross", period: 50, slowPeriod: 200, direction: "above" } }), 20, "zh-CN")).toBe("200 日均线");
    expect(displayAlertTargetPrice(alert({ metric: { kind: "rrg", quadrant: "lagging", benchmark: "SPY" } }), 20, "zh-CN")).toBe("落后");
    expect(displayAlertDistance(alert({ lastCheckedPrice: 180, targetPrice: 200 }), "zh-CN")).toBe("+11.1%");
    expect(displayAlertDistance(alert({ lastCheckedPrice: 180, targetPrice: 200 }), "en")).toBe("+11.1%");
    expect(displayAlertAwaitingText(alert({ metric: { kind: "rsi", period: 14 } }), "zh-CN")).toBe("等待日收盘");
    expect(displayAlertAwaitingText(alert({ metric: { kind: "rsi", period: 14 } }), "en")).toBe("Awaiting daily close");
  });

  test("current price and quote detail recognize statuses, RRG, sessions and feed words", () => {
    const rrg = alert({
      metric: { kind: "rrg", quadrant: "weakening", benchmark: "SPY" },
      condition: "crosses",
      targetPrice: 0,
      lastCheckedPrice: 101,
      lastCheckedTarget: 99,
    });
    expect(displayCurrentPrice(rrg, 20, {}, "zh-CN")).toBe("走弱");
    expect(displayCurrentPrice(rrg, 20, {}, "es")).toBe("Weakening");
    const noQuote = alert({ lastCheckError: "The quote for AAPL is stale." });
    expect(displayCurrentPrice(noQuote, 20, {}, "zh-CN")).toBe("无报价");
    expect(displayCurrentPrice(noQuote, 20, {}, "en")).toBe("No quote");
    const post = alert({
      lastCheckedPrice: 151,
      lastQuoteUpdatedAt: Date.UTC(2026, 10, 20, 20, 0, 59),
      lastQuoteSource: "delayed",
      lastQuoteSession: "POST",
    });
    expect(displayQuoteChecked(post, "zh-CN")).toMatch(/盘后$/);
    expect(displayQuoteAsOfText(post, "zh-CN")).toBe("2026-11-20T20:00:59Z · 盘后 · 延迟");
    const daily = alert({ metric: { kind: "rsi", period: 14 }, lastDailyClose: "2026-11-20" });
    expect(displayQuoteChecked(daily, "zh-CN")).toBe("11月20日 收盘");
    expect(displayQuoteAsOfText(daily, "zh-CN")).toBe("2026-11-20 日收盘");
    expect(displayQuoteChecked(alert({ lastCheckError: "stale" }), "zh-CN")).toBe("行情过期");
    expect(displayRelativeTime(Date.now() - 120_000, "zh-CN")).toBe("2 分钟前");
    expect(displayFxRateBasis({ currency: "ARS", kind: "official wholesale" }, "zh-CN")).toBe("官方批发汇率");
  });

  test("history and research rule states keep values and dates while translating UI words", () => {
    expect(displayAlertKindLabel("ma_cross", "zh-CN")).toBe("均线交叉");
    expect(displayAlertKindLabel("options_flow", "zh-CN")).toBe("期权流");
    expect(displayAlertKindLabel("catalyst", "zh-CN")).toBe("催化事件");
    expect(displayAlertKindLabel("move", "en")).toBe("Move");
    expect(displayViaLabel("both", "zh-CN")).toBe("本应用与 Gloom 云");
    expect(displayViaLabel("cloud", "en")).toBe("Gloom Cloud");
    expect(displayRuleState("Needs Pro", "zh-CN")).toBe("需要 Pro");
    expect(displayRuleState("Active", "en")).toBe("Active");
    expect(displayRuleStateText({ ruleId: "r", asOf: "2026-09-21T13:30:00Z", conditionMet: true,
      value: 1.84, unit: "x prior 20-session volume", percentile: 97, samples: 20, warning: null,
      checkedAt: "2026-09-21T13:30:00Z" }, "zh-CN")).toBe("1.84 倍前 20 个交易日均量 · 97 百分位 · 2026-09-21");
    expect(displayRuleStateText({ ruleId: "r", asOf: "2026-09-21T13:30:00Z", conditionMet: true,
      value: 1500000, unit: "USD", percentile: null, samples: 1, warning: null,
      checkedAt: "2026-09-21T13:30:00Z" }, "zh-CN")).toMatch(/^最近一笔 \$1\.5M 成交 · 2026-09-21 /);
    expect(displayRuleStateText(undefined, "zh-CN")).toBe("—");
    const iv = researchRule("iv_level", { symbol: "AAPL", exchange: "US", metric: "atm", direction: "above", threshold: 50 });
    expect(displayIvLevelCheckText(iv, { checkedAt: 1, value: 52.31, quoteAt: "2026-11-20T04:00:00Z", source: "15 min delayed" }, "zh-CN"))
      .toContain("52.31% · 报价");
    expect(displayIvLevelCheckText(iv, { checkedAt: 1, value: 52.31, quoteAt: "2026-11-20T04:00:00Z", source: "15 min delayed" }, "zh-CN"))
      .toContain("15 分钟延迟");
  });

  test("research event descriptions and Pro copy stay raw for other languages", () => {
    const flow = researchRule("options_flow", {
      symbol: "AAPL", exchange: "US", direction: "calls", threshold: 1_500_000, print: "sweep",
    });
    expect(displayAlertKindLabel("options_flow", "zh-CN")).toBe("期权流");
    expect(displayAlertRowStatus(alert({ status: "triggered" }), "zh-CN")).toBe("已触发");
    expect(displayAlertRowStatus(alert({ metric: { kind: "pe" }, lastCheckError: "unavailable" }), "zh-CN")).toBe("受阻");
    expect(displayAlertRowStatus(alert(), "en")).toBe("Active");
    expect(displayScheduledTriggerText({ leadDays: 2, trigger: "date", prints: true }, "zh-CN")).toBe("提前 2 天，并在数据发布时");
    expect(displayScheduledTriggerText({ leadDays: 2, trigger: "date", prints: true }, "en")).toBe("2 days before and when it prints");
    const target = displayAlertDescription(alert({ metric: { kind: "rrg", quadrant: "leading", benchmark: "SPY" } }), "zh-CN");
    expect(target).toContain("进入 领先");
    for (const language of LANGS) {
      expect(displayAlertRowStatus(alert(), language)).toBe("Active");
      expect(displayAlertKindLabel("options_flow", language)).toBe("Options flow");
    }
    expect(flow.value).toContain('"threshold":1500000');
  });

  test("form error display localizes client errors but preserves unknown provider text", () => {
    expect(displayAlertError('The quote for "AAPL" is stale.', "zh-CN")).toBe("AAPL 的行情已过期。");
    expect(displayAlertError('No quote found for "AAPL".', "zh-CN")).toBe("未找到 AAPL 的报价。");
    expect(displayAlertError("A move is a percent from the previous close, above 0 and up to 100, not \"abc\".", "zh-CN"))
      .toBe("涨跌幅是相对前收盘的百分比，范围大于 0 且不超过 100，不支持“abc”。");
    expect(displayAlertError('An ATM IV level is in %, not vol points ("5 pts").', "zh-CN"))
      .toBe("ATM IV 水平以 % 为单位，不能使用波动率点（“5 pts”）。");
    expect(displayAlertError("Name the benchmark of an RRG alert after it: alerts add AAPL rrg leading --benchmark SPY.", "zh-CN"))
      .toBe("请在 RRG 提醒名称后指定基准：alerts add AAPL rrg leading --benchmark SPY。");
    expect(displayAlertError("AAPL is quoted in USD, not EUR. Set the target in USD.", "zh-CN"))
      .toBe("AAPL 以 USD 报价，不是 EUR。请以 USD 设置目标价。");
    expect(displayAlertError("A target of $1000 is more than 10 times AAPL's last price of $100. Check the price and the symbol.", "zh-CN"))
      .toBe("目标价 $1000 超过 AAPL 最新价 $100 的 10 倍。请检查价格和代码。");
    expect(displayAlertError("provider said: rate limited", "zh-CN")).toBe("provider said: rate limited");
    expect(displayAlertError("AAPL: Trailing P/E is unavailable or not meaningful.", "zh-CN"))
      .toBe("AAPL: 当前无法提供有意义的滚动市盈率。");
    expect(displayAlertError("AAPL: Daily history contains an invalid or duplicate bar.", "zh-CN"))
      .toBe("AAPL: 日线历史含无效或重复数据。");
    expect(displayAlertError("AAPL: provider said: rate limited", "zh-CN"))
      .toBe("AAPL: provider said: rate limited");
    expect(displayAlertError('The quote for "AAPL" is stale.', "es")).toBe('The quote for "AAPL" is stale.');
  });
});
