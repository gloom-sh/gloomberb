import { describe, expect, test } from "bun:test";
import {
  canonicalExchange,
  canonicalTickerKey,
  CANONICAL_EXCHANGE_ALIASES,
  displayListingKeys,
  displayTickerKey,
  EXCHANGE_TIME_ZONES,
  exchangeLabel,
  listingKeySpellings,
  parseListingKey,
  parsePublicTickerKey,
  publicTickerKey,
  resolveExchangeTimeZone,
} from "./exchanges";
import { futuresListingVenue } from "./futures-generic";
import { readableError } from "./reason-codes";

describe("exchange metadata", () => {
  test("has a valid timezone for every canonical exchange", () => {
    // The currency venue keeps no session clock here: Gloom Cloud judges how current a pair is.
    // Futures venues neither: their trading days open by venue and root (trading-sessions).
    const canonicalExchanges = [...new Set(Object.values(CANONICAL_EXCHANGE_ALIASES))]
      .filter((exchange) => exchange !== "CCY" && !futuresListingVenue("", exchange)).sort();
    const missing = canonicalExchanges.filter((exchange) => !EXCHANGE_TIME_ZONES[exchange]);

    expect(missing).toEqual([]);
    for (const exchange of canonicalExchanges) {
      expect(() => new Intl.DateTimeFormat("en-US", {
        timeZone: EXCHANGE_TIME_ZONES[exchange],
      })).not.toThrow();
    }
  });

  test("normalizes broker venue aliases used by portfolio rows", () => {
    expect(canonicalExchange("LSEETF")).toBe("LSE");
    expect(canonicalExchange("TSE")).toBe("TSX");
    expect(canonicalExchange("AEB")).toBe("AMS");
    expect(canonicalExchange("EURONEXT")).toBe("AMS");
    expect(resolveExchangeTimeZone("LSEETF")).toBe("Europe/London");
    expect(resolveExchangeTimeZone("TSE")).toBe("America/Toronto");
    expect(resolveExchangeTimeZone("AEB")).toBe("Europe/Amsterdam");
  });

  test("a US index's feed code is labelled by its market, never shown as a venue", () => {
    for (const feed of ["SNP", "snp", "DJI", "NASDAQ GIDS", "CHICAGO OPTIONS", "CXI"]) expect(exchangeLabel(feed), feed).toBe("US");
    expect(exchangeLabel("SGX")).toBe("Singapore Exchange (SGX)");
  });

  test("round-trips public exchange-qualified ticker keys", () => {
    expect(publicTickerKey("3hnx", "LSE")).toBe("3HNX:XLON");
    expect(parsePublicTickerKey("3hnx:xlon")).toEqual({ symbol: "3HNX", exchange: "LSE" });
  });
});


test("listing keys remain idempotent across persisted, public, and canonical forms", () => {
  for (const exchange of ["LSE", "NASDAQ", "HKEX", "TSXV", "CSE", "XETRA"]) {
    const publicKey = publicTickerKey("VOD", exchange);
    const canonicalKey = canonicalTickerKey("VOD", exchange);
    expect(publicTickerKey(publicKey, exchange)).toBe(publicKey);
    expect(publicTickerKey(canonicalKey)).toBe(publicKey);
    expect(canonicalTickerKey(publicKey, exchange)).toBe(canonicalKey);
    expect(canonicalTickerKey(canonicalKey)).toBe(canonicalKey);
    expect(parsePublicTickerKey(publicKey)).toEqual({ symbol: "VOD", exchange: canonicalExchange(exchange) });
  }
  // A saved UK listing cannot switch back to a remembered US listing.
  expect(publicTickerKey("VOD:XLON", "NASDAQ")).toBe("VOD:XLON");
  expect(canonicalTickerKey("VOD:XLON", "NASDAQ")).toBe("VOD:LSE");
  expect(publicTickerKey("BRK.B")).toBe("BRK.B");
});

test("one listing's keys are every way it can be spelled, and none of another's", () => {
  for (const [symbol, venue, keys] of [
    ["600519", "SSE", ["600519", "600519:XSHG", "600519:SSE", "600519:SHA", "600519:SHH", "600519.SS"]],
    ["0700", "HKEX", ["0700", "0700:XHKG", "0700:HKEX", "0700:SEHK", "0700.HK", "700.HK"]],
    ["VOD", "LSE", ["VOD", "VOD:XLON", "VOD:LSE", "VOD.L"]],
    ["SAP", "XETRA", ["SAP", "SAP:XETR", "SAP:XETRA", "SAP:IBIS", "SAP.DE"]],
    // Any US venue: they share one namespace.
    ["MSFT", "NASDAQ", ["MSFT", "MSFT:XNAS", "MSFT:NASDAQ", "MSFT:XNYS"]],
    ["7203", "JPX", ["7203", "7203:TSE", "7203:JPX", "7203.T"]],
  ] as const) {
    const spellings = listingKeySpellings(symbol, venue);
    expect(keys.filter((key) => !spellings.includes(key))).toEqual([]);
    expect(new Set(spellings).size).toBe(spellings.length);
  }
  expect(listingKeySpellings("0700", "HKEX").filter((key) => key.includes("80700"))).toEqual([]);
  expect(listingKeySpellings("VOD", "LSE").some((key) => /XNAS|NASDAQ|XETR/.test(key))).toBe(false);
});

test("the venue beside a key settles a code several venues share, and never overrides a key's own", () => {
  expect(parseListingKey("7203:TSE", "JPX")).toEqual({ symbol: "7203", exchange: "JPX" });
  expect(parseListingKey("7203:TSE")).toEqual({ symbol: "7203", exchange: "TSX" });
  expect(parseListingKey("RY:TSE", "TSX")).toEqual({ symbol: "RY", exchange: "TSX" });
  expect(parseListingKey("VOD:LSE", "NASDAQ")).toEqual({ symbol: "VOD", exchange: "LSE" });
  expect(parseListingKey("VOD", "LSE")).toEqual({ symbol: "VOD", exchange: "LSE" });
  expect(canonicalTickerKey("7203:TSE", "JPX")).toBe("7203:JPX");
});

test("repeated exchange suffixes are repaired before provider and snapshot lookup", () => {
  expect(parsePublicTickerKey("VOD:XLON:XLON")).toEqual({ symbol: "VOD", exchange: "LSE" });
  expect(publicTickerKey("VOD:LSE:XLON", "LSE")).toBe("VOD:XLON");
  expect(canonicalTickerKey("VOD:XLON:LSE")).toBe("VOD:LSE");
});

// OMON 0700:HKEX said "Options are not available for 0700:XHKG", where everything else named 0700:HKEX.
test("text names a listing stored under its venue's MIC as it is typed, and leaves anything else as written", () => {
  expect(displayListingKeys("Options are not available for 0700:XHKG.")).toBe("Options are not available for 0700:HKEX.");
  expect(displayListingKeys("0700:XHKG · XYZ:XNYS · BRK.B:XNYS · ^FTSE:XLON")).toBe("0700:HKEX · XYZ:NYSE · BRK.B:NYSE · ^FTSE:LSE");
  // Not a stored key: a series, a coin's venue, a time, a venue code already, a MIC inside a word.
  for (const text of ["FRED:DFII10", "USDT-USD:CCC", "at 12:30 UTC", "0700:HKEX", "AAPL:XNASX", "X:XHKGQ"]) {
    expect(displayListingKeys(text)).toBe(text);
  }
  expect(readableError("No quote for 0700:XHKG")).toBe("No quote for 0700:HKEX");
  // Caret indices display plainly without an exchange suffix, and US index publisher feeds stay bare in public keys.
  expect(displayTickerKey("^GDAXI:XETRA")).toBe("^GDAXI");
  expect(displayTickerKey("^GSPC:SNP")).toBe("^GSPC");
  expect(displayTickerKey("VOW3:XETR")).toBe("VOW3:XETRA");
  expect(publicTickerKey("^VIX", "CBOE INDICES")).toBe("^VIX");
  expect(publicTickerKey("^GSPC", "SNP")).toBe("^GSPC");
  expect(publicTickerKey("^FTSE", "LSE")).toBe("^FTSE:XLON");
});
