import { describe, expect, test } from "bun:test";
import { parseSecAcceptanceTime } from "./acceptance-time";
import { extractFilingContent } from "./content";
import { form4TradeText } from "../../utils/sec-filings";

describe("extractFilingContent", () => {
  test("reads only the text body of an SGML-wrapped prospectus", () => {
    const content = extractFilingContent(`
      <SEC-DOCUMENT>
      <DOCUMENT>
      <TYPE>424B3
      <SEQUENCE>1
      <FILENAME>prospectus.htm
      <DESCRIPTION>Prospectus supplement
      <TEXT>
        <html><head><title>Internal document title</title></head><body>
          <div style="margin: 0">Filed pursuant to Rule 424(b)(3)</div>
          <div>Subject to completion.</div>
        </body></html>
      </TEXT>
      </DOCUMENT>
      <DOCUMENT><TYPE>PDF<TEXT><PDF>Not part of the prospectus</PDF></TEXT></DOCUMENT>
      </SEC-DOCUMENT>
    `);

    expect(content).toBe("Filed pursuant to Rule 424(b)(3)\nSubject to completion.");
  });

  test("drops iXBRL headers and hidden facts while retaining visible inline facts", () => {
    const content = extractFilingContent(`
      <?xml version="1.0"?>
      <html>
        <body>
          <h5><a href="#toc">Table of Contents</a></h5>
          <div style="display: none">
            <ix:header>
              <ix:hidden>
                <ix:nonNumeric name="dei:DocumentType">Hidden form type</ix:nonNumeric>
                <ix:nonNumeric name="dei:AmendmentFlag">false</ix:nonNumeric>
              </ix:hidden>
              <ix:resources>
                <xbrli:context id="P1">ecd:ChngInFrValOfOutsdngAndUnvstdEqtyAwrdsGrntdInPrrYrsMember ecd:PeoMember</xbrli:context>
              </ix:resources>
            </ix:header>
          </div>
          <span hidden>Invisible fact</span>
          <div style="display: none !important"><div>Nested hidden fact</div>Still hidden</div>
          <div>
            <div>UNITED STATES</div>
            <div>FORM <ix:nonNumeric name="dei:DocumentType">8-K</ix:nonNumeric></div>
            <p>Results of Operations and Financial Condition</p>
          </div>
        </body>
      </html>
    `);

    expect(content).toBe("UNITED STATES\nFORM 8-K\nResults of Operations and Financial Condition");
  });

  test("decodes an HTML exhibit and preserves an upstream truncation marker after a partial tag", () => {
    const content = extractFilingContent(`
      <P STYLE="margin: 0">&nbsp;</P>
      <P STYLE="margin: 0">Exhibit 1.1</P>
      <P title="Notes > 2026">Company&nbsp;&amp; Co&#46; &nbsp;&euro;100&thinsp;million</P>
      <P STYLE="margin: [truncated]
    `);

    expect(content).toBe("Exhibit 1.1\nCompany & Co. €100 million\n\n[truncated]");
  });

  test("returns a clean fallback message for pdf filings", () => {
    const content = extractFilingContent("%PDF-1.6\u0000\u0000\u0000", "application/pdf", {
      sourceUrl: "https://www.sec.gov/Archives/edgar/data/2488/example.pdf",
    });

    expect(content).toContain("document is a PDF");
    expect(content).not.toContain("%PDF-1.6");
  });

  test("summarizes ownership xml filings cleanly", () => {
    const content = extractFilingContent(`
      <?xml version="1.0"?>
      <ownershipDocument>
        <issuer>
          <issuerName>Realty Income Corp</issuerName>
          <issuerTradingSymbol>O</issuerTradingSymbol>
        </issuer>
        <periodOfReport>2026-03-12</periodOfReport>
        <reportingOwner>
          <reportingOwnerId>
            <rptOwnerName>Jane Doe</rptOwnerName>
          </reportingOwnerId>
        </reportingOwner>
        <nonDerivativeTable>
          <nonDerivativeTransaction>
            <securityTitle><value>Common Stock</value></securityTitle>
            <transactionDate><value>2026-03-12</value></transactionDate>
            <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
            <transactionAmounts>
              <transactionShares><value>16228</value></transactionShares>
              <transactionPricePerShare><value>197.42</value></transactionPricePerShare>
              <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
              <sharesOwnedFollowingTransaction><value>3214778</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
              <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
            </ownershipNature>
          </nonDerivativeTransaction>
        </nonDerivativeTable>
      </ownershipDocument>
    `, "text/xml", { form: "4" });

    expect(content).toContain("Form 4 | Realty Income Corp | O");
    expect(content).toContain("Owner Jane Doe");
    expect(content).toContain("Common Stock | 2026-03-12 | Code S | 16228 shares D | @ 197.42 | Owned 3214778 | Ownership Direct");
  });
});

test("SEC acceptance timestamps are read only when the source names a timezone", () => {
  const values = ["2026-09-09T20:54:25.000Z", "2025-03-20T16:05:00-04:00", "2025-03-20T16:05:00", "20250320200500"];
  expect(values.map((value) => parseSecAcceptanceTime(value)?.toISOString())).toEqual([
    "2026-09-09T20:54:25.000Z", "2025-03-20T20:05:00.000Z", undefined, undefined,
  ]);
});

test("form4TradeText uses securityTitle for derivative-table share classes and formats prices with commas", () => {
  expect(form4TradeText({
    cik: "0001067983",
    form4: {
      ownerName: "ABEL GREGORY E",
      issuerName: "BERKSHIRE HATHAWAY INC",
      issuerTicker: "BRK.A",
      issuerCik: "0001067983",
      code: "P",
      side: "buy",
      shares: 2,
      price: 888869.52,
      derivative: true,
      securityTitle: "Class A Common Stock",
    },
  })).toBe("ABEL GREGORY E: Bought 2 Class A shares at $888,869.52");
  expect(form4TradeText({
    cik: "0000320193",
    form4: {
      ownerName: "COOK TIMOTHY D",
      issuerName: "Apple Inc.",
      issuerTicker: "AAPL",
      issuerCik: "0000320193",
      code: "M",
      side: "acquired",
      shares: 5000,
      price: 1200.5,
      derivative: true,
      securityTitle: "Employee Stock Option (Right to Buy)",
    },
  })).toBe("COOK TIMOTHY D: Exercised 5k options at $1,200.50");
  expect(form4TradeText({
    cik: "0000320193",
    form4: {
      ownerName: "COOK TIMOTHY D",
      issuerName: "Apple Inc.",
      issuerTicker: "AAPL",
      issuerCik: "0000320193",
      code: "S",
      side: "sell",
      shares: 120000,
      price: 231.5,
      derivative: false,
      securityTitle: "Common Stock",
    },
  })).toBe("COOK TIMOTHY D: Sold 120k shares at $231.50");
  const plain = { ownerName: "KRESS COLETTE", issuerName: "NVIDIA CORP", issuerTicker: "NVDA", issuerCik: "0001045810", code: "A", side: "acquired" as const, shares: 90000, price: null, derivative: false };
  for (const securityTitle of ["Common", "Common Stock, $0.001 par value"]) {
    expect(form4TradeText({ cik: "0001045810", form4: { ...plain, securityTitle } }, () => "Colette Kress")).toBe("Colette Kress: Awarded 90k shares");
  }
  // Not the depositary receipts a foreign company's price is of.
  for (const [securityTitle, unit] of [["Ordinary Shares, no par value per share", "ordinary shares"], ["Class A ordinary shares", "Class A ordinary shares"]] as const) {
    expect(form4TradeText({ cik: "0001045810", form4: { ...plain, securityTitle } }, () => "Colette Kress")).toBe(`Colette Kress: Awarded 90k ${unit}`);
  }
});

