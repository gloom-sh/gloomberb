import { describe, expect, test } from "bun:test";
import { secAccessionNumber, secFilingFocusStep, secFilingLink, secFilingRoute, secPaneSymbol } from "./sec";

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
