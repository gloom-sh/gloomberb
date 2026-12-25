import { describe, expect, test } from "bun:test";
import type { DataProvider, SecFilingItem } from "../../../../types/data-provider";
import type { HeadlessPaneRow } from "../../../../types/headless";
import { MISSING_VALUE } from "../../../../utils/format";
import { insiderWeeklyActivity } from "./activity-chart";
import { withInsiderBaseValues } from "./base-values";
import { loadParsedInsiderFilings } from "./client";
import { parseForm4Xml } from "./insider-data";
import { insiderEmptyNotice } from "./issuer";
import { readFiledPrice } from "./price-currency";
import { buildInsiderSummaryFigures, parseInsiderFiling } from "./model";
import { buildInsiderColumns, buildInsiderTableRows } from "./table-model";

const LI_AUTO = "1791706";
const REGENERON = "872589";

interface Line {
  title?: string;
  code?: string;
  shares: number;
  price: number;
  /** The footnote the price cites. */
  note?: string;
}

/** A Form 4 with one sale a line, unless the line says otherwise. */
function form4(issuer: string, lines: Line[]): string {
  return `<ownershipDocument><documentType>4</documentType>
    <issuer><issuerCik>000${issuer}</issuerCik></issuer>
    <reportingOwner><reportingOwnerId><rptOwnerCik>1</rptOwnerCik><rptOwnerName>Wang Xing</rptOwnerName></reportingOwnerId></reportingOwner>
    <nonDerivativeTable>${lines.map(({ title = "Class A ordinary shares", code = "S", shares, price }, index) => `<nonDerivativeTransaction>
      <securityTitle><value>${title}</value></securityTitle><transactionDate><value>2026-12-17</value></transactionDate>
      <transactionCoding><transactionCode>${code}</transactionCode></transactionCoding>
      <transactionAmounts><transactionShares><value>${shares}</value></transactionShares>
        <transactionPricePerShare><value>${price}</value><footnoteId id="F${index}"/></transactionPricePerShare>
      </transactionAmounts></nonDerivativeTransaction>`).join("")}</nonDerivativeTable>
    <footnotes>${lines.map(({ note = "" }, index) => `<footnote id="F${index}">${note}</footnote>`).join("")}</footnotes>
  </ownershipDocument>`;
}

function filing(form: string, accessionNumber: string, filingDate = "2026-12-18"): SecFilingItem {
  return { form, accessionNumber, filingDate: new Date(`${filingDate}T00:00:00Z`), cik: LI_AUTO, filingUrl: "" };
}

describe("Form 4 prices and values", () => {
  const read = (line: Line) => parseForm4Xml(form4(LI_AUTO, [line]))[0]!;

  test("the notes say which currency a price is in", () => {
    const cases: Array<[price: number, note: string, currency: string | null | undefined]> = [
      [5.63, "Sold in multiple transactions at prices denominated in Hong Kong dollars ranging from HK$43.68 to HK$44.44, inclusive.", undefined],
      [4.27, "Executed on the Hong Kong Stock Exchange at the price of HK$33.40 per Class A ordinary share, which was converted to U.S. dollars using an exchange rate of 7.83.", undefined],
      [70.14, "Translated from New Taiwan dollars, NT$2,286, at the rate of NT$32.592 to US$1.", undefined],
      [2330, "The price is NT$2,330 per share.", "TWD"],
      [33.4, "Price in Hong Kong dollars.", "HKD"],
      // Total proceeds in the price column: neither the euro price nor its dollars.
      [56_340, "Sold at EUR 26.31 per share. Sale proceeds denominated in USD (conversion rate 1 EUR=$1.0707).", null],
      [412.5, "A weighted average price, from $411.90 to $413.02.", undefined],
      [45.4, "Sold in multiple trades at prices from 45.00 to 45.99, under a Rule 10b5-1 plan adopted on March 14, 2026.", undefined],
      // The digits of a rule, a date, a section or a count are no price in dollars.
      [5.4, "Sold on the Toronto Stock Exchange in Canadian dollars pursuant to a Rule 10b5-1 plan.", "CAD"],
      [4.5, "The shares were sold in Hong Kong dollars on 2026-06-29.", "HKD"],
      [3.8, "The shares were sold in Hong Kong dollars on June 29 and 30, 2026.", "HKD"],
      [2, "Sold in Hong Kong dollars. The reporting person is subject to Sections 13 and 16.", "HKD"],
      [80, "Sold at prices in Canadian dollars, in lots ranging from 100 to 120 shares.", "CAD"],
      [14.24, "Sold at prices denominated in Hong Kong dollars ranging from 110.70 to 112.40, inclusive.", undefined],
      // COP is ConocoPhillips too: a code is a currency beside a figure or where the words say so.
      [10.2, "Executed in multiple trades at prices ranging from $10.00 to $10.50 for COP.", undefined],
      [100, "Phantom units that settle in COP common stock under the COP 2014 Omnibus Stock Plan.", undefined],
      [100, "Delivered on the terms set forth in the SVC Award.", undefined],
      [100, "Sold by KMF 2020 LLC and the Zheng Yuan 2019 Trust.", undefined],
      [2_400, "The price is in Yen.", "JPY"],
      [18, "Sold in CAD Dollars.", "CAD"],
      [45_000, "Sold at COP 45,000 per share.", "COP"],
      [0.55, "Purchased in CAD at a price of CAD $0.55 per share.", "CAD"],
      // A letter is part of a dollar sign only in capitals and joined to it.
      [10, "Shares bought at a $10.00 per share price in the public offering.", undefined],
      [12, "Purchased in the Issuer's $12.00 per share offering.", undefined],
      [25, "Conversion of Series A $25.00 preferred stock.", undefined],
      [10, "The price is reported in U.S$.", undefined],
      [0.28, "Purchased at Cdn$0.28 per unit.", "CAD"],
      // A par value is no price, and one figure in two currencies does not say which is.
      [2, "Price of a common share, par value CHF 1.50 per share, sold on a Swiss exchange.", undefined],
      [0.1, "One share at $0.10 CDN per share with one warrant good for two years at $0.10 USD.", null],
      // A sentence that declares the currency settles it, whatever rate or other figure follows.
      [2330, "The price is in New Taiwan dollars. Exchange rate: NT$32.5 to US$1.", "TWD"],
      [20, "Represents Canadian dollars. Option exercise price C$18.00.", "CAD"],
      // A rate alone, or another amount that would convert, does not make a named currency dollars.
      [142.39, "Sold in New Israeli Shekels (ILS). The exchange rate in effect on the transaction date was 3.327 ILS to $1.000.", "ILS"],
      [2350, "Shares were sold on the Tokyo Stock Exchange in Japanese yen. The exchange rate on the transaction date was 150 yen per US$1.", "JPY"],
      [5, "The price is in Canadian dollars per share. The exchange rate was C$1.38 = US$1.", "CAD"],
      [0.55, "Purchased in a private placement in Canadian dollars. Each unit is one share and one warrant exercisable at C$0.75.", "CAD"],
      [10.5, "Sold in euros. The holder's average cost was EUR 9.80.", "EUR"],
      [9.6, "Sold in pounds sterling on the London Stock Exchange. The next tranche vests at GBP 8.00.", "GBP"],
      [4.6, "Sold in Hong Kong dollars. The placing price in the prior offering was HK$36.00.", "HKD"],
      [13.8, "Sold on the TSX at C$13.80 per share. The exchange rate was C$1.38 = US$1.", "CAD"],
      [2330, "The price reported in Column 4 is in New Taiwan dollars. The exchange rate was NT$32.5 to US$1.00.", "TWD"],
      [2330, "The price is in New Taiwan dollars and the exchange rate is NT$32.5 to US$1.", "TWD"],
      [2330, "The price is in New Taiwan dollars per share. Exchange rate: NT$32.5 to US$1.", "TWD"],
      [9.63, "Bought in pounds sterling. The award value was converted to U.S. dollars.", "GBP"],
      // The price itself does, in dollars or at the rate, and so does a note that says it was converted.
      [10, "Sold on the TSX at a weighted average price of C$13.80 per share. The exchange rate was C$1.38 = US$1.", undefined],
      [41.93, "Sold in Australian dollars, for US$41.93 per share.", undefined],
      [9.1, "Sold in euros and converted to U.S. dollars at the day's rate.", undefined],
      // Words of dollars that may be another price's settle nothing.
      [7.07, "Price in New Zealand dollars. Prices on earlier Form 4 filings were reported in U.S. dollars.", null],
      [45.1, "Sold on the TSX at CA$45.10.", "CAD"],
      [45.1, "Sold at Can$45.10 per share.", "CAD"],
      // Stock, cash and plain dollars are no other currency.
      [12, "Denominated in the Company's common stock.", undefined],
      [12, "Paid in Class A Common Stock.", undefined],
      [12, "Denominated in cash.", undefined],
      [12, "The price is denominated in dollars.", undefined],
    ];
    for (const [price, note, currency] of cases) expect([note, read({ shares: 100, price, note }).priceCurrency]).toEqual([note, currency]);
    expect(read({ shares: 100, price: 56_340, note: cases[5]![1] }).totalValue).toBeNull();
    expect(read({ shares: 1_247_000, price: 5.63, note: cases[0]![1] }).totalValue).toBe(1_247_000 * 5.63);
  });

  test("a price in dollars beside another currency rests on what the note says of it", () => {
    const evidence = (note: string, price: number) => readFiledPrice(note, price).evidence;
    expect(evidence("Sold in Australian dollars, for US$41.93 per share.", 41.93)).toBe("usd-amount");
    expect(evidence("Sold in euros and converted to U.S. dollars at the day's rate.", 9.1)).toBe("said-converted");
    expect(evidence("Sold on the TSX at C$13.80 per share. The exchange rate was C$1.38 = US$1.", 10)).toBe("price-converted");
    expect(evidence("The price is in Canadian dollars per share. The exchange rate was C$1.38 = US$1.", 5)).toBe("currency");
    expect(evidence("The price is in yen. It was converted from euros to U.S. dollars.", 9.1)).toBe("unsettled");
    expect(evidence("Sold at $10.00 per share.", 10)).toBeNull();
  });

  test("ordinary shares are not valued at a depositary receipt's price", () => {
    const perReceipt = "The price reported is the price per American Depositary Share (\"ADS\"). Each ADS represents sixty ordinary shares.";
    expect(read({ shares: 74_280, price: 26.76, note: perReceipt })).toMatchObject({ shares: 74_280, pricePerShare: 26.76, totalValue: null });
    // So does a count of the shares behind receipts; the receipt's own line, and a note that gives the ordinary share's price too, keep theirs.
    expect(read({ title: "Ordinary Shares (represented by American Depositary Shares)", shares: 74_280, price: 26.76, note: perReceipt }).totalValue).toBeNull();
    expect(read({ title: "American Depositary Shares", shares: 1_238, price: 26.76, note: perReceipt }).totalValue).toBe(1_238 * 26.76);
    expect(read({ shares: 1_000, price: 0.4112, note: "US$0.4112 per Ordinary Share, or US$2.06 per ADS." }).totalValue).toBe(1_000 * 0.4112);
    // No note says so here, but the list's summary does.
    const item = filing("4", "a");
    const xml = form4(LI_AUTO, [{ shares: 692_992, price: 94.92 }, { code: "F", shares: 10, price: 12 }]);
    const form4Summary = { ownerName: "", issuerName: "", issuerTicker: null, issuerCik: LI_AUTO, code: "S", side: "sell" as const, shares: 692_992, price: null, valueNote: "A receipt's price." };
    expect(parseInsiderFiling({ ...item, form4: form4Summary }, xml).map(({ transaction }) => transaction!.totalValue)).toEqual([null, 120]);
  });

  test("receipts and ordinary shares are named apart and never one sum", () => {
    const parsed = parseInsiderFiling(filing("4", "a"), form4(LI_AUTO, [
      { shares: 1_000, price: 5.63 },
      { title: "American Depositary Shares", shares: 100, price: 11.3 },
      { shares: 500, price: 44, note: "Price in Hong Kong dollars." },
    ]));
    expect(insiderWeeklyActivity(parsed)).toEqual([]);
    expect(insiderWeeklyActivity(parsed.slice(0, 1))).toHaveLength(1);
    // Dollars and Hong Kong dollars are no one value either.
    expect(buildInsiderSummaryFigures(parsed, Date.parse("2026-12-25"))!.totals.map(({ shares, knownValue }) => [shares, knownValue])).toEqual([[1_500, false], [100, true]]);
    expect(buildInsiderTableRows(parsed, true).map(({ security, currency }) => [security, currency])).toEqual([["Class A ord.", "USD"], ["ADS", "USD"], ["Class A ord.", "HKD"]]);
    // A domestic filer's ordinary shares (an Irish plc's) are its listed stock.
    expect(buildInsiderTableRows(parsed.slice(0, 1))[0]!.security).toBeNull();
    // On a pane too narrow for both, a count never stands without saying of what.
    for (let width = 30; width < 110; width += 1) {
      const columns = buildInsiderColumns(width, buildInsiderTableRows(parsed, true)).map(({ id }) => id);
      expect(columns.includes("security") || !columns.includes("shares")).toBe(true);
    }
  });
});

describe("Form 4 values in another base currency", () => {
  test("only dollars stand under a USD heading", async () => {
    const client = { getCloudHistory: async () => { throw new Error("no closes"); } } as never;
    const row = { transactionDate: "2026-12-17", pricePerShare: 5.63, totalValue: 5_600_000 };
    const cells = async (rows: HeadlessPaneRow[]) => {
      const read = await withInsiderBaseValues(rows, "CAD", client);
      return read.columns!.map(({ header, key, format }) => [header, ...read.rows.map((entry) => format!(entry[key], entry))]);
    };
    expect(await cells([row])).toEqual([["Price (USD)", "5.63"], ["Value (USD)", "5.6M"]]);
    expect(await cells([row, { ...row, currency: "HKD" }, { ...row, currency: null, totalValue: null }]))
      .toEqual([["Price", "$5.63", "HK$5.63", "5.63"], ["Value", "$5.6M", "HK$5.6M", MISSING_VALUE]]);
  });
});

describe("a foreign private issuer's Form 4s", () => {
  const load = (documents: Record<string, string | null>) => loadParsedInsiderFilings({
    getSecFilings: async () => [filing("6-K", "report"), ...Object.keys(documents).map((accession) => filing("4", accession))],
    getSecFilingContent: async (item: SecFilingItem) => {
      const document = documents[item.accessionNumber];
      if (!document) throw new Error("unread");
      return document;
    },
  } as unknown as DataProvider, "LI", { limit: 20 });
  const own = form4(LI_AUTO, [{ shares: 1_661_600, price: 5.71 }]);
  const other = form4(REGENERON, [{ title: "Common Stock", shares: 10, price: 700 }]);

  test("its insiders' are read, and those it filed as an owner of another company are not", async () => {
    const { parsed, foreignPrivateIssuer } = await load({ own, other });
    expect(parsed.map(({ filing: { accessionNumber } }) => accessionNumber)).toEqual(["own"]);
    expect(foreignPrivateIssuer).toBe(true);
  });

  test("none of its own says why, and an unread one is not none", async () => {
    for (const documents of [{}, { other }] as Array<Record<string, string>>) expect(await load(documents)).toEqual({ parsed: [], foreignPrivateIssuer: true, noFilings: false });
    expect((await load({ other, unread: null })).parsed.map(({ transaction }) => transaction)).toEqual([null]);
    expect(insiderEmptyNotice(true)).toContain("before 18 March 2026 they were not required to file");
    expect(insiderEmptyNotice(false)).toBe("No Form 4 insider filings.");
  });
});
