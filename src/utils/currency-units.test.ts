import { describe, expect, test } from "bun:test";
import {
  currencyCodeLabel,
  currencyUnitLabel,
  fxRateCurrencies,
  hasLikelyQuoteUnitMismatch,
  minorUnitSign,
  resolveCurrencyUnit,
  resolveExchangeSubUnitCurrencyUnit,
  resolvePriceHistoryCurrencyUnit,
} from "./currency-units";
import { createTestQuote } from "../test-support/data-provider";
import { createPositionColumns, fundamentalsCurrencyGridColumns, shownFundamentalsConversions } from "../plugins/builtin/equities/ticker-detail/overview/components";
import { buildOverviewStats } from "../plugins/builtin/equities/ticker-detail/overview/model";

describe("currency unit helpers", () => {
  test("names a minor unit's sign and shows US cents as US¢, a major currency as its code", () => {
    expect([minorUnitSign("USX"), minorUnitSign("GBp"), minorUnitSign("GBX"), minorUnitSign("ZAc")]).toEqual(["¢", "p", "p", "c"]);
    // GBP is pounds, not pence; agorot have no sign in common use.
    expect([minorUnitSign("GBP"), minorUnitSign("USD"), minorUnitSign("ILA"), minorUnitSign(null)]).toEqual([null, null, null, null]);
    expect([currencyCodeLabel("USX"), currencyCodeLabel("GBp"), currencyCodeLabel("USD")]).toEqual(["US¢", "GBp", "USD"]);
    expect(currencyUnitLabel("USX", { ofMajor: true })).toBe("US¢ (US cents, 1/100 USD)");
  });

  test("normalizes known sub-unit currencies to their main currency", () => {
    expect(resolveCurrencyUnit("GBp")).toEqual({ currency: "GBP", divisor: 100 });
    expect(resolveCurrencyUnit("GBP")).toEqual({ currency: "GBP", divisor: 1 });
  });

  test("normalizes known sub-unit history exchanges reported as main currency", () => {
    expect(resolvePriceHistoryCurrencyUnit("GBP", "LSE")).toEqual({ currency: "GBP", divisor: 100 });
    expect(resolvePriceHistoryCurrencyUnit("USD", "LSE")).toEqual({ currency: "GBP", divisor: 100 });
    expect(resolvePriceHistoryCurrencyUnit("GBP", "NASDAQ")).toEqual({ currency: "GBP", divisor: 1 });
  });

  test("finds sub-unit exchange rules across multiple exchange candidates", () => {
    expect(resolveExchangeSubUnitCurrencyUnit("GBP", ["SMART", "LSE"])).toEqual({
      currency: "GBP",
      divisor: 100,
    });
    expect(resolveExchangeSubUnitCurrencyUnit("USD", ["SMART", "LSE"])).toEqual({
      currency: "USD",
      divisor: 1,
    });
  });

  test("detects sub-unit quotes that match the same main-currency price", () => {
    expect(hasLikelyQuoteUnitMismatch(
      { price: 23.1, currency: "GBp" },
      { price: 0.231, currency: "GBP" },
    )).toBe(true);
  });

  test("detects classic same-currency 100x mismatches", () => {
    expect(hasLikelyQuoteUnitMismatch(
      { price: 24.5, currency: "GBP" },
      { price: 0.245, currency: "GBP" },
    )).toBe(true);
  });

  test("detects likely 1000x mismatches for three-decimal currencies", () => {
    expect(hasLikelyQuoteUnitMismatch(
      { price: 721, currency: "KWD" },
      { price: 0.721, currency: "KWD" },
    )).toBe(true);
  });

  test("does not flag similar quotes that already use the same unit", () => {
    expect(hasLikelyQuoteUnitMismatch(
      { price: 0.231, currency: "GBP" },
      { price: 0.245, currency: "GBP" },
    )).toBe(false);
  });

  test("does not assume 1000x mismatches for ordinary two-decimal currencies", () => {
    expect(hasLikelyQuoteUnitMismatch(
      { price: 231, currency: "USD" },
      { price: 0.231, currency: "USD" },
    )).toBe(false);
  });
});

test("the rates converting a minor unit include its major currency's, which GBX and ILA have none without", () => {
  expect(fxRateCurrencies(["GBX", "ZAc", "ILA", "GBp", "usd", "USX", " ", null, undefined])).toEqual(["GBP", "GBX", "ILA", "ILS", "USD", "USX", "ZAC", "ZAR"]);
});

// DES said the rate a cap was converted at under a pane too narrow to show the converted cap beside it.
test("DES says the rate a base-currency figure was converted at only where its grid shows that figure", () => {
  const stats = (currency: string) => buildOverviewStats({
    quote: createTestQuote({ symbol: "0700.HK", price: 500, currency, marketCap: 4_575_000_000_000 }), quoteCurrency: currency, baseCurrency: "USD",
    toBase: (value) => value, valuationFxRates: new Map([["HKD", { rate: 0.1285, asOf: Date.parse("2026-12-04T15:15:00Z") }]]),
    fundamentals: { sharesOutstanding: 9_150_000_000 },
  });
  const hkd = stats("HKD");
  expect(hkd.find((field) => field.label === "Market Cap")).toMatchObject({ value: "4.58T HKD", detail: "587.89B USD",
    conversion: { nativeValue: 4_575_000_000_000, nativeCurrency: "HKD", value: 587_887_500_000, currency: "USD", fxRate: 0.1285, fxTime: "2026-12-04T15:15:00.000Z" } });
  for (const native of [false, true]) {
    // Wide enough for the cap and its dollars, the note is said; where the column drops the dollars, it is not.
    const columns = fundamentalsCurrencyGridColumns(hkd, 95, native);
    expect(shownFundamentalsConversions(hkd, 95, native, columns)).toHaveLength(1);
    expect(shownFundamentalsConversions(hkd, 30, native)).toHaveLength(0);
    // A cap in the base currency has nothing converted to explain.
    expect(shownFundamentalsConversions(stats("USD"), 80, native)).toHaveLength(0);
  }
});

// `shot DES DANGCEM:NGX` cut Qty to `45,000…` and squeezed NGN1,250.00 to NGN1250.0 beside half a pane of account column.
test("DES positions read their quantity and prices whole, as the header prints a price, wherever the pane has room", () => {
  const row = {
    account: "FO-Macro", qty: "45,000 sh", avg: "NGN1,250.00", mark: "NGN1,323.00", compact: { avg: "NGN1250.0", mark: "NGN1323.0" },
    cost: "$41,817.29", value: "$43,872.51", pnl: "+$2,055.22", ret: "+4.91%", pnlValue: 2055.22, pnlBasis: "quote-and-cost" as const,
  };
  const widths = (width: number) => {
    const { columns, compact } = createPositionColumns(width, [row]);
    return { compact, ...Object.fromEntries(columns.map((column) => [column.key, column.width])) };
  };
  expect(widths(160)).toMatchObject({ compact: false, account: 81, qty: 9, avg: 11, mark: 11 });
  // Too narrow for them whole beside the account's least: the fixed widths, the prices fitted to them.
  expect(widths(84)).toMatchObject({ compact: true, account: 10, qty: 8, avg: 9, mark: 9 });
});
