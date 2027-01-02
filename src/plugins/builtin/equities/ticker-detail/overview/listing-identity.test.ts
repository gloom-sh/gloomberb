import { describe, expect, test } from "bun:test";
import { collectionNames } from "../../../../../tickers/collection-names";
import { createTestQuote } from "../../../../../test-support/data-provider";
import { createTestTicker } from "../../../../../test-support/ticker";
import { listingIdentity, savedListingLabel } from "./listing-identity";

describe("detail listing identity", () => {
  test("verified Chinese names lead the heading while the listing metadata stays attached", async () => {
    const resolve = (await collectionNames("zh-CN", true, true))!;
    const cases = [
      {
        ticker: createTestTicker("600519:SSE", "Kweichow Moutai Co., Ltd.", { exchange: "SSE", currency: "CNY", assetCategory: "EQUITY" }),
        quote: createTestQuote({ symbol: "600519", exchangeName: "SSE", currency: "CNY", instrumentType: "EQUITY", name: "Kweichow Moutai Co., Ltd." }),
        name: "贵州茅台", original: "Kweichow Moutai Co., Ltd.", code: "600519:SSE", exchange: "SSE", currency: "CNY",
      },
      {
        ticker: createTestTicker("159919:SZSE", "Harvest CSI 300 Index ETF", { exchange: "SZSE", currency: "CNY", assetCategory: "ETF" }),
        quote: createTestQuote({ symbol: "159919", exchangeName: "SZSE", currency: "CNY", instrumentType: "ETF", name: "Harvest CSI 300 Index ETF" }),
        name: "沪深300ETF嘉实", original: "Harvest CSI 300 Index ETF", code: "159919:SZSE", exchange: "SZSE", currency: "CNY",
      },
      {
        ticker: createTestTicker("3988:HKEX", "Bank of China Limited", { exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY" }),
        quote: createTestQuote({ symbol: "3988", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY", name: "Bank of China Limited" }),
        name: "中国银行", original: "Bank of China Limited", code: "3988:HKEX", exchange: "HKEX", currency: "HKD",
      },
      {
        ticker: createTestTicker("0700:HKEX", "Tencent Holdings Limited", { exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY" }),
        quote: createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY", name: "Tencent Holdings Limited" }),
        name: "腾讯控股", original: "Tencent Holdings Limited", code: "0700:HKEX", exchange: "HKEX", currency: "HKD",
      },
      {
        ticker: createTestTicker("80700:HKEX", "Tencent Holdings Limited", { exchange: "HKEX", currency: "CNY", assetCategory: "EQUITY" }),
        quote: createTestQuote({ symbol: "80700", exchangeName: "HKEX", currency: "CNY", instrumentType: "EQUITY", name: "Tencent Holdings Limited" }),
        name: "腾讯控股-R", original: "Tencent Holdings Limited", code: "80700:HKEX", exchange: "HKEX", currency: "CNY",
      },
    ];
    for (const item of cases) {
      const directoryName = resolve(item.ticker, item.quote);
      expect(directoryName, item.code).toBe(item.name);
      expect(listingIdentity(item.ticker, item.quote, { directoryName, venue: item.exchange })).toEqual({
        name: item.name,
        originalName: item.original,
        localized: true,
        code: item.code,
        exchange: item.exchange,
        currency: item.currency,
      });
    }
  });

  test("a delayed or rejected directory name and identity conflicts fall back to the original name", async () => {
    const resolve = (await collectionNames("zh-CN", true, true))!;
    const ticker = createTestTicker("600519:SSE", "Kweichow Moutai Co., Ltd.", { exchange: "SSE", currency: "CNY", assetCategory: "EQUITY" });
    const goodQuote = createTestQuote({ symbol: "600519", exchangeName: "SSE", currency: "CNY", instrumentType: "EQUITY", name: "Kweichow Moutai Co., Ltd." });

    // Before the lazy directory arrives, the detail does not wait: it shows the quote's own name.
    expect(listingIdentity(ticker, goodQuote).name).toBe("Kweichow Moutai Co., Ltd.");
    expect(listingIdentity(ticker, goodQuote).localized).toBe(false);

    // A quote that disagrees with the saved listing on market, currency or type cannot borrow its Chinese name.
    const conflicts = [
      { quote: { symbol: "600519", exchangeName: "HKEX", currency: "CNY", instrumentType: "EQUITY" }, expectedOriginal: "Kweichow Moutai Co., Ltd.", venue: "HKEX" },
      { quote: { symbol: "600519", exchangeName: "SSE", currency: "HKD", instrumentType: "EQUITY" }, expectedOriginal: "Conflicting listing", venue: "SSE" },
      { quote: { symbol: "600519", exchangeName: "SSE", currency: "CNY", instrumentType: "INDEX" }, expectedOriginal: "Conflicting listing", venue: "SSE" },
    ];
    for (const { quote: quoteFields, expectedOriginal, venue } of conflicts) {
      const quote = createTestQuote({ name: "Conflicting listing", ...quoteFields });
      const directoryName = resolve(ticker, quote);
      expect(directoryName).toBeUndefined();
      const identity = listingIdentity(ticker, quote, { directoryName, venue });
      expect(identity.localized).toBe(false);
      expect(identity.name).toBe(expectedOriginal);
      expect(identity.code).toBe("600519:SSE");
      expect(identity.exchange).toBe(venue);
      expect(identity.currency).toBe(quoteFields.currency);
    }

    // A ticker saved without a quote still names its original listing and never invents a directory match.
    const savedOnly = createTestTicker("600519:SSE", "Saved Moutai Name", { exchange: "SSE", currency: "CNY" });
    expect(listingIdentity(savedOnly, undefined)).toMatchObject({
      name: "Saved Moutai Name", originalName: "Saved Moutai Name", localized: false, code: "600519:SSE", exchange: "SSE", currency: "CNY",
    });
  });
});

test("detail keeps the saved label separate from the pane binding and current listing name", () => {
  const saved = createTestTicker("600519:XSHG", "我的研究股", { exchange: "SSE", currency: "CNY", assetCategory: "EQUITY" });
  const pane = createTestTicker("600519:XSHG", "Kweichow Moutai", { exchange: "SSE", currency: "CNY", assetCategory: "STK" });
  const quote = createTestQuote({ providerId: "cloud", symbol: "600519", exchangeName: "SSE", currency: "CNY", instrumentType: "EQUITY", name: "Kweichow Moutai" });
  const label = (changes = {}) => savedListingLabel(saved, pane, { ...quote, ...changes }, "贵州茅台");
  expect(label()).toBe("我的研究股");
  expect(label({ name: "我的研究股" })).toBeUndefined();
  expect(label({ name: "我的研究股", providerId: "  " })).toBe("我的研究股");
  for (const changes of [{ symbol: "600036" }, { exchangeName: "SZSE" }, { currency: "USD" }, { instrumentType: "INDEX" }]) {
    expect(label(changes)).toBeUndefined();
  }
  expect(savedListingLabel(saved, pane, undefined, "贵州茅台")).toBe("我的研究股");
  expect(savedListingLabel(saved, pane, quote, undefined)).toBeUndefined();
  expect(saved.metadata.name).toBe("我的研究股");
});

test("saved names stay on the correct Hong Kong counter and never relabel a broker contract", () => {
  const counter = createTestTicker("80700:XHKG", "Research RMB", { exchange: "HKEX", currency: "CNH", assetCategory: "EQUITY" });
  const hkd = createTestTicker("0700:HKEX", "Other", { exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY" });
  const quote = createTestQuote({ providerId: "cloud", symbol: "80700", exchangeName: "HKEX", currency: "CNY", instrumentType: "EQUITY" });
  const label = () => savedListingLabel(counter, counter, quote, "腾讯控股-R");
  expect(label()).toBe("Research RMB");
  expect(savedListingLabel(counter, hkd, quote, "腾讯控股")).toBeUndefined();
  expect(savedListingLabel(counter, counter, { ...quote, currency: "HKD" }, "腾讯控股-R")).toBeUndefined();
  counter.metadata.isin = "US0378331005";
  expect(label()).toBeUndefined();
  delete counter.metadata.isin;
  counter.metadata.broker_contracts = [{ brokerId: "example" } as NonNullable<typeof counter.metadata.broker_contracts>[number]];
  expect(label()).toBeUndefined();
});
