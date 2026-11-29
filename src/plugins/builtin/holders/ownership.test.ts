import { expect, test } from "bun:test";
import type { HolderData, HolderRecord } from "../../../types/financials";
import { indexedHolderUnits, withIndexedHolders } from "./index-holders";
import { holderReportRows } from "./report-rows";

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

test("an index row takes a stake basis only from the same filer's CIK and position in the listing's security", () => {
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
  expect(held(listing({ ...verified, cik: "0001067983" }))).toEqual([8.88127, null, null]);
  // Matched by count or name alone, a stake has no filer: nothing is inherited.
  expect(held(listing(verified))).toEqual([null, null, null]);
  // Not the listing's own security, or not its stated unit: no basis either.
  expect(held(listing({ ...verified, cik: "1067983" }, { shareBasis: "depositary_receipt" }))).toEqual([null, null, null]);
  expect(held(listing({ ...verified, cik: "1067983" }, { shareBasis: undefined }))).toEqual([null, null, null]);
  expect(held(listing({ ...verified, cik: "1067983" }, { symbol: "CB.PR" }))).toEqual([null, null, null]);
});
