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

test("the SEC index can't infer a denominator for other filers from a source percentage", () => {
  const data: HolderData = { symbol: "CB", currency: "USD", holders: [verified] };
  const indexed = withIndexedHolders(data, "CB", {
    period: "2026-06-30", rows: [{ cik: "1", name: "Berkshire", shares: 34_249_183 }, { cik: "2", name: "Other", shares: 1000 }],
    holderCount: 2, hasMore: false, nextOffset: 2,
  }, indexedHolderUnits(data));
  expect(holderReportRows(indexed).map(({ percentHeld }) => percentHeld)).toEqual([8.88127, null]);
});
