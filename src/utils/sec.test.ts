import { describe, expect, test } from "bun:test";
import { localFilingListing, showsAllFilings } from "../plugins/builtin/filings/sec/exchange-filings";
import type { TickerRecord } from "../types/ticker";
import { isKnownNonUsEquityTicker, mayBeUsEquityTicker, secAccessionNumber, secFilingFocusStep, secFilingLink, secFilingRoute, secPaneSymbol } from "./sec";

const ACCESSION = "0001375365-26-000022";

describe("SEC filing links open in the app", () => {
  test("reads the filing from every Archives form of its link", () => {
    for (const url of [
      "https://www.sec.gov/Archives/edgar/data/1375365/000137536526000022/smci-20260630.htm",
      "https://www.sec.gov/Archives/edgar/data/1375365/000137536526000022/",
      "https://www.sec.gov/Archives/edgar/data/1375365/000137536526000022/0001375365-26-000022-index.htm#section",
      // The index page and full text sit beside the folder, under the filer's CIK.
      "https://www.sec.gov/Archives/edgar/data/1375365/0001375365-26-000022-index.htm",
      "https://www.sec.gov/Archives/edgar/data/1375365/0001375365-26-000022-index-headers.html",
      "http://sec.gov/Archives/edgar/data/1375365/0001375365-26-000022.txt",
      "https://www.sec.gov/ix?doc=/Archives/edgar/data/1375365/000137536526000022/smci-20260630.htm",
    ]) {
      expect({ url, filing: secFilingLink(url) }).toEqual({ url, filing: { cik: "1375365", accession: ACCESSION } });
    }
  });

  test("reads an accession written either way, and nothing else", () => {
    expect(secAccessionNumber("000137536526000022")).toBe(ACCESSION);
    expect(secAccessionNumber(` ${ACCESSION} `)).toBe(ACCESSION);
    for (const value of ["1375365-26-000022", "0001375365-26-00002", "00013753652600002", "abc", "", null]) {
      expect(secAccessionNumber(value)).toBeNull();
    }
  });

  test("routes a filing to the SEC pane and leaves other pages to the browser", () => {
    const filing = "https://www.sec.gov/Archives/edgar/data/1375365/000137536526000022/smci-20260630.htm";
    expect(secFilingRoute(filing, { symbol: "SMCI:XNAS" })).toEqual({ symbol: "SMCI:XNAS", accession: ACCESSION });
    // The link's own accession wins over the one a row carries.
    expect(secFilingRoute(filing, { symbol: "SMCI", accession: "0000858877-26-000001" })?.accession).toBe(ACCESSION);
    // A row's accession beside a sec.gov page that is not an Archives link, or beside no link.
    expect(secFilingRoute("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1375365", { symbol: "SMCI", accession: "000137536526000022" }))
      .toEqual({ symbol: "SMCI", accession: ACCESSION });
    expect(secFilingRoute("", { symbol: "SMCI", accession: ACCESSION })).toEqual({ symbol: "SMCI", accession: ACCESSION });

    for (const [url, target] of [
      // Another site, even with an accession-shaped id beside it.
      ["https://investor.supermicro.com/news/default.aspx", { symbol: "SMCI", accession: ACCESSION }],
      ["https://www.sec.gov.example.com/Archives/edgar/data/1375365/000137536526000022/x.htm", { symbol: "SMCI" }],
      // A company's folder or search page names no filing.
      ["https://www.sec.gov/Archives/edgar/data/1375365/", { symbol: "SMCI" }],
      ["https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1375365", { symbol: "SMCI" }],
      // A filing with no listing to read it under.
      [filing, {}],
      [filing, { symbol: " " }],
      ["not a url", { symbol: "SMCI", accession: ACCESSION }],
    ] as const) {
      expect({ url, route: secFilingRoute(url, target) }).toEqual({ url, route: null });
    }
  });

  test("shows a filing the SEC pane was asked for, or gives it to the browser when its list cannot", () => {
    const pane = { shown: ["a", "b"], hiddenSupplements: [], listed: ["a", "b", "c"], filtered: false, settled: true, link: true };
    expect(secFilingFocusStep("b", pane)).toBe("show");
    expect(secFilingFocusStep("s", { ...pane, hiddenSupplements: ["s"] })).toBe("supplements");
    // A Form or Filer filter hides it: the filters go, not the filing.
    expect(secFilingFocusStep("c", { ...pane, filtered: true })).toBe("filters");
    // Another company's filing (an acquirer's S-4 sent to the target's pane), once the list is read: the browser.
    expect(secFilingFocusStep("x", { ...pane, settled: false })).toBe("wait");
    expect(secFilingFocusStep("x", pane)).toBe("browser");
    expect(secFilingFocusStep("x", { ...pane, filtered: true })).toBe("browser");
    expect(secFilingFocusStep("x", { ...pane, shown: [], listed: [] })).toBe("browser");
    // A restored filing gone from the list closes; with no list shown yet it waits.
    expect(secFilingFocusStep("x", { ...pane, link: false })).toBe("drop");
    expect(secFilingFocusStep("x", { ...pane, shown: [], link: false })).toBe("wait");
  });

  test("opens and awaits a filing under the key the SEC pane names its listing by", () => {
    expect(["SMCI", "smci", "SMCI:XNAS", "SMCI:NASDAQ"].map(secPaneSymbol)).toEqual(["SMCI", "SMCI", "SMCI", "SMCI"]);
    expect(secPaneSymbol("BRK.B:XNYS")).toBe("BRK.B");
    expect(secPaneSymbol("SAN:XPAR")).toBe(secPaneSymbol("SAN:EPA"));
    expect(secPaneSymbol("SAN:XPAR")).not.toBe("SAN");
  });
});

describe("which listings the SEC views cover", () => {
  const listing = (ticker: string, exchange: string, currency: string, assetCategory: string) => ({
    metadata: { ticker, exchange, currency, name: ticker, assetCategory, portfolios: [], watchlists: [], positions: [], custom: {}, tags: [] },
  }) as unknown as TickerRecord;

  test("a REIT as search types it is a US equity: All Filings, Insider and short interest, as any share has", () => {
    for (const reit of [listing("EQIX", "NASDAQ", "USD", "REIT"), listing("PLD", "NYSE", "USD", "REIT"), listing("O", "NYSE", "USD", "REIT")]) {
      expect(mayBeUsEquityTicker(reit)).toBe(true);
      expect(isKnownNonUsEquityTicker(reit)).toBe(false);
      expect(showsAllFilings(reit)).toBe(true);
    }
    // A limited partnership files a 10-K too; a US fund is not an equity view.
    expect(mayBeUsEquityTicker(listing("EPD", "NYSE", "USD", "Limited Partnership"))).toBe(true);
    expect(mayBeUsEquityTicker(listing("SPY", "NYSEARCA", "USD", "ETF"))).toBe(false);
  });

  test("an equity listed abroad has All Filings, read by its company: Sanofi's 6-Ks under SAN:EPA", () => {
    const sanofi = listing("SAN:EPA", "EPA", "EUR", "Common Stock");
    expect(mayBeUsEquityTicker(sanofi)).toBe(false);
    expect(showsAllFilings(sanofi)).toBe(true);
    expect(showsAllFilings(listing("3042.HK", "HKEX", "HKD", "ETF"))).toBe(true);
  });
});

test("an exchange is asked for a company by its code alone, however the listing's key is written", () => {
  for (const [key, exchange, symbol, venue] of [
    ["BHP:XASX", "ASX", "BHP", "ASX"], ["600519:XSHG", "SSE", "600519", "SSE"], ["7203:JPX", "JPX", "7203", "JPX"], ["0700:XHKG", "HKEX", "0700", "HKEX"], ["BHP", "ASX", "BHP", "ASX"],
  ] as const) expect(localFilingListing(key, exchange)).toMatchObject({ symbol, exchange: venue });
});
