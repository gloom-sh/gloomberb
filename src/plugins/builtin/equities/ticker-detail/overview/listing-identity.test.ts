import { describe, expect, test } from "bun:test";
import { collectionNames } from "../../../../../tickers/collection-names";
import { createTestQuote } from "../../../../../test-support/data-provider";
import { createTestTicker } from "../../../../../test-support/ticker";
import { listingIdentity } from "./listing-identity";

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
