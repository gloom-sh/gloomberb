import { expect, test } from "bun:test";
import type { HolderData, HolderRecord } from "../../../types/financials";
import { holderStakeFooterText } from "./format";
import { indexedHolderUnits, withIndexedHolders } from "./index-holders";
import { holderPercentBasisNotes, holderReportColumns, holderReportRows } from "./report-rows";
import { buildColumns } from "./table-model";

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
