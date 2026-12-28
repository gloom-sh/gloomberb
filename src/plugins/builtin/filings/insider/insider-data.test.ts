import { describe, expect, test } from "bun:test";
import type { DataProvider, SecFilingItem } from "../../../../types/data-provider";
import type { HeadlessPaneRow } from "../../../../types/headless";
import { MISSING_VALUE } from "../../../../utils/format";
import { insiderWeeklyActivity } from "./activity-chart";
import { withInsiderBaseValues } from "./base-values";
import { loadParsedInsiderFilings } from "./client";
import { parseForm4Xml } from "./insider-data";
import { insiderEmptyNotice } from "./issuer";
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

  // Every way a note names a currency is in price-currency.test.ts.
  test("a price has a dollar value only where it is in dollars", () => {
    const range = "Sold in multiple transactions at prices denominated in Hong Kong dollars ranging from HK$43.68 to HK$44.44, inclusive.";
    expect(read({ shares: 1_247_000, price: 5.63, note: range })).toMatchObject({ totalValue: 1_247_000 * 5.63 });
    expect(read({ shares: 100, price: 33.4, note: "Price in Hong Kong dollars." }).priceCurrency).toBe("HKD");
    // Total proceeds in the price column: neither the euro price nor its dollars.
    const proceeds = "Sold at EUR 26.31 per share. Sale proceeds denominated in USD (conversion rate 1 EUR=$1.0707).";
    expect(read({ shares: 100, price: 56_340, note: proceeds })).toMatchObject({ priceCurrency: null, totalValue: null });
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
