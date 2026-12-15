import { expect, test } from "bun:test";
import type { HolderData, HolderRecord } from "../../../../types/financials";
import { holderStakeFooterText } from "./format";
import { indexedHolderUnits, withIndexedHolders } from "./index-holders";
import { holderPercentBasisNotes, holderReportColumns, holderReportRows } from "./report-rows";
import { buildColumns, HOLDER_COLUMN_DROP_ORDER, holderPeriodShown } from "./table-model";
import { fitColumnsToWidth, getTableWidth } from "../../../../components/ui/table-layout";
import { buildOverviewStats, implausibleFloatNote } from "../../equities/ticker-detail/overview/model";

const legacy: HolderRecord = {
  name: "BERKSHIRE HATHAWAY INC", ownerType: "institution", reportDate: "2026-06-30",
  shares: 34_249_183, value: 13_049_623_329, percentHeld: 0.0827018,
};
const verified: HolderRecord = {
  ...legacy, shareBasis: "ordinary", percentHeldBasis: {
    asOf: "2026-06-30", sharesOutstanding: 385_634_049, shareBasis: "ordinary", filingUrl: "https://www.sec.gov/Archives/edgar/data/896159/000089615926000017/cb-20260630.htm",
  },
};

test("HDS and holders preserve the position while requiring a dated, matching denominator", () => {
  const data: HolderData = { symbol: "CB", currency: "USD", holders: [legacy, verified, { ...verified, shareBasis: "depositary_receipt" }, { ...verified, reportDate: "2026-09-30" }] };
  const rows = holderReportRows(data);
  expect(rows.map(({ percentHeld }) => percentHeld)).toEqual([null, 8.88127, null, null]);
  expect(rows[1]).toMatchObject({ shares: legacy.shares, percentHeldBasis: verified.percentHeldBasis });
  expect(rows[0]).toMatchObject({ shares: legacy.shares, percentHeldBasis: null });
});

test("a count filed a few days from the report date is a basis, and the pane and report say its date", () => {
  // A fiscal quarter that ends days before the 13F quarter: the count is the issuer's at its own period end.
  const fiscal: HolderRecord = { ...verified, reportDate: "2026-09-30", percentHeldBasis: { ...verified.percentHeldBasis!, asOf: "2026-09-26" } };
  const rows = holderReportRows({ symbol: "CB", currency: "USD", holders: [fiscal] });
  expect(rows[0]?.percentHeld).toBe(8.88127);
  expect(holderStakeFooterText([fiscal])).toBe("HELD on shares out 2026-09-26");
  expect(holderPercentBasisNotes(rows)).toEqual(["Held uses 385,634,049 common shares outstanding on 2026-09-26, as filed, for holdings at 2026-09-30."]);
  expect(holderStakeFooterText([verified])).toBeNull();
  // A count from another quarter is no basis.
  expect(holderReportRows({ symbol: "CB", currency: "USD", holders: [{ ...fiscal, reportDate: "2026-12-31" }] })[0]?.percentHeld).toBeNull();
});

test("with no stake on any row, HELD is left out of the pane and the report and said once", () => {
  const rows = holderReportRows({ symbol: "CB", currency: "USD", holders: [legacy] });
  expect(holderReportColumns(rows, "USD").map(({ key }) => key)).not.toContain("percentHeld");
  expect(holderPercentBasisNotes(rows)).toEqual(["Held is not shown: no share count filed for this security near the report date."]);
  expect(holderStakeFooterText([legacy])).toBe("no HELD: no filed share count near the period");
  expect(buildColumns(80, false, false).map(({ id }) => id)).not.toContain("percentHeld");
  expect(holderReportColumns(holderReportRows({ symbol: "CB", currency: "USD", holders: [verified] }), "USD").map(({ key }) => key)).toContain("percentHeld");
});

test("holders of one period give the PERIOD column's room to their names", () => {
  const onePeriod = [{ reportDate: "2026-09-30" }, { reportDate: "2026-09-30" }];
  expect(holderPeriodShown(onePeriod)).toBe(false);
  expect(holderPeriodShown([...onePeriod, { reportDate: "2026-06-30" }])).toBe(true);
  // A dated row beside an undated one, and a lone row, keep the column, as the table draws them.
  expect(holderPeriodShown([{ reportDate: "2026-09-30" }, {}])).toBe(true);
  expect(holderPeriodShown([{ reportDate: "2026-09-30" }])).toBe(true);

  const dated = buildColumns(100, true, true);
  const undated = buildColumns(100, true, true, { showPeriod: false });
  expect(undated.map(({ id }) => id)).not.toContain("reportDate");
  expect(undated[0]!.width - dated[0]!.width).toBe(11);
  expect(getTableWidth(undated)).toBeLessThanOrEqual(100);
});

test("where every figure would cut the names, the share change leaves first on a table that fits its columns", () => {
  const shown = (width: number, showChange = true) => {
    const columns = buildColumns(width, showChange, true, { showPeriod: false, fitsColumns: true });
    const drawn = fitColumnsToWidth(columns, width, { dropOrder: HOLDER_COLUMN_DROP_ORDER, identifier: ["holder"], sorted: "value" });
    return `${drawn.map(({ id }) => id).join(" ")} / name ${drawn[0]!.width}`;
  };
  // The research pane's default width: the name was 18 cells beside six columns of figures.
  expect(shown(71)).toBe("holder value shares changePercent percentHeld / name 29");
  // Room for a name beside every figure: nothing leaves.
  expect(shown(77)).toBe("holder value shares changeShares changePercent percentHeld / name 24");
  // A phone keeps the name readable beside the value and the amount, as before.
  expect(shown(48)).toBe("holder value shares / name 24");
  expect(shown(48, false)).toBe("holder value shares / name 24");
  // The terminal scrolls a table sideways and leaves no column out: its columns stay as they were.
  expect(buildColumns(71, true, true, { showPeriod: false }).map(({ id, width }) => `${id}:${width}`).join(" "))
    .toBe("holder:18 value:10 shares:10 changeShares:10 changePercent:8 percentHeld:7");
});

test("every index row of the period takes the source's stake basis for the listing's own security", () => {
  const berkshire = { cik: "1067983", name: "BERKSHIRE HATHAWAY INC", shares: 34_249_183 };
  // Another filer with the same count, and one under the source's name without its CIK.
  const rows = [berkshire, { cik: "2", name: "Other", shares: berkshire.shares }, { cik: "3", name: verified.name, shares: 1000 }];
  // Each filer's Held, by CIK: the two same-count rows can sort either way.
  const held = (data: HolderData) => {
    const indexed = withIndexedHolders(data, "CB", { period: "2026-06-30", rows, holderCount: 3, hasMore: false, nextOffset: 3 }, indexedHolderUnits(data));
    const percents = new Map(holderReportRows({ ...indexed, holders: indexed.holders.map((row) => ({ ...row, name: row.cik! })) })
      .map(({ name, percentHeld }) => [name, percentHeld]));
    return rows.map(({ cik }) => percents.get(cik));
  };
  const listing = (row: HolderRecord, extra: Partial<HolderData> = {}): HolderData => ({ symbol: "CB", currency: "USD", shareBasis: "ordinary", holders: [row], ...extra });
  // The issuer's count is the same for every filer: a row needs no CIK of its own in the source.
  expect(held(listing({ ...verified, cik: "0001067983" }))).toEqual([8.88127, 8.88127, 0.000259313]);
  expect(held(listing(verified))).toEqual([8.88127, 8.88127, 0.000259313]);
  // Another quarter's basis, or two for one quarter: none.
  expect(held(listing({ ...verified, reportDate: "2026-03-31" }))).toEqual([null, null, null]);
  expect(held({ ...listing(verified), holders: [verified, { ...verified, percentHeldBasis: { ...verified.percentHeldBasis!, sharesOutstanding: 400_000_000 } }] }))
    .toEqual([null, null, null]);
  // Not the listing's own security, or not its stated unit: no basis either.
  expect(held(listing({ ...verified, cik: "1067983" }, { shareBasis: "depositary_receipt" }))).toEqual([null, null, null]);
  expect(held(listing({ ...verified, cik: "1067983" }, { shareBasis: undefined }))).toEqual([null, null, null]);
  expect(held(listing({ ...verified, cik: "1067983" }, { symbol: "CB.PR" }))).toEqual([null, null, null]);
});

test("the index's filers read the stated count of the index's own quarter, not the source rows' quarter", () => {
  const basis = (asOf: string, sharesOutstanding: number) => ({ asOf, sharesOutstanding, shareBasis: "ordinary" as const, filingUrl: "https://www.sec.gov/Archives/edgar/data/1/1-index.htm" });
  // The source's rows are of 2026-09-30, without a stated unit; the index lists 2026-06-30's filers.
  const listing = (symbol: string, bases: HolderData["percentHeldBases"], extra: Partial<HolderData> = {}): HolderData => ({
    symbol, currency: "USD", percentHeldBases: bases, ...extra,
    holders: [{ name: "Source", ownerType: "institution", reportDate: "2026-09-30", shares: 1000, shareBasis: "ordinary", percentHeldBasis: bases?.["2026-09-30"] }],
  });
  const indexed = (data: HolderData, shares = 1_160_000_000) => withIndexedHolders(data, data.symbol, {
    period: "2026-06-30", rows: [{ cik: "1", name: "Filer", shares }], holderCount: 1, hasMore: false, nextOffset: 1,
  }, {});
  const apple = indexed(listing("AAPL", { "2026-06-30": basis("2026-06-27", 14_608_963_000), "2026-09-30": basis("2026-09-26", 14_532_259_000) }));
  expect(holderReportRows(apple)[0]?.percentHeld).toBe(7.94033);
  expect(holderStakeFooterText(apple.holders)).toBe("HELD on shares out 2026-06-27");
  for (const [symbol, count, held] of [["PLPC", 4_880_701, 0.0204889], ["DWSN", 31_055_618, 0.00322003]] as const) {
    const data = indexed(listing(symbol, { "2026-06-30": basis("2026-06-30", count) }), 1000);
    expect(holderReportRows(data)[0]?.percentHeld).toBe(held);
    expect(holderStakeFooterText(data.holders)).toBeNull();
  }
  // No count for a receipt's or a two-class company's line: the column goes, and the pane says why once.
  const receipt = indexed(listing("TSM", { "2026-06-30": basis("2026-06-30", 5_000_000_000) }, { shareBasis: "depositary_receipt" }));
  const twoClass = indexed(listing("GOOGL", undefined));
  for (const data of [receipt, twoClass]) {
    expect(holderReportRows(data).map(({ percentHeld }) => percentHeld)).toEqual([null]);
    expect(holderStakeFooterText(data.holders)).toBe("no HELD: no filed share count near the period");
  }
});

// DES showed BRK.B's 1.23M class A float beside its 2.13B class B-equivalent shares, then left out the float and kept
// the Short Float that is a percent of it.
test("DES leaves out a float on another count than the shares outstanding, and the Short Float that is a percent of it", () => {
  const shown = (floatShares: number) => buildOverviewStats({
    quote: undefined, quoteCurrency: "USD", baseCurrency: "USD", toBase: (value) => value,
    fundamentals: { sharesOutstanding: 2_130_000_000, floatShares, shortPercentOfFloat: 0.0127, shortRatio: 2.4 },
  }).flatMap(({ label }) => label === "Float" || label === "Short Float" ? [label] : []);
  // Within 5% above the count (a float read a few days apart) and down to 1% of it, both stand.
  for (const float of [2_130_000_000 * 1.05, 2_000_000_000, 2_130_000_000 * 0.01]) expect(shown(float), String(float)).toEqual(["Float", "Short Float"]);
  for (const float of [2_130_000_000 * 1.06, 1_230_000, 2_130_000_000 * 0.009]) expect(shown(float), String(float)).toEqual([]);
  // The note says what the two counts are, not that a figure is missing: a float under 1% may be a free float that small.
  expect(implausibleFloatNote({ sharesOutstanding: 2_130_000_000, floatShares: 1_230_000 })).toBe(
    "Float and Short Float not shown: the 1.23M float is under 1% of the 2.13B shares outstanding and may count one share class only.");
  expect(implausibleFloatNote({ sharesOutstanding: 2_130_000_000, floatShares: 2_500_000_000 })).toBe(
    "Float and Short Float not shown: the 2.5B float is more than the 2.13B shares outstanding, so the two counts are on different bases.");
  expect(implausibleFloatNote({ sharesOutstanding: 2_130_000_000 })).toBeNull();
});
