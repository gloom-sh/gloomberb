import { describe, expect, test } from "bun:test";
import { todaysRatioPricing } from "../../plugins/builtin/equities/ticker-detail/financials/ratios";
import { sessionQuotes } from "../../test-support/test-fixture-session-quotes";
import { createValuationCurrencyContext } from "../../time-series/valuation-currency";
import type { FinancialStatement, TickerFinancials } from "../../types/financials";
import { balanceSheetRateWanted, enterpriseValueBridgeNote, listingEnterpriseValue, type ListingEnterpriseValue } from "./listing-enterprise-value";

const financials = (fundamentals: TickerFinancials["fundamentals"]): TickerFinancials =>
  ({ fundamentals, annualStatements: [], quarterlyStatements: [], priceHistory: [] });
const bridgeNote = (read: ListingEnterpriseValue, locale = "en") => read.kind === "value" ? enterpriseValueBridgeNote(read, locale) : null;

test("a served EV moves by the market cap the views show in place of the one it was measured on, and is N/M at or below zero", () => {
  // HF Sinclair: a 14,300 EV on a 14,700 cap, beside the 171.37 shares shown x 92.35 = 15,826.
  const quote = { ...sessionQuotes("DINO", { listingExchangeName: "NYSE" }).regular, price: 92.35, currency: "USD" };
  const served = (enterpriseValue: number): TickerFinancials => ({ ...financials({ enterpriseValue, marketCap: 14_700, sharesOutstanding: 171.37,
    marketCapCurrency: "USD", financialCurrency: "USD" }), quote });
  const read = listingEnterpriseValue(served(14_300));
  expect(read).toMatchObject({ kind: "value", basis: "served", currency: "USD" });
  expect(read.kind === "value" ? read.value : NaN).toBeCloseTo(14_300 + 15_826 - 14_700, 0);
  // Net cash: a 300 EV on that 14,700 cap is below zero at 80, where 171.37 shares are 13,710: N/M, as the screener says it,
  // and FA's newest column says N/M too rather than reading cap plus net debt in its place.
  const negative = { ...served(300), quote: { ...quote, price: 80 } };
  expect(listingEnterpriseValue(negative)).toEqual({ kind: "not-meaningful", reason: "Enterprise value at the market cap shown is not positive" });
  const ttm = { date: "TTM", currency: "USD", ebitda: 2_000, totalDebt: 5_000, cashAndCashEquivalents: 100, ordinarySharesNumber: 171.37 } as FinancialStatement;
  expect(todaysRatioPricing(negative, createValuationCurrencyContext(negative), ttm, "2026-12-01")).toMatchObject({ enterpriseValue: "not-meaningful" });
});

test("an EV off its balance sheet is market cap + debt - cash at the regular close, and an insurer's or a bank's is n/m", () => {
  // After hours: printed 210 after a 200 close; the cap, the EV and its check were measured at the print.
  const quote = { ...sessionQuotes("TEST", { listingExchangeName: "NYSE" }).weekend, price: 210, regularClose: 200 };
  const check = { status: "differs" as const, source: 1_900, currency: "USD", marketCap: 2_100, totalDebt: 100, cash: 50, computed: 2_150 };
  const fundamentals = { enterpriseValue: 1_900, enterpriseValueCheck: check, marketCap: 2_100, sharesOutstanding: 10, trailingPE: 21, eps: 10,
    financialCurrency: "USD", marketCapCurrency: "USD" };
  expect(listingEnterpriseValue({ ...financials(fundamentals), quote })).toMatchObject({ kind: "value", value: 2_050 });
  for (const industry of ["Insurance - Life", "Banks - Diversified"]) {
    expect(listingEnterpriseValue({ ...financials(fundamentals), profile: { industry }, quote }).kind).toBe("not-meaningful");
  }
  // Evercore, Tradeweb, Houlihan Lokey: an EV that measures the business.
  expect(listingEnterpriseValue({ ...financials(fundamentals), profile: { industry: "Capital Markets" }, quote })).toMatchObject({ kind: "value", value: 2_050 });
});

describe("an EV the source withdrew", () => {
  const withdrawn = { enterpriseValue: undefined, unavailableFields: ["enterpriseValue" as const], marketCap: 195_000,
    financialCurrency: "HKD", marketCapCurrency: "HKD" };
  // Pop Mart: CNY statements under an HKD cap, converted at our CNY/HKD close on the balance sheet's date.
  const rate = { from: "CNY", to: "HKD", date: "2026-06-30", rate: 1.2, closeDate: "2026-06-30" };
  const halfYears = (sheet: Partial<FinancialStatement>, extra: Partial<TickerFinancials> = {}): TickerFinancials => ({
    fundamentals: { ...withdrawn, ttmConversion: { from: "CNY", rate: 1.3, asOf: "2026-11-11" },
      enterpriseValueCheck: { status: "withdrawn", source: 104_900, currency: "HKD", convertedFrom: "CNY", reason: "Source EV is converted from CNY" } },
    annualStatements: [{ date: "2024-12-31", currency: "CNY" }, { date: "2025-12-31", currency: "CNY" }] as FinancialStatement[],
    quarterlyStatements: [{ date: "2025-06-30", currency: "CNY", cashAndCashEquivalents: 11_900 },
      { date: "2026-06-30", currency: "CNY", capitalLeaseObligations: 3_700, ...sheet }] as FinancialStatement[],
    priceHistory: [], balanceSheetRate: rate, ...extra,
  });
  const NOW = Date.parse("2026-12-01T00:00:00Z");

  test("is market cap + debt - cash from the bridge Gloom Cloud served beside it, minority interest in", () => {
    const check = { status: "withdrawn" as const, source: 6_000, currency: "USD", marketCap: 2_000, totalDebt: 100, cash: 50, computed: 2_050,
      minorityAndPreferred: 30, balanceSheetDate: "2026-06-30", fx: { from: "EUR", rate: 1.1 } };
    const read = (enterpriseValueCheck: NonNullable<TickerFinancials["fundamentals"]>["enterpriseValueCheck"]) => listingEnterpriseValue(financials({
      enterpriseValue: undefined, unavailableFields: ["enterpriseValue"], enterpriseValueCheck, marketCap: 2_000, financialCurrency: "USD", marketCapCurrency: "USD" }));
    expect(read(check)).toMatchObject({ kind: "value", value: 2_080, basis: "computed", bridge: { sheetDate: "2026-06-30" } });
    expect(bridgeNote(read(check))).toContain("(balance sheet 2026-06-30, EUR/USD 1.1000 at its date's close)");
    // Its balance sheet is not among the statements here: its cash is called cash, and a minority interest it did not
    // serve is named as not added, never counted as zero.
    const { minorityAndPreferred: _, ...noMinority } = check;
    expect(read(noMinority)).toMatchObject({ kind: "value", value: 2_050 });
    expect(bridgeNote(read(noMinority))).toContain(" - cash 50 (balance sheet");
    expect(bridgeNote(read(noMinority))).toEndWith("; that balance sheet is not among the statements here, so its minority interest is not added.");
  });

  test("is built from the latest balance sheet at our close on its date, leases and minority interest in, in either language", () => {
    const read = listingEnterpriseValue(halfYears({ totalDebt: 0, cashCashEquivalentsAndShortTermInvestments: 14_000,
      totalEquityGrossMinorityInterest: 23_300, commonStockEquity: 23_000 }), NOW);
    // 195,000 + (0 + 3,700 - 14,000 + 300) x 1.2 = 183,000, never at the trailing figures' 1.3
    expect(read).toMatchObject({ kind: "value", value: 183_000, bridge: { sheetDate: "2026-06-30" } });
    expect(bridgeNote(read)).toBe("EV 183k HKD is market cap 195k + total debt 0 + leases 4.4k - cash and short-term investments 16.8k"
      + " + minority interest and preferred equity 360 (balance sheet 2026-06-30, CNY/HKD 1.2000 at the 2026-06-30 close),"
      + " in place of the provider's 104.9k, which failed validation against it.");
    expect(bridgeNote(read, "zh-CN")).toStartWith("EV 18.3万 HKD");
    expect(bridgeNote(read, "zh-TW")).toStartWith("EV 18.3萬 HKD");
  });

  test("adds the market cap the reports show at the quote, not a cached snapshot's, whichever bridge it is", () => {
    // The snapshot was read at a 195,000 cap; the quote now prices 1,333 shares at 145: 193,285, the Market Cap `fundamentals` prints.
    const quote = { ...sessionQuotes("9992", { currency: "HKD", instrumentType: "EQUITY" }).regular, price: 145 };
    const sheet = { totalDebt: 0, cashCashEquivalentsAndShortTermInvestments: 14_000, totalEquityGrossMinorityInterest: 23_300, commonStockEquity: 23_000 };
    const live = (data: TickerFinancials): TickerFinancials => ({ ...data, quote, fundamentals: { ...data.fundamentals, sharesOutstanding: 1_333 } });
    // 193,285 + (0 + 3,700 - 14,000 + 300) x 1.2 = 181,285
    expect(listingEnterpriseValue(live(halfYears(sheet)), NOW)).toMatchObject({ kind: "value", value: 181_285, bridge: { marketCap: 193_285 } });
    // Gloom Cloud's bridge computed at its own read of the cap keeps its debt, cash and rate, and takes the same cap.
    const served = halfYears(sheet);
    served.fundamentals!.enterpriseValueCheck = { ...served.fundamentals!.enterpriseValueCheck!, marketCap: 195_000, totalDebt: 0, leases: 4_440,
      cash: 16_800, computed: 182_640, minorityAndPreferred: 360, balanceSheetDate: "2026-06-30", fx: { from: "CNY", rate: 1.2 } };
    expect(listingEnterpriseValue(live(served), NOW)).toMatchObject({ kind: "value", value: 181_285, bridge: { marketCap: 193_285 } });
  });

  test("reads the borrowings from the debt-and-lease lines of a sheet with no total debt, and names cash alone and a missing minority line", () => {
    const read = listingEnterpriseValue(halfYears({ longTermDebtAndCapitalLeaseObligation: 3_060, currentDebtAndCapitalLeaseObligation: 640,
      cashAndCashEquivalents: 14_000 }), NOW);
    // 195,000 + (0 + 3,700 - 14,000) x 1.2 = 182,640
    expect(read).toMatchObject({ kind: "value", value: 182_640 });
    expect(bridgeNote(read)).toContain(" - cash 16.8k (balance sheet");
    expect(bridgeNote(read)).toEndWith("; the balance sheet has no minority interest line, so none is added.");
    // Lines short of the leases they hold are not read as borrowings.
    expect(listingEnterpriseValue(halfYears({ longTermDebtAndCapitalLeaseObligation: 1_000, currentDebtAndCapitalLeaseObligation: 640,
      cashCashEquivalentsAndShortTermInvestments: 14_000 }), NOW)).toEqual({ kind: "unavailable", needs: "total debt on the 30 Jun 2026 balance sheet" });
  });

  test("a home line of a US GAAP filer bridges as its receipt does: newest sheet, operating leases out, cash with investments", () => {
    // 9988 on HKEX: rows stating BABA's standard, a lease line only on the older sheet, as Alibaba's interims have none.
    const homeLine = (sheet: Partial<FinancialStatement>, standard?: "us-gaap") => {
      const data = halfYears(sheet);
      const stamp = (rows: FinancialStatement[]) => rows.map((row) => ({ ...row, ...standard ? { accountingStandard: standard } : {} }));
      data.quarterlyStatements = stamp([{ date: "2025-06-30", currency: "CNY", capitalLeaseObligations: 3_700, totalDebt: 0,
        cashCashEquivalentsAndShortTermInvestments: 12_000 } as FinancialStatement, { date: "2026-06-30", currency: "CNY", ...sheet } as FinancialStatement]);
      data.annualStatements = stamp(data.annualStatements);
      return data;
    };
    const sheet = { totalDebt: 1_000, cashCashEquivalentsAndShortTermInvestments: 14_000 };
    // 195,000 + (1,000 - 14,000) x 1.2 = 179,400: no leases on a US GAAP filer's sheet, whichever listing.
    expect(listingEnterpriseValue(homeLine(sheet, "us-gaap"), NOW)).toMatchObject({ kind: "value", value: 179_400, bridge: { leases: 0, sheetDate: "2026-06-30" } });
    // Rows stating no standard read as IFRS, and the newest sheet without its lease line is no bridge.
    expect(listingEnterpriseValue(homeLine(sheet), NOW)).toEqual({ kind: "unavailable", needs: "lease liabilities on the 30 Jun 2026 balance sheet" });
    // Cash alone where an earlier sheet reports cash with investments is a missing line, never the cash total.
    const cashOnly = homeLine({ totalDebt: 1_000, cashAndCashEquivalents: 9_000 }, "us-gaap");
    expect(listingEnterpriseValue(cashOnly, NOW)).toEqual({ kind: "unavailable", needs: "cash on the 30 Jun 2026 balance sheet" });
    // An earlier total that is its cash, as for a filer with no short-term investments, makes cash alone the line:
    // 195,000 + (1,000 - 9,000) x 1.2 = 185,400.
    cashOnly.quarterlyStatements[0] = { ...cashOnly.quarterlyStatements[0]!, cashAndCashEquivalents: 12_000 };
    expect(listingEnterpriseValue(cashOnly, NOW)).toMatchObject({ kind: "value", value: 185_400, bridge: { cash: 10_800, cashBasis: "cash" } });
    // Only the sheet before says so: investments on a sheet years back leave cash alone the line, as they say nothing of
    // today's. Annual rows without cash lines (2024-12-31, 2025-12-31) are no sheet before.
    const yearsBack = { date: "2022-06-30", currency: "CNY", cashAndCashEquivalents: 5_000, cashCashEquivalentsAndShortTermInvestments: 20_000 } as FinancialStatement;
    cashOnly.quarterlyStatements = [yearsBack, ...cashOnly.quarterlyStatements];
    expect(listingEnterpriseValue(cashOnly, NOW)).toMatchObject({ kind: "value", value: 185_400, bridge: { cashBasis: "cash" } });
    cashOnly.quarterlyStatements[1] = { ...cashOnly.quarterlyStatements[1]!, cashAndCashEquivalents: undefined };
    expect(listingEnterpriseValue(cashOnly, NOW)).toEqual({ kind: "unavailable", needs: "cash on the 30 Jun 2026 balance sheet" });
  });

  test("refuses a sheet without our close on its date, one that states no currency, and one older than 550 days, saying why", () => {
    const sheet = { totalDebt: 0, cashCashEquivalentsAndShortTermInvestments: 14_000 };
    const noRate = halfYears(sheet, { balanceSheetRate: undefined });
    expect(listingEnterpriseValue(noRate, NOW)).toEqual({ kind: "unavailable", needs: "the CNY/HKD close on 30 Jun 2026" });
    expect(balanceSheetRateWanted(noRate)).toEqual({ from: "CNY", to: "HKD", date: "2026-06-30" });
    expect(listingEnterpriseValue(halfYears({ ...sheet, currency: "" }), NOW))
      .toEqual({ kind: "unavailable", needs: "the currency of the 30 Jun 2026 balance sheet, which states none" });
    expect(listingEnterpriseValue(halfYears(sheet), NOW).kind).toBe("value");
    expect(listingEnterpriseValue(halfYears(sheet), Date.parse("2028-01-10T00:00:00Z"))).toEqual({ kind: "unavailable",
      needs: "a balance sheet from the last 550 days; the latest is 30 Jun 2026" });
  });
});
