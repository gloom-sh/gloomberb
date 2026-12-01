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
import { fundamentalsGridShowsConverted } from "../plugins/builtin/ticker-detail/overview/components";
import { buildOverviewStats } from "../plugins/builtin/ticker-detail/overview/model";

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
    toBase: (value) => value, marketCapExchangeRates: new Map([["HKD", 0.1285]]),
    fundamentals: { sharesOutstanding: 9_150_000_000 },
  });
  const hkd = stats("HKD");
  expect(hkd.find((field) => field.label === "Market Cap")).toMatchObject({ value: "4.58T HKD", detail: "587.89B USD", convertedDetail: true });
  for (const native of [false, true]) {
    // Wide enough for the cap and its dollars, the note is said; where the column drops the dollars, it is not.
    expect(fundamentalsGridShowsConverted(hkd, 80, native)).toBe(true);
    expect(fundamentalsGridShowsConverted(hkd, 30, native)).toBe(false);
    // A cap in the base currency has nothing converted to explain.
    expect(fundamentalsGridShowsConverted(stats("USD"), 80, native)).toBe(false);
  }
});
