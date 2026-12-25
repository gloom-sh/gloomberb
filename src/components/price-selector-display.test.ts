import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../i18n";
import type { Quote } from "../types/financials";
import { priceSelectorContext, priceSelectorPresetLabel, priceSelectorText } from "./price-selector-display";

function quote(overrides: Partial<Quote> = {}): Quote {
  return {
    symbol: "AAPL",
    price: 123.45,
    bid: 123.4,
    ask: 123.5,
    bidSize: 100,
    askSize: 200,
    currency: "USD",
    change: 1,
    changePercent: 1,
    dataSource: "live",
    lastUpdated: Date.UTC(2026, 10, 20, 20, 0),
    exchangeName: "NASDAQ",
    marketState: "REGULAR",
    ...overrides,
  } as Quote;
}

describe("price selector display", () => {
  test("quote context localizes fixed labels while preserving price, size and book values", () => {
    expect(priceSelectorContext(undefined, "EQUITY", "zh-CN")).toBe("无可用报价数据");
    expect(priceSelectorContext(undefined, "EQUITY", "en")).toBe("No quote data available");
    const shown = priceSelectorContext(quote(), "EQUITY", "zh-CN");
    expect(shown).toContain("最新 123.45");
    expect(shown).toContain("买价 123.4 × 100");
    expect(shown).toContain("卖价 123.5 × 200");
    expect(shown).toContain("价差 0.1");
    expect(shown).toContain("盘口 无时间 · 实时");
    expect(shown).not.toContain("Last ");
    expect(shown).not.toContain("Bid ");
    expect(shown).not.toContain("Ask ");
    expect(shown).not.toContain("Spd ");
    expect(shown).not.toContain("Book ");
    const english = priceSelectorContext(quote(), "EQUITY", "en");
    expect(english).toBe("Last 123.45 · Bid 123.4 × 100 · Ask 123.5 × 200 · Spd 0.1 · Book not dated · real-time");
    for (const language of ["zh-TW", "es", "ja", "ko"] as const) {
      expect(priceSelectorContext(quote(), "EQUITY", language)).toBe(english);
    }
  });

  test("preset and direct labels translate only for zh-CN", () => {
    expect(priceSelectorPresetLabel("Bid", "zh-CN")).toBe("买价");
    expect(priceSelectorPresetLabel("Ask", "zh-CN")).toBe("卖价");
    expect(priceSelectorPresetLabel("Last", "zh-CN")).toBe("最新价");
    expect(priceSelectorPresetLabel("Prev Close", "zh-CN")).toBe("前收盘");
    expect(priceSelectorPresetLabel("Last", "en")).toBe("Last");
    expect(priceSelectorPresetLabel("Last", "es")).toBe("Last");
    expect(priceSelectorText("Custom:", "zh-CN")).toBe("自定义：");
    expect(priceSelectorText("Custom:", "ja")).toBe("Custom:");
  });

  test("missing bid/ask and fixed book words keep non-zh output unchanged", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const onlyLast = priceSelectorContext(quote({ bid: undefined, ask: undefined }), "EQUITY");
      expect(onlyLast).toBe("最新 123.45");
      const closed = priceSelectorContext(quote({ dataSource: "delayed", marketState: "CLOSED" }), "EQUITY");
      expect(closed).toContain("盘口 无时间 · 最近报价 · 延迟");
      expect(closed).not.toContain("last quote");
      setLanguage("en");
      expect(priceSelectorContext(quote({ dataSource: "delayed", marketState: "CLOSED" }), "EQUITY"))
        .toBe("Last 123.45 · Bid 123.4 × 100 · Ask 123.5 × 200 · Spd 0.1 · Book not dated · last quote · delayed");
    } finally {
      setLanguage(previous);
    }
  });
});
