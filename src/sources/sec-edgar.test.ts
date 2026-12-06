import { afterEach, describe, expect, test } from "bun:test";
import {
  SecEdgarClient,
  extractFilingContent,
  parseCompanyFactsFinancialStatements,
  parseFilingDocuments,
  parseRecentFilings,
  parseSubmissionArchiveNames,
  parseTickerLookup,
} from "./sec-edgar";
import { secFourthQuarters } from "./sec-edgar/fourth-quarter";
import { form4TradeText } from "../utils/sec-filings";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("parseTickerLookup", () => {
  test("supports SEC field/data lookup payloads", () => {
    const lookup = parseTickerLookup({
      fields: ["cik", "name", "ticker", "exchange"],
      data: [
        [320193, "Apple Inc.", "AAPL", "Nasdaq"],
        [789019, "Microsoft Corp", "MSFT", "Nasdaq"],
      ],
    });

    expect(lookup.get("AAPL")).toEqual({
      cik: "0000320193",
      exchange: "Nasdaq",
      name: "Apple Inc.",
    });
    expect(lookup.get("MSFT")?.cik).toBe("0000789019");
  });

  test("supports legacy numbered lookup payloads", () => {
    const lookup = parseTickerLookup({
      "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
    });

    expect(lookup.get("AAPL")?.name).toBe("Apple Inc.");
    expect(lookup.get("AAPL")?.cik).toBe("0000320193");
  });
});

describe("parseRecentFilings", () => {
  test("maps SEC columnar submissions data into filing items", () => {
    const filings = parseRecentFilings({
      cik: "0000320193",
      name: "Apple Inc.",
      filings: {
        recent: {
          accessionNumber: ["0000320193-24-000123"],
          form: ["8-K"],
          filingDate: ["2024-08-01"],
          acceptanceDateTime: ["20240801163045"],
          primaryDocument: ["aapl-8k.htm"],
          primaryDocDescription: ["Current report"],
          items: ["2.02,9.01"],
        },
      },
    });

    expect(filings).toHaveLength(1);
    expect(filings[0]?.form).toBe("8-K");
    expect(filings[0]?.filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/0000320193-24-000123-index.htm");
    expect(filings[0]?.primaryDocumentUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-8k.htm");
  });

  test("reads older submission archive names", () => {
    expect(parseSubmissionArchiveNames({
      filings: {
        files: [
          { name: "CIK0000320193-submissions-001.json", filingCount: 1000 },
          { name: "readme.txt" },
        ],
      },
    })).toEqual(["CIK0000320193-submissions-001.json"]);
  });
});

describe("parseFilingDocuments", () => {
  test("maps filing index document rows into primary and exhibit documents", () => {
    const documents = parseFilingDocuments(`
      <html>
        <body>
          <table class="tableFile" summary="Document Format Files">
            <tr>
              <th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th>
            </tr>
            <tr>
              <td>1</td>
              <td>Current report</td>
              <td><a href="/ixviewer/doc/action?doc=/Archives/edgar/data/320193/000032019324000123/aapl-8k.htm">aapl-8k.htm</a></td>
              <td>8-K</td>
              <td>10000</td>
            </tr>
            <tr>
              <td>2</td>
              <td>Results of Operations and Financial Condition</td>
              <td><a href="/Archives/edgar/data/320193/000032019324000123/aapl-ex991.htm">aapl-ex991.htm</a></td>
              <td>EX-99.1</td>
              <td>42000</td>
            </tr>
          </table>
        </body>
      </html>
    `, {
      accessionNumber: "0000320193-24-000123",
      form: "8-K",
      filingDate: new Date("2024-08-01T00:00:00Z"),
      cik: "0000320193",
      filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/0000320193-24-000123-index.htm",
      primaryDocument: "aapl-8k.htm",
      primaryDocumentUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-8k.htm",
    });

    expect(documents).toMatchObject([
      {
        type: "8-K",
        document: "aapl-8k.htm",
        isPrimary: true,
        url: "https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-8k.htm",
      },
      {
        type: "EX-99.1",
        description: "Results of Operations and Financial Condition",
        document: "aapl-ex991.htm",
        isPrimary: false,
      },
    ]);
  });
});

describe("parseCompanyFactsFinancialStatements", () => {
  test("keeps the fiscal period accession separate from later metric publication dates", () => {
    const earlier = { start: "2023-09-04", end: "2024-09-01", form: "10-K", fp: "FY", accn: "0000909832-24-000049", filed: "2024-10-09", val: 100 };
    const statements = parseCompanyFactsFinancialStatements({ facts: { "us-gaap": {
      Revenues: { units: { USD: [earlier] } },
      NetIncomeLoss: { units: { USD: [{ ...earlier, accn: "0000909832-24-000050", filed: "2024-10-20", val: 10 }] } },
    } } });
    expect(statements.annualStatements[0]).toMatchObject({ date: "2024-09-01", dateSource: "sec",
      currency: "USD",
      dateEvidence: { accessionNumber: earlier.accn, filed: earlier.filed, startDate: earlier.start },
      availableAt: "2024-10-20", fieldAvailability: { totalRevenue: "2024-10-09", netIncome: "2024-10-20" } });
  });
  test("keeps preferred income concept and its restatements separate from consolidated fallback income", () => {
    const period = { start: "2017-09-04", end: "2018-09-02", form: "10-K", fp: "FY" };
    const statements = parseCompanyFactsFinancialStatements({ facts: { "us-gaap": {
      NetIncomeLoss: { units: { USD: [
        { ...period, val: 3_134_000_000, filed: "2018-10-26" },
        { ...period, val: 3_134_000_000, filed: "2019-10-11" },
        { ...period, val: 3_140_000_000, filed: "2020-10-07" },
      ] } },
      ProfitLoss: { units: { USD: [
        { ...period, val: 3_179_000_000, filed: "2018-10-26" },
        { ...period, val: 3_179_000_000, filed: "2021-10-06" },
        { ...period, start: "2016-08-29", end: "2017-09-03", val: 2_714_000_000, filed: "2018-10-26" },
      ] } },
    } } });
    expect(statements.annualStatements.map(({ date, netIncome, fieldAvailability }) => ({ date, netIncome, availableAt: fieldAvailability?.netIncome }))).toEqual([
      { date: "2017-09-03", netIncome: undefined, availableAt: undefined },
      { date: "2018-09-02", netIncome: 3_140_000_000, availableAt: "2020-10-07" },
    ]);
    expect(statements.annualStatements[0]).toMatchObject({
      netIncomeIncludingNoncontrollingInterests: 2_714_000_000,
      fieldAvailability: { netIncomeIncludingNoncontrollingInterests: "2018-10-26" },
      unavailableFields: ["netIncome", "netIncomeCommonStockholders"],
    });
  });

  test("separates annual facts from quarter disclosures in the same 10-K and fiscal-year label", () => {
    const fact = (rows: unknown[]) => ({ units: { USD: rows } });
    const filing = { form: "10-K", fp: "FY", fy: 2017, filed: "2017-10-18" };
    const statements = parseCompanyFactsFinancialStatements({ facts: { "us-gaap": {
      NetIncomeLoss: fact([
        { ...filing, start: "2016-08-29", end: "2017-09-03", val: 2_679_000_000 },
        { ...filing, start: "2017-05-08", end: "2017-09-03", val: 919_000_000, frame: "CY2017Q3" },
        { ...filing, start: "2016-11-21", end: "2017-02-12", val: 521_000_000, frame: "CY2017Q1" },
        // A later quarterly comparative must not overwrite the annual amount.
        { ...filing, filed: "2018-10-26", start: "2017-05-08", end: "2017-09-03", val: 919_000_000, frame: "CY2017Q3" },
        // Filing fp can be Q4 even when the fact itself spans the full year.
        { ...filing, filed: "2018-10-26", fp: "Q4", start: "2017-09-04", end: "2018-09-02", val: 3_179_000_000 },
      ]),
      Assets: fact([
        { ...filing, end: "2017-09-03", val: 36_347_000_000 },
        { ...filing, end: "2017-02-12", val: 33_000_000_000, frame: "CY2017Q1I" },
      ]),
      GrossProfit: fact([
        { ...filing, end: "2017-09-03", val: 1 }, // Unknown duration stays unknown.
        { ...filing, start: "2017-01-01", end: "2017-09-03", val: 2 }, // YTD, not annual.
      ]),
    } } });
    expect(statements.annualStatements.map(({ date, netIncome, totalAssets, grossProfit }) => ({ date, netIncome, totalAssets, grossProfit }))).toEqual([
      { date: "2017-09-03", netIncome: 2_679_000_000, totalAssets: 36_347_000_000, grossProfit: undefined },
      { date: "2018-09-02", netIncome: 3_179_000_000, totalAssets: undefined, grossProfit: undefined },
    ]);
    expect(statements.quarterlyStatements.find((row) => row.date === "2017-09-03")?.netIncome).toBe(919_000_000);
    expect(statements.quarterlyStatements.find((row) => row.date === "2017-02-12")).toMatchObject({ netIncome: 521_000_000, totalAssets: 33_000_000_000 });
    expect(statements.annualStatements[0]?.fieldAvailability?.netIncome).toBe("2017-10-18");
  });

  test("maps SEC company facts into deeper annual and quarterly statement rows", () => {
    const fact = (tag: string, unit: string, rows: unknown[]) => ({
      [tag]: {
        units: {
          [unit]: rows,
        },
      },
    });
    const duration = (end: string, val: number, overrides: Record<string, unknown> = {}) => ({
      start: `${end.slice(0, 4)}-01-01`,
      end,
      val,
      filed: end,
      form: "10-K",
      fp: "FY",
      ...overrides,
    });
    const instant = (end: string, val: number, overrides: Record<string, unknown> = {}) => ({
      end,
      val,
      filed: end,
      form: "10-K",
      fp: "FY",
      ...overrides,
    });

    const statements = parseCompanyFactsFinancialStatements({
      facts: {
        "us-gaap": {
          ...fact("RevenueFromContractWithCustomerExcludingAssessedTax", "USD", [
            duration("2020-12-31", 100),
            duration("2021-03-31", 30, { form: "10-Q", fp: "Q1", frame: "CY2021Q1" }),
            duration("2021-06-30", 40, { form: "10-Q", fp: "Q2", frame: "CY2021Q2" }),
          ]),
          ...fact("NetCashProvidedByUsedInOperatingActivities", "USD", [
            duration("2020-12-31", 25),
            duration("2021-03-31", 8, { form: "10-Q", fp: "Q1", frame: "CY2021Q1" }),
          ]),
          ...fact("PaymentsToAcquirePropertyPlantAndEquipment", "USD", [
            duration("2020-12-31", 5),
            duration("2021-03-31", 3, { form: "10-Q", fp: "Q1", frame: "CY2021Q1" }),
          ]),
          ...fact("Assets", "USD", [
            instant("2020-12-31", 500),
            instant("2021-03-31", 520, { form: "10-Q", fp: "Q1", frame: "CY2021Q1I" }),
          ]),
          ...fact("EarningsPerShareDiluted", "USD/shares", [
            duration("2020-12-31", 1.25),
            duration("2021-03-31", 0.35, { form: "10-Q", fp: "Q1", frame: "CY2021Q1" }),
          ]),
        },
      },
    });

    expect(statements.annualStatements).toEqual([{
      date: "2020-12-31",
      dateSource: "sec",
      currency: "USD",
      availableAt: "2020-12-31",
      fieldAvailability: {
        totalRevenue: "2020-12-31",
        operatingCashFlow: "2020-12-31",
        capitalExpenditure: "2020-12-31",
        freeCashFlow: "2020-12-31",
        totalAssets: "2020-12-31",
        eps: "2020-12-31",
      },
      totalRevenue: 100,
      operatingCashFlow: 25,
      capitalExpenditure: -5,
      freeCashFlow: 20,
      totalAssets: 500,
      eps: 1.25,
    }]);
    expect(statements.quarterlyStatements).toEqual([
      {
        date: "2021-03-31",
        dateSource: "sec",
      currency: "USD",
        availableAt: "2021-03-31",
        fieldAvailability: {
          totalRevenue: "2021-03-31",
          operatingCashFlow: "2021-03-31",
          capitalExpenditure: "2021-03-31",
          freeCashFlow: "2021-03-31",
          totalAssets: "2021-03-31",
          eps: "2021-03-31",
        },
        totalRevenue: 30,
        operatingCashFlow: 8,
        capitalExpenditure: -3,
        freeCashFlow: 5,
        totalAssets: 520,
        eps: 0.35,
      },
      {
        date: "2021-06-30",
        dateSource: "sec",
      currency: "USD",
        availableAt: "2021-06-30",
        fieldAvailability: { totalRevenue: "2021-06-30" },
        totalRevenue: 40,
      },
    ]);
  });

  test("keeps the original filing date for unchanged unframed quarter facts", () => {
    const payload = {
      facts: {
        "us-gaap": {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_359,
                  filed: "2026-05-01",
                  form: "10-Q",
                  fp: "Q2",
                  frame: "CY2025Q1",
                },
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_359,
                  filed: "2025-05-02",
                  form: "10-Q",
                  fp: "Q2",
                },
                {
                  start: "2024-09-29",
                  end: "2025-03-29",
                  val: 219_659,
                  filed: "2025-05-02",
                  form: "10-Q",
                  fp: "Q2",
                },
              ],
            },
          },
        },
      },
    };

    expect(parseCompanyFactsFinancialStatements(payload).quarterlyStatements).toEqual([{
      date: "2025-03-29",
      dateSource: "sec",
      currency: "USD",
      availableAt: "2025-05-02",
      fieldAvailability: { totalRevenue: "2025-05-02" },
      totalRevenue: 95_359,
    }]);
  });

  test("uses the later filing when a quarter value is actually restated", () => {
    const payload = {
      facts: {
        "us-gaap": {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_000,
                  filed: "2025-05-02",
                  form: "10-Q",
                  fp: "Q2",
                },
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_359,
                  filed: "2025-06-01",
                  form: "10-Q/A",
                  fp: "Q2",
                },
              ],
            },
          },
        },
      },
    };

    expect(parseCompanyFactsFinancialStatements(payload).quarterlyStatements[0]).toMatchObject({
      date: "2025-03-29",
      availableAt: "2025-06-01",
      totalRevenue: 95_359,
    });
  });

  test("retains the latest disclosure when a restated value returns to its original value", () => {
    const payload = {
      facts: {
        "us-gaap": {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_000,
                  filed: "2025-07-01",
                  form: "10-Q/A",
                  fp: "Q2",
                },
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 96_000,
                  filed: "2025-06-01",
                  form: "10-Q/A",
                  fp: "Q2",
                },
                {
                  start: "2024-12-29",
                  end: "2025-03-29",
                  val: 95_000,
                  filed: "2025-05-02",
                  form: "10-Q",
                  fp: "Q2",
                },
              ],
            },
          },
        },
      },
    };

    expect(parseCompanyFactsFinancialStatements(payload).quarterlyStatements[0]).toMatchObject({
      date: "2025-03-29",
      availableAt: "2025-07-01",
      fieldAvailability: { totalRevenue: "2025-07-01" },
      totalRevenue: 95_000,
    });
  });

  test("uses consolidated revenue over an ASC 606 slice and falls back where it stands alone", () => {
    const fact = (tag: string, unit: string, rows: unknown[]) => ({
      [tag]: {
        units: {
          [unit]: rows,
        },
      },
    });
    const quarterly = (end: string, val: number, frame: string) => ({
      start: `${end.slice(0, 4)}-01-01`,
      end,
      val,
      filed: end,
      form: "10-Q",
      fp: "Q1",
      frame,
    });

    const statements = parseCompanyFactsFinancialStatements({
      facts: {
        "us-gaap": {
          ...fact("RevenueFromContractWithCustomerExcludingAssessedTax", "USD", [
            quarterly("2025-03-31", 25, "CY2025Q1"),
            quarterly("2026-03-31", 200, "CY2026Q1"),
          ]),
          ...fact("Revenues", "USD", [
            quarterly("2025-03-31", 100, "CY2025Q1"),
          ]),
          ...fact("GrossProfit", "USD", [
            quarterly("2025-03-31", 60, "CY2025Q1"),
            quarterly("2026-03-31", 120, "CY2026Q1"),
          ]),
        },
      },
    });

    expect(statements.quarterlyStatements).toEqual([
      {
        date: "2025-03-31",
        dateSource: "sec",
      currency: "USD",
        availableAt: "2025-03-31",
        fieldAvailability: { totalRevenue: "2025-03-31", grossProfit: "2025-03-31" },
        totalRevenue: 100,
        grossProfit: 60,
      },
      {
        date: "2026-03-31",
        dateSource: "sec",
      currency: "USD",
        availableAt: "2026-03-31",
        fieldAvailability: { totalRevenue: "2026-03-31", grossProfit: "2026-03-31" },
        totalRevenue: 200,
        grossProfit: 120,
      },
    ]);
  });

  test("keeps field-level filing dates for point-in-time calculations", () => {
    const statements = parseCompanyFactsFinancialStatements({
      facts: {
        "us-gaap": {
          Revenues: {
            units: {
              USD: [{
                start: "2025-01-01",
                end: "2025-12-31",
                val: 120,
                filed: "2026-02-10",
                form: "10-K",
                fp: "FY",
              }],
            },
          },
          GrossProfit: {
            units: {
              USD: [{
                start: "2025-01-01",
                end: "2025-12-31",
                val: 72,
                filed: "2026-02-12",
                form: "10-K",
                fp: "FY",
              }],
            },
          },
        },
      },
    });

    expect(statements.annualStatements[0]?.availableAt).toBe("2026-02-12");
    expect(statements.annualStatements[0]?.fieldAvailability).toEqual({
      totalRevenue: "2026-02-10",
      grossProfit: "2026-02-12",
    });
  });
});

describe("SecEdgarClient", () => {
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

  test("loads a company's recent filings by ticker", async () => {
    let callCount = 0;
    const headersSeen: Array<Record<string, string>> = [];
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      callCount += 1;
      const url = String(input);
      headersSeen.push((init?.headers ?? {}) as Record<string, string>);
      if (url.includes("company_tickers_exchange.json")) {
        return new Response(JSON.stringify({
          fields: ["cik", "name", "ticker", "exchange"],
          data: [[320193, "Apple Inc.", "AAPL", "Nasdaq"]],
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({
        cik: "0000320193",
        name: "Apple Inc.",
        filings: {
          recent: {
            accessionNumber: ["0000320193-24-000123"],
            form: ["10-Q"],
            filingDate: ["2024-08-02"],
            acceptanceDateTime: ["20240802120000"],
            primaryDocument: ["aapl-10q.htm"],
            primaryDocDescription: ["Quarterly report"],
            items: [""],
          },
        },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new SecEdgarClient();
    const filings = await client.getRecentFilings("AAPL", 1);

    expect(callCount).toBe(2);
    expect(filings).toHaveLength(1);
    expect(filings[0]?.form).toBe("10-Q");
    expect(headersSeen[0]?.["User-Agent"]).toBeTruthy();
    expect(headersSeen[0]?.From).toBeTruthy();
  });

  test("loads older EDGAR submission archives when recent filings run out", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("company_tickers_exchange.json")) {
        return new Response(JSON.stringify({
          fields: ["cik", "name", "ticker", "exchange"],
          data: [[320193, "Apple Inc.", "AAPL", "Nasdaq"]],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("CIK0000320193.json")) {
        return new Response(JSON.stringify({
          cik: "0000320193",
          name: "Apple Inc.",
          filings: {
            recent: {
              accessionNumber: ["0000320193-24-000123"],
              form: ["8-K"],
              filingDate: ["2024-08-02"],
              acceptanceDateTime: ["20240802120000"],
              primaryDocument: ["aapl-8k.htm"],
              primaryDocDescription: ["Current report"],
              items: [""],
            },
            files: [{ name: "CIK0000320193-submissions-001.json" }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        accessionNumber: ["0000320193-18-000001"],
        form: ["4"],
        filingDate: ["2018-01-02"],
        acceptanceDateTime: ["20180102120000"],
        primaryDocument: ["xslF345X03/wk-form4.xml"],
        primaryDocDescription: ["Form 4"],
        items: [""],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const client = new SecEdgarClient();
    const filings = await client.getRecentFilings("AAPL", 2);
    expect(urls.some((url) => url.endsWith("CIK0000320193-submissions-001.json"))).toBe(true);
    expect(filings.map((filing) => filing.form)).toEqual(["8-K", "4"]);
    expect(filings[1]?.accessionNumber).toBe("0000320193-18-000001");
  });

  test("surfaces SEC bot blocking errors clearly", async () => {
    globalThis.fetch = (async () => new Response(
      "<html><body>Undeclared Automated Tool</body></html>",
      {
        status: 200,
        headers: { "content-type": "text/html" },
      },
    )) as unknown as typeof fetch;

    const client = new SecEdgarClient();

    await expect(client.getRecentFilings("AAPL", 1)).rejects.toThrow("SEC blocked the request");
  });

  test("loads filing body content", async () => {
    globalThis.fetch = (async (input: Request | string | URL) => new Response(
      String(input).includes("primary-doc")
        ? "<html><body><h1>Quarterly Report</h1><p>Net sales increased.</p></body></html>"
        : JSON.stringify({
            fields: ["cik", "name", "ticker", "exchange"],
            data: [[320193, "Apple Inc.", "AAPL", "Nasdaq"]],
          }),
      {
        status: 200,
        headers: {
          "content-type": String(input).includes("primary-doc") ? "text/html" : "application/json",
        },
      },
    )) as unknown as typeof fetch;

    const client = new SecEdgarClient();
    const content = await client.getFilingContent({
      form: "10-Q",
      filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/index.htm",
      primaryDocumentUrl: "https://www.sec.gov/Archives/edgar/data/320193/primary-doc.htm",
    });

    expect(content).toContain("Quarterly Report");
    expect(content).toContain("Net sales increased.");
  });

  test("falls back from a pdf primary document to an alternate html document", async () => {
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = String(input);
      if (url.includes("-index.htm")) {
        return new Response(`
          <html>
            <body>
              <a href="/Archives/edgar/data/2488/example.pdf">example.pdf</a>
              <a href="/Archives/edgar/data/2488/example.htm">example.htm</a>
            </body>
          </html>
        `, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response("<html><body><h1>Proxy Statement</h1><p>Annual meeting details.</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;

    const client = new SecEdgarClient();
    const content = await client.getFilingContent({
      filingUrl: "https://www.sec.gov/Archives/edgar/data/2488/0000000000-26-000001-index.htm",
      primaryDocumentUrl: "https://www.sec.gov/Archives/edgar/data/2488/example.pdf",
      form: "DEF 14A",
    });

    expect(content).toContain("Proxy Statement");
    expect(content).toContain("Annual meeting details.");
  });

  test("loads filing documents from the filing index", async () => {
    globalThis.fetch = (async () => new Response(`
      <html>
        <body>
          <table class="tableFile">
            <tr><td>1</td><td>Current report</td><td><a href="/Archives/edgar/data/320193/000032019324000123/aapl-8k.htm">aapl-8k.htm</a></td><td>8-K</td><td>10000</td></tr>
            <tr><td>2</td><td>Investor presentation</td><td><a href="/Archives/edgar/data/320193/000032019324000123/aapl-ex992.pdf">aapl-ex992.pdf</a></td><td>EX-99.2</td><td>90000</td></tr>
          </table>
        </body>
      </html>
    `, {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as unknown as typeof fetch;

    const client = new SecEdgarClient();
    const documents = await client.getFilingDocuments({
      accessionNumber: "0000320193-24-000123",
      form: "8-K",
      filingDate: new Date("2024-08-01T00:00:00Z"),
      cik: "0000320193",
      filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/0000320193-24-000123-index.htm",
      primaryDocument: "aapl-8k.htm",
    });

    expect(documents.map((document) => document.type)).toEqual(["8-K", "EX-99.2"]);
    expect(documents[1]?.description).toBe("Investor presentation");
  });
});


test("SEC acceptance timestamps preserve source values without inferring missing timezones", () => {
  const values = ["2026-09-09T20:54:25.000Z", "2025-03-20T16:05:00-04:00", "2025-03-20T16:05:00", "20250320200500"];
  const rows = parseRecentFilings({ cik: "1048911", filings: { recent: {
    accessionNumber: values.map((_, i) => `0001048911-26-00000${i}`),
    form: values.map(() => "8-K"), filingDate: values.map(() => "2025-03-20"),
    acceptanceDateTime: values,
  } } }, 4);
  expect(rows.map((row) => row.acceptedAtRaw)).toEqual(values);
  expect(rows.map((row) => row.acceptedAt?.toISOString())).toEqual([
    "2026-09-09T20:54:25.000Z", "2025-03-20T20:05:00.000Z", undefined, undefined,
  ]);
});

test("statement retrieval verifies the issuer and preserves class identity without borrowing issuer EPS", async () => {
  const client = new SecEdgarClient() as any;
  client.loadLookup = async () => new Map([["BRK-B", { cik: "0001067983" }]]);
  const raw = {
    cik: 1067983,
    facts: { "us-gaap": {
      Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, form: "10-K", filed: "2026-02-15" }] } },
      EarningsPerShareDiluted: { units: { "USD/shares": [{ start: "2025-01-01", end: "2025-12-31", val: 200, form: "10-K", filed: "2026-02-15" }] } },
      WeightedAverageNumberOfSharesOutstandingBasic: { units: { shares: [{ start: "2025-01-01", end: "2025-12-31", val: 100, form: "10-K", filed: "2026-02-15" }] } },
      WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: [{ start: "2025-01-01", end: "2025-12-31", val: 110, form: "10-K", filed: "2026-02-15" }] } },
    } },
  };
  client.fetchJson = async () => raw;
  const value = await client.getFinancialStatements("BRK.B");
  expect(value.annualStatements[0]).toMatchObject({ currency: "USD", totalRevenue: 100 });
  expect(value.annualStatements[0].eps).toBeUndefined();
  expect(value.annualStatements[0].basicShares).toBeUndefined();
  expect(value.annualStatements[0].dilutedShares).toBeUndefined();
  expect(value.annualStatements[0].fieldAvailability).not.toHaveProperty("basicShares");
  expect(value.annualStatements[0].fieldAvailability).not.toHaveProperty("dilutedShares");
  client.fetchJson = async () => ({ ...raw, cik: 789019 });
  await expect(client.getFinancialStatements("BRK.B")).rejects.toThrow("issuer mismatch");
});

for (const [form, prefix] of [["4/A", "xslF345X05/"], ["4/A", ""], ["4", ""]]) {
  test(`keeps raw ownership XML for ${form} with path prefix ${prefix || "none"}`, async () => {
    const requests: string[] = [];
    const xml = "<ownershipDocument><documentType>4/A</documentType><remarks>Corrected shares</remarks></ownershipDocument>";
    globalThis.fetch = (async (input) => {
      requests.push(String(input));
      return new Response(xml, { headers: { "content-type": "text/xml" } });
    }) as typeof fetch;
    const content = await new SecEdgarClient().getFilingContent({ form, filingUrl: "https://www.sec.gov/Archives/edgar/data/999/index.html",
      primaryDocumentUrl: `https://www.sec.gov/Archives/edgar/data/999/${prefix}ownership.xml` });
    expect(requests).toEqual(["https://www.sec.gov/Archives/edgar/data/999/ownership.xml"]);
    expect(content).toBe(xml);
  });
}

test("ownership XML support preserves PDF fallback and readable HTML filing content", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    requests.push(String(input));
    return new Response("<html><body><p>Ownership filing disclosure.</p></body></html>", { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const client = new SecEdgarClient();
  const pdf = "https://www.sec.gov/Archives/edgar/data/999/ownership.pdf";
  expect(await client.getFilingContent({ form: "4/A", filingUrl: pdf, primaryDocumentUrl: pdf })).toBe("This SEC document is a PDF. Inline PDF text extraction is not supported here.");
  expect(requests).toEqual([]);
  const html = "https://www.sec.gov/Archives/edgar/data/999/ownership.html";
  expect(await client.getFilingContent({ form: "4/A", filingUrl: html, primaryDocumentUrl: html })).toBe("Ownership filing disclosure.");
});

test("secFourthQuarters derives Q4 only for same filing or clean un-restated sequences and leaves all restatements blank", () => {
  // Ordinary un-restated sequence derives Q4 cleanly, dated by the latest filing used.
  const ordinary = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", filed: "2025-11-10", accn: "o1" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2026-02-18", accn: "o2" },
  ]);
  expect(ordinary.find((entry) => entry.date === "2025-12-31")).toMatchObject({ fourthQuarter: 250e6, filed: "2026-02-18" });

  // Clean FY2026 10-K repeating FY2025 unchanged: operands are the selected FY2026 10-K and Q3 2025, so filed = FY2026 10-K date.
  const cleanRepeatedTenK = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", filed: "2025-11-10", accn: "f1" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2026-02-18", accn: "f2" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2027-02-18", accn: "f3" },
    { concept: "Revenues", unit: "USD", start: "2026-01-01", end: "2026-12-31", val: 1_120e6, form: "10-K", filed: "2027-02-18", accn: "f3" },
  ]);
  expect(cleanRepeatedTenK.find((entry) => entry.date === "2025-12-31")).toMatchObject({ fourthQuarter: 250e6, filed: "2027-02-18" });

  // Parser regression: a comparative diluted-EPS restatement alone on FY2025 10-K blocks cross-filing revenue Q4.
  const epsRestatedPayload = parseCompanyFactsFinancialStatements({
    cik: 999101,
    facts: {
      "us-gaap": {
        Revenues: {
          units: {
            USD: [
              { start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", fp: "Q3", filed: "2025-11-10", accn: "0000999101-25-000030" },
              { start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", fp: "FY", filed: "2026-02-18", accn: "0000999101-26-000010" },
            ],
          },
        },
        EarningsPerShareDiluted: {
          units: {
            "USD/shares": [
              { start: "2024-01-01", end: "2024-12-31", val: 4.20, form: "10-K", fp: "FY", filed: "2025-02-18", accn: "0000999101-25-000010" },
              { start: "2024-01-01", end: "2024-12-31", val: 3.60, form: "10-K", fp: "FY", filed: "2026-02-18", accn: "0000999101-26-000010" },
            ],
          },
        },
      },
    },
  });
  const epsBlockedRev = epsRestatedPayload.fourthQuarters?.find((entry) => entry.date === "2025-12-31" && entry.fields.includes("totalRevenue"));
  expect(epsBlockedRev).toBeDefined();
  expect(epsBlockedRev?.fourthQuarter).toBeUndefined();
  expect(epsRestatedPayload.quarterlyStatements.find((row) => row.date === "2025-12-31")?.unavailableFields).toContain("totalRevenue");

  // Parser regression: a restatement on any other non-statement tag in the payload also blocks cross-filing revenue Q4.
  const otherTagRestatedPayload = parseCompanyFactsFinancialStatements({
    cik: 999102,
    facts: {
      "us-gaap": {
        Revenues: {
          units: {
            USD: [
              { start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", fp: "Q3", filed: "2025-11-10", accn: "0000999102-25-000030" },
              { start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", fp: "FY", filed: "2026-02-18", accn: "0000999102-26-000010" },
            ],
          },
        },
        ResearchAndDevelopmentExpense: {
          units: {
            USD: [
              { start: "2024-01-01", end: "2024-12-31", val: 120e6, form: "10-K", fp: "FY", filed: "2025-02-18", accn: "0000999102-25-000010" },
              { start: "2024-01-01", end: "2024-12-31", val: 95e6, form: "10-K", fp: "FY", filed: "2026-02-18", accn: "0000999102-26-000010" },
            ],
          },
        },
      },
    },
  });
  const otherTagBlockedRev = otherTagRestatedPayload.fourthQuarters?.find((entry) => entry.date === "2025-12-31" && entry.fields.includes("totalRevenue"));
  expect(otherTagBlockedRev).toBeDefined();
  expect(otherTagBlockedRev?.fourthQuarter).toBeUndefined();
  expect(otherTagRestatedPayload.quarterlyStatements.find((row) => row.date === "2025-12-31")?.unavailableFields).toContain("totalRevenue");

  // Un-restated comparative 9M filed after the 10-K uses the latest filing date used (the comparative 10-Q).
  const laterCleanNine = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2026-02-18", accn: "l1" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", filed: "2026-11-09", accn: "l2" },
  ]);
  expect(laterCleanNine.find((entry) => entry.date === "2025-12-31")).toMatchObject({ fourthQuarter: 250e6, filed: "2026-11-09" });

  // Mismatched units never subtract.
  const crossUnit = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", unit: "EUR", start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-Q", filed: "2025-11-10", accn: "u1" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2026-02-18", accn: "u2" },
  ]);
  expect(crossUnit.find((entry) => entry.date === "2025-12-31")).toBeUndefined();

  // Same filing carrying both FY and 9M derives Q4 directly.
  const sameFiling = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-09-30", val: 750e6, form: "10-K", filed: "2026-02-18", accn: "s1" },
    { concept: "Revenues", unit: "USD", start: "2025-01-01", end: "2025-12-31", val: 1_000e6, form: "10-K", filed: "2026-02-18", accn: "s1" },
  ]);
  expect(sameFiling.find((entry) => entry.date === "2025-12-31")).toMatchObject({ fourthQuarter: 250e6, filed: "2026-02-18" });

  // Restating FY2025 10-K leaves Q4 blank even when 2026 10-Qs add up and FY2026 10-K repeats FY2025 unchanged.
  const oxyWithFollowupTenK = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", start: "2024-01-01", end: "2024-09-30", val: 19_968e6, form: "10-Q", filed: "2024-11-12", accn: "k-q3-24" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 26_728e6, form: "10-K", filed: "2025-02-18", accn: "k-fy-24" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-09-30", val: 19_841e6, form: "10-Q", filed: "2025-11-10", accn: "k-q3-25" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 22_019e6, form: "10-K", filed: "2026-02-18", accn: "k-fy-25" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-12-31", val: 21_593e6, form: "10-K", filed: "2026-02-18", accn: "k-fy-25" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-03-31", val: 5_704e6, form: "10-Q", filed: "2026-05-05", accn: "k-q1-26" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-06-30", val: 10_962e6, form: "10-Q", filed: "2026-08-05", accn: "k-q2-26" },
    { concept: "Revenues", start: "2025-04-01", end: "2025-06-30", val: 5_258e6, form: "10-Q", filed: "2026-08-05", accn: "k-q2-26" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-09-30", val: 16_481e6, form: "10-Q", filed: "2026-11-09", accn: "k-q3-26" },
    { concept: "Revenues", start: "2025-07-01", end: "2025-09-30", val: 5_519e6, form: "10-Q", filed: "2026-11-09", accn: "k-q3-26" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 22_019e6, form: "10-K", filed: "2027-02-18", accn: "k-fy-26" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-12-31", val: 21_593e6, form: "10-K", filed: "2027-02-18", accn: "k-fy-26" },
    { concept: "Revenues", start: "2026-01-01", end: "2026-12-31", val: 23_000e6, form: "10-K", filed: "2027-02-18", accn: "k-fy-26" },
  ]);
  expect(oxyWithFollowupTenK.find((entry) => entry.date === "2024-12-31")?.fourthQuarter).toBeUndefined();
  expect(oxyWithFollowupTenK.find((entry) => entry.date === "2025-12-31")?.fourthQuarter).toBeUndefined();

  // Regression: original FY2025 9M (720M) + FY2025 10-K (960M) that restates FY2024, no later 9M comparatives,
  // plus an un-restated FY2026 10-K repeating FY2025's 960M unchanged -> must stay blank (never 960M - 720M = 240M).
  const repeatedAfterRestatingOriginalTenK = secFourthQuarters(["totalRevenue"], [
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 1_050e6, form: "10-K", filed: "2025-02-18", accn: "r1" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-09-30", val: 720e6, form: "10-Q", filed: "2025-11-10", accn: "r2" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 940e6, form: "10-K", filed: "2026-02-18", accn: "r3" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-12-31", val: 960e6, form: "10-K", filed: "2026-02-18", accn: "r3" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 940e6, form: "10-K", filed: "2027-02-18", accn: "r4" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-12-31", val: 960e6, form: "10-K", filed: "2027-02-18", accn: "r4" },
  ]);
  expect(repeatedAfterRestatingOriginalTenK.find((entry) => entry.date === "2025-12-31")?.fourthQuarter).toBeUndefined();

  // Successive restatements (with and without 710M FY2024 comparative in c2) and two unrelated restatements stay blank.
  const successiveCommon = [
    { concept: "Revenues", start: "2024-01-01", end: "2024-09-30", val: 800e6, form: "10-Q", filed: "2024-11-10", accn: "c0" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 1_050e6, form: "10-K", filed: "2025-02-18", accn: "c1" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-09-30", val: 720e6, form: "10-Q", filed: "2025-11-10", accn: "c2" },
    { concept: "Revenues", start: "2024-01-01", end: "2024-12-31", val: 940e6, form: "10-K", filed: "2026-02-18", accn: "c3" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-12-31", val: 960e6, form: "10-K", filed: "2026-02-18", accn: "c3" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-03-31", val: 200e6, form: "10-Q", filed: "2026-05-05", accn: "c4" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-06-30", val: 400e6, form: "10-Q", filed: "2026-08-05", accn: "c5" },
    { concept: "Revenues", start: "2025-04-01", end: "2025-06-30", val: 200e6, form: "10-Q", filed: "2026-08-05", accn: "c5" },
    { concept: "Revenues", start: "2025-01-01", end: "2025-09-30", val: 600e6, form: "10-Q", filed: "2026-11-09", accn: "c6" },
    { concept: "Revenues", start: "2025-07-01", end: "2025-09-30", val: 200e6, form: "10-Q", filed: "2026-11-09", accn: "c6" },
  ];
  expect(secFourthQuarters(["totalRevenue"], successiveCommon).find((entry) => entry.date === "2025-12-31")?.fourthQuarter).toBeUndefined();
  expect(secFourthQuarters(["totalRevenue"], [
    ...successiveCommon,
    { concept: "Revenues", start: "2024-01-01", end: "2024-09-30", val: 710e6, form: "10-Q", filed: "2025-11-10", accn: "c2" },
  ]).find((entry) => entry.date === "2025-12-31")?.fourthQuarter).toBeUndefined();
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
});

test("treats missing CapEx as zero only when the filing cash-flow statement reports no CapEx line on that basis", () => {
  const verifiedZero = parseCompanyFactsFinancialStatements({
    cik: 1933414,
    facts: {
      "us-gaap": {
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [
              { start: "2026-01-01", end: "2026-03-31", val: -39_471_000, form: "10-Q", fp: "Q1", filed: "2026-05-06", accn: "0001933414-26-000084" },
            ],
          },
        },
        NetCashProvidedByUsedInInvestingActivities: {
          units: {
            USD: [
              { start: "2026-01-01", end: "2026-03-31", val: -44_943_000, form: "10-Q", fp: "Q1", filed: "2026-05-06", accn: "0001933414-26-000084" },
            ],
          },
        },
      },
    },
  });
  expect(verifiedZero.quarterlyStatements[0]?.capitalExpenditure).toBe(0);
  expect(verifiedZero.quarterlyStatements[0]?.freeCashFlow).toBe(-39_471_000);

  // Comparative CapEx in the same filing or missing cash-flow statement must keep FCF unknown.
  const partialOrNoCf = parseCompanyFactsFinancialStatements({
    cik: 1234567,
    facts: {
      "us-gaap": {
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [
              { start: "2026-01-01", end: "2026-03-31", val: 50e6, form: "10-Q", fp: "Q1", filed: "2026-05-05", accn: "0001234567-26-000010" },
              { start: "2027-01-01", end: "2027-03-31", val: 60e6, form: "10-Q", fp: "Q1", filed: "2027-05-05", accn: "0001234567-27-000010" },
            ],
          },
        },
        NetCashProvidedByUsedInInvestingActivities: {
          units: {
            USD: [
              { start: "2026-01-01", end: "2026-03-31", val: -10e6, form: "10-Q", fp: "Q1", filed: "2026-05-05", accn: "0001234567-26-000010" },
            ],
          },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: {
            USD: [
              { start: "2025-01-01", end: "2025-03-31", val: 12e6, form: "10-Q", fp: "Q1", filed: "2026-05-05", accn: "0001234567-26-000010" },
            ],
          },
        },
      },
    },
  });
  expect(partialOrNoCf.quarterlyStatements.find((r) => r.date === "2026-03-31")?.freeCashFlow).toBeUndefined();
  expect(partialOrNoCf.quarterlyStatements.find((r) => r.date === "2027-03-31")?.freeCashFlow).toBeUndefined();
});
