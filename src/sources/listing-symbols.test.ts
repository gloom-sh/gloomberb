import { describe, expect, test } from "bun:test";
import {
  getListingSymbol,
  getListingSymbolsToTry,
  listingSuffixConflictsWithExchange,
  listingSuffixExchange,
  listingSuffixVenue,
  resolvedListingKey,
  tickerHasListingSuffix,
} from "./listing-symbols";
import { publicListingTarget } from "./listing-target";

describe("Listing symbol aliases", () => {
  test("multiple spellings of a single market still identify a listing by suffix", () => {
    for (const [symbol, suffix, alias, exchange] of [
      ["1155", ".KL", "MYX", "BURSAMY"], ["PTT", ".BK", "BKK", "SET"],
      ["REP", ".MC", "BM", "MCE"], ["BBCA", ".JK", "IDX", "JAKARTA"],
    ] as const) {
      expect(listingSuffixVenue(symbol + suffix)).toEqual({ symbol, exchange });
      expect(resolvedListingKey(symbol + suffix, alias)).toBe(`${symbol}:${exchange}`);
      expect(resolvedListingKey(symbol + suffix, exchange)).toBe(`${symbol}:${exchange}`);
    }
    // Lima and Lisbon are distinct markets in the suffix table.
    expect(listingSuffixVenue("ABC.LS")).toBeNull();
  });

  test("Hanoi uses the local symbol and the Vietnamese suffix identifies Ho Chi Minh City", () => {
    expect(getListingSymbolsToTry("PVS", "XHNX", { exactExchange: true })).toEqual(["PVS"]);
    expect(getListingSymbolsToTry("FPT", "XSTC", { exactExchange: true })).toEqual(["FPT.VN"]);
    expect(listingSuffixVenue("FPT.VN")).toEqual({ symbol: "FPT", exchange: "HOSE" });
    expect(listingSuffixVenue("FPT.VN", "HNX")).toBeNull();
  });

  test("canonicalizes MIC aliases before applying exchange suffixes", () => {
    expect(getListingSymbol("VOD", "XLON")).toBe("VOD.L");
    expect(getListingSymbol("VOD:XLON", "LSE")).toBe("VOD.L");
    expect(getListingSymbolsToTry("AAPL:BYMA", "BYMA")).toEqual(["AAPL.BA"]);
    expect(getListingSymbolsToTry("0700", "XHKG")).toEqual(["0700.HK"]);
    // The exchange's own five digits name the same listing; a fifth digit of its own is another counter.
    for (const [code, listed] of [["700", "0700.HK"], ["00700", "0700.HK"], ["09988", "9988.HK"], ["00005", "0005.HK"], ["80700", "80700.HK"]]) {
      expect(getListingSymbolsToTry(code!, "XHKG", { exactExchange: true }), code).toEqual([listed!]);
    }
    expect(getListingSymbolsToTry("SHOP", "XTSE")).toEqual(["SHOP.TO"]);
    expect(getListingSymbolsToTry("3105", "TPEX")).toEqual(["3105.TWO", "3105.TW"]);
    expect(getListingSymbolsToTry("HY9H", "FWB2")).toEqual(["HY9H.F", "HY9H.DE"]);
    expect(getListingSymbol("ASML", "XAMS")).toBe("ASML.AS");
    expect(getListingSymbol("AIR", "XPAR")).toBe("AIR.PA");
    expect(getListingSymbol("ABI", "XBRU")).toBe("ABI.BR");
    expect(getListingSymbol("ENEL", "XMIL")).toBe("ENEL.MI");
    expect(getListingSymbol("NOKIA", "XHEL")).toBe("NOKIA.HE");
    expect(getListingSymbol("EQNR", "XOSL")).toBe("EQNR.OL");
  });

  test("a venue under its own canonical code takes its suffix, and the suffix names it back", () => {
    // Gloom Cloud names Vienna VIE, Madrid MCE, Mexico BMV and Sao Paulo B3; the table keyed them by other codes.
    for (const [symbol, venue, listed] of [["OMV", "VIE", "OMV.VI"], ["WALMEX", "BMV", "WALMEX.MX"], ["PETR4", "B3", "PETR4.SA"]]) {
      expect(getListingSymbol(symbol!, venue!)).toBe(listed!);
      expect(listingSuffixExchange(listed!)).toBe(venue!);
    }
    expect(getListingSymbol("REP", "MCE")).toBe("REP.MC");
  });

  test("a Prague listing takes .PR, never the Philippine .PS the PSE code once stood for", () => {
    for (const venue of ["PSE", "XPRA", "PRA"]) {
      expect(getListingSymbol("CEZ", venue), venue).toBe("CEZ.PR");
      expect(getListingSymbolsToTry("CEZ", venue), venue).toEqual(["CEZ.PR"]);
      expect(getListingSymbolsToTry("CEZ", venue, { exactExchange: true }), venue).toEqual(["CEZ.PR"]);
    }
    expect(listingSuffixVenue("CEZ.PR")).toEqual({ symbol: "CEZ", exchange: "PSE" });
    expect(listingSuffixConflictsWithExchange("CEZ.PR", "PSE")).toBe(false);
    // A Philippine symbol stays whole, naming no venue.
    expect(getListingSymbol("AC.PS", "")).toBe("AC.PS");
    expect(listingSuffixVenue("AC.PS")).toBeNull();
  });

  test("Pakistan Stock Exchange and Nigerian Exchange listings take .KA and .LG, and each suffix names its venue back", () => {
    expect(getListingSymbol("OGDC", "PSX")).toBe("OGDC.KA");
    expect(getListingSymbolsToTry("OGDC", "PSX", { exactExchange: true })).toEqual(["OGDC.KA"]);
    expect(listingSuffixVenue("OGDC.KA")).toEqual({ symbol: "OGDC", exchange: "PSX" });
    expect(listingSuffixVenue("LUCK.KA", "PSX")).toEqual({ symbol: "LUCK", exchange: "PSX" });
    expect(listingSuffixConflictsWithExchange("OGDC.KA", "PSX")).toBe(false);
    // A pasted DANGCEM.LG was "not a ticker" before: the suffix named no venue.
    expect(getListingSymbol("DANGCEM", "NGX")).toBe("DANGCEM.LG");
    expect(listingSuffixVenue("DANGCEM.LG")).toEqual({ symbol: "DANGCEM", exchange: "NGX" });
    expect(listingSuffixVenue("MTNN.LG", "XNSA")).toEqual({ symbol: "MTNN", exchange: "NGX" });
  });

  test("a TSX Venture listing takes .V now that VENTURE reads as TSXV, and .V names it back", () => {
    expect(getListingSymbol("FISH", "TSXV")).toBe("FISH.V");
    expect(getListingSymbol("TTS:XTSX", "TSXV")).toBe("TTS.V");
    expect(getListingSymbolsToTry("FISH", "TSXV", { exactExchange: true })).toEqual(["FISH.V"]);
    expect(listingSuffixExchange("FISH.V")).toBe("TSXV");
  });

  test("a vendor's suffix reads as its venue when a venue agrees, or alone when it is two letters or more; a one-letter suffix may be a US class", () => {
    expect(listingSuffixVenue("GARAN.IS")).toEqual({ symbol: "GARAN", exchange: "BIST" });
    expect(listingSuffixVenue("7203.T", "JPX")).toEqual({ symbol: "7203", exchange: "JPX" });
    // A broker's SMART routing names no venue; the suffix does.
    expect(listingSuffixVenue("RY.TO", "SMART")).toEqual({ symbol: "RY", exchange: "TSX" });
    // A venue code the table does not know is no answer: the suffix names the venue.
    expect(listingSuffixVenue("GARAN.IS", "IST")).toEqual({ symbol: "GARAN", exchange: "BIST" });
    expect(listingSuffixVenue("NPN.JO", "JNB")).toEqual({ symbol: "NPN", exchange: "JSE" });
    expect(listingSuffixVenue("GARAN.IS", "NYSE")).toBeNull();
    // A class on NYSE, not a TSX Venture listing; alone, a one-letter suffix waits for a venue.
    expect(listingSuffixVenue("ABC.V", "NYSE")).toBeNull();
    expect(listingSuffixVenue("ABC.V")).toBeNull();
    expect(listingSuffixVenue("7203.T")).toBeNull();
    expect(listingSuffixVenue("BRK.B")).toBeNull();
  });

  test("a US preferred share and McCormick's voting class are their own lines, never a listing on the venue their last letters name", () => {
    for (const symbol of ["MKC.V", "BAC.PR.L", "MET.PR.F", "PSA.PR.H", "TY.PR", "TY.PR.", "BRK.B", "BAC-PL"]) {
      expect(tickerHasListingSuffix(symbol), symbol).toBe(false);
      expect(listingSuffixExchange(symbol), symbol).toBeUndefined();
      expect(listingSuffixConflictsWithExchange(symbol, "NYSE"), symbol).toBe(false);
      expect(getListingSymbol(symbol, "NYSE"), symbol).toBe(symbol);
      expect(resolvedListingKey(symbol), symbol).toBe(symbol);
      // What a search row, a typed key and a quote's answer each ask for.
      expect(publicListingTarget(symbol, "NYSE"), symbol).toEqual({ symbol, exchange: "NYSE" });
      expect(publicListingTarget(`${symbol}:NYSE`), symbol).toEqual({ symbol, exchange: "NYSE" });
      expect(publicListingTarget(symbol).exchange, symbol).toBeUndefined();
    }
    // Sent with the venue itself, the same letters are that venue's listing.
    expect(listingSuffixVenue("MKC.V", "TSXV")).toEqual({ symbol: "MKC", exchange: "TSXV" });
    expect(listingSuffixVenue("TY.PR", "PSE")).toEqual({ symbol: "TY", exchange: "PSE" });
    expect(resolvedListingKey("TY.PR:PSE")).toBe("TY:PSE");
    expect(publicListingTarget("TY:PSE")).toEqual({ symbol: "TY", exchange: "PSE" });
    expect(publicListingTarget("MKC:TSXV")).toEqual({ symbol: "MKC", exchange: "TSXV" });
    // Every other symbol with the suffix still is, and still refuses a venue it does not name.
    for (const [symbol, exchange] of [["CEZ.PR", "PSE"], ["VOD.L", "LSE"], ["PNG.V", "TSXV"], ["7203.T", "JPX"]] as const) {
      expect(publicListingTarget(symbol), symbol).toEqual({ symbol, exchange });
      expect(() => publicListingTarget(`${symbol}:NYSE`), symbol).toThrow("Listing suffix conflicts with exchange NYSE");
    }
    // Toronto writes its preferred shares the same way.
    for (const symbol of ["CPX.PR.A", "BCE.PR.F"]) {
      expect(publicListingTarget(symbol, "TSX")).toEqual({ symbol, exchange: "TSX" });
      expect(getListingSymbol(symbol, "TSX")).toBe(`${symbol}.TO`);
    }
  });

  test("resolves London IOB depositary suffixes (.IL / IOB) to LSE while preserving .L for ordinary LSE stocks", () => {
    expect(listingSuffixExchange("SMSN.IL")).toBe("LSE");
    expect(listingSuffixVenue("SMSN.IL")).toEqual({ symbol: "SMSN", exchange: "LSE" });
    expect(listingSuffixVenue("SMSN.IL", "IOB")).toEqual({ symbol: "SMSN", exchange: "LSE" });
    expect(listingSuffixVenue("SMSN.IL", "LSE")).toEqual({ symbol: "SMSN", exchange: "LSE" });
    expect(listingSuffixConflictsWithExchange("SMSN.IL", "LSE")).toBe(false);
    expect(resolvedListingKey("SMSN.IL")).toBe("SMSN:LSE");
    expect(resolvedListingKey("SMSN.IL", "IOB")).toBe("SMSN:LSE");
    expect(resolvedListingKey("SMSN.IL:IOB")).toBe("SMSN:LSE");
    expect(resolvedListingKey("SMSN", "IOB")).toBe("SMSN:LSE");
    expect(getListingSymbol("VOD", "LSE")).toBe("VOD.L");
    expect(getListingSymbolsToTry("VOD", "LSE", { exactExchange: true })).toEqual(["VOD.L"]);
  });
});
