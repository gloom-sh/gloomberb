import { expect, test } from "bun:test";
import type { FuturesCurveAsOfPayload } from "../../../../api-client/futures-curve";
import { archivedFuturesCurve, curveBasisRows, curveLastTrade, curveSpotBars, curveContractChanges, curveNoTradeSince, curvePrice, curveRootForTicker, curveSettleBehind, curveSettleShown, curveSlopeDate, curveSpreadBasis, futuresCurvePrices, futuresCurveSeries, isRealtimeCurveRoot, normalizeCurveRoot, withLiveCurveQuotes } from "./model";
import { setReaderClockZone } from "../../../../utils/utc-time";

test("a dated trade retains its own timestamp beside the settlement", () => {
  const curve = { source: "gloom" as const, settlementDate: "2026-12-03" };
  const row = { price: 1650, settlement: 1630, asOf: "2026-12-03T19:58:00Z" };
  expect(curveNoTradeSince(row, curve)).toBe(curve.settlementDate);
  expect(curveSettleShown(row, curve)).toBeNull();
  expect(curveSettleShown({ ...row, price: row.settlement }, curve)).toBeNull();
  expect(curveSettleShown({ ...row, price: null, asOf: null }, curve)).toBe(curve.settlementDate);
});

test("archived carry skips delivery and thin months and never changes the pair to find comparable prices", () => {
  const date = "2026-12-01";
  const contract = (symbol: string, expiration: string, openInterest: number, price: number, inDelivery = false) => ({
    symbol, contract: symbol, label: symbol, expiration, deliveryMonth: `${expiration.slice(0, 7)}-01`, openInterest, price,
    inDelivery, settled: true, stale: false, tradeDate: date, asOf: date, volume: 100,
  });
  const archive: FuturesCurveAsOfPayload = { root: "GC", name: "Gold", date, asOf: date, currency: "USD", quoteUnit: "USD / troy oz",
    archiveStart: date, gaps: [], contracts: [contract("GCZ26", "2026-12-29", 300_000, 3600.4, true),
      contract("GCF27", "2027-01-27", 2977, 3614.7), contract("GCG27", "2027-02-24", 262_606, 3627.7),
      contract("GCH27", "2027-03-29", 1151, 3641.6), contract("GCJ27", "2027-04-28", 35_246, 3657.4),
      contract("GCM27", "2027-06-28", 26_396, 3689.7)] };
  const read = () => archivedFuturesCurve("GC", archive, { "1W": null, "1M": null }, `${date}T23:00:00Z`);
  const curve = read();
  expect(curve.slope).toMatchObject({ frontSymbol: "GCG27", nextSymbol: "GCJ27", skippedSymbols: ["GCZ26", "GCF27", "GCH27"], basis: "settle", asOf: date });
  expect(curve.slope.value).toBeCloseTo(29.7);

  archive.contracts.forEach((row, index) => {
    row.openInterest = null;
    row.volume = [1076, 1044, 141_191, 103, 5673, 1851][index]!;
  });
  expect(read().slope).toMatchObject({ frontSymbol: "GCG27", nextSymbol: "GCJ27", basis: "settle" });

  archive.contracts[4]!.settled = false;
  const mixed = read();
  expect(mixed.slope).toMatchObject({ nextSymbol: "GCJ27", state: "unavailable", annualizedRollYield: null });
  const live = { ...mixed, contracts: mixed.contracts.map((row) => ({ ...row, price: row.price! + 20, asOf: "2026-12-02T10:00:00Z" })) };
  const prices = futuresCurvePrices(live);
  expect(prices).toMatchObject({ basis: "settle", asOf: date });
  expect(prices.points[2]).toMatchObject({ price: 3627.7, asOf: date });
  expect(prices.points[4]).toMatchObject({ price: null, asOf: null });
  expect(futuresCurveSeries(live, undefined, "all")[0]!.points.map((point) => point.value)).toEqual(prices.points.map((point) => point.price));
  expect(futuresCurveSeries({ ...live, settlementDate: null }, undefined, "all")[0]).toMatchObject({ label: "Last trades", style: "points" });
  live.ghosts[0]!.points = [
    { ...prices.points[2]!, price: 3600, asOf: "2026-11-24" }, { ...prices.points[4]!, price: 3610, asOf: "2026-11-24" },
    { ...prices.points[5]!, price: 3630, asOf: "2026-11-23" },
  ];
  const changes = curveContractChanges(live);
  expect(changes.get("GCG27")?.["1W"]).toBeCloseTo(27.7);
  expect(changes.get("GCJ27")?.["1W"]).toBeNull();
  expect(changes.get("GCM27")?.["1W"]).toBeNull();
});

test("routes curve-only contracts without making a bare security ticker a future", () => {
  const roots = ["NES", "NNQ", "MBT"];
  expect(roots.map((root) => normalizeCurveRoot(` ${root.toLowerCase()}=f `))).toEqual(roots);
  expect(roots.map((root) => curveRootForTicker(`${root}=F`))).toEqual(roots);
  expect(roots.map(curveRootForTicker)).toEqual([null, null, null]);
  expect(curveRootForTicker("BTC-USD")).toBe("BTC");
  expect([curvePrice(7198.5, "NES"), curvePrice(26094.5, "NNQ"), curvePrice(60340, "MBT")]).toEqual([
    "7198.50",
    "26094.50",
    "60340.00",
  ]);
});

test("a Treasury future's price written to four or five decimals reads on its eighth-of-a-32nd tick; one off the grid keeps decimals", () => {
  // ZT's settle 102.15234 is 102-04⅞, its last 101.87891 is 101-28⅛, and the move between them (-0.27343) is -0-08¾.
  expect([curvePrice(102.15234, "ZT"), curvePrice(101.87891, "ZT"), curvePrice(-0.27343, "ZT"), curvePrice(102.0117, "ZT")])
    .toEqual(["102-04⅞", "101-28⅛", "-0-08¾", "102-00⅜"]);
  // Exact ticks as before, a hair either side of nothing unsigned, and an adjusted generic 0.0004 off a tick stays off it.
  expect([curvePrice(104.484375, "ZN"), curvePrice(-0.000004, "ZT"), curvePrice(104.4801, "ZN")]).toEqual(["104-15½", "0-00", "104-15.36"]);
  // The Ultra 10-Year trades in halves of a 32nd, as the 10-Year does.
  expect([curvePrice(107.40625, "TN"), curvePrice(107.359375, "TN"), curvePrice(-0.015625, "TN")]).toEqual(["107-13", "107-11½", "-0-00½"]);
});

test("a Change dates the settlement it runs from when sessions since are missing, but not across a weekend or holiday", () => {
  const curve = (settlementDate: string, asOf: string) => ({ root: "SOL", source: "gloom" as const, settlementDate,
    contracts: [{ asOf }, { asOf: "2026-11-20T15:00:00.000Z" }] });
  // Tue 1 Dec's session against Wed 25 Nov's settle: 27 and 30 Nov settled since (26 Nov is a CME holiday).
  expect(curveSettleBehind(curve("2026-11-25", "2026-12-01T20:07:00.000Z"))).toBe("2026-11-25");
  expect(curveSettleBehind(curve("2026-11-30", "2026-12-01T20:07:00.000Z"))).toBeNull();
  // Fri 27 Nov's session follows the Thanksgiving holiday; Monday's opens Sunday 18:00 New York, after Friday's settle.
  expect(curveSettleBehind(curve("2026-11-25", "2026-11-27T15:00:00.000Z"))).toBeNull();
  expect(curveSettleBehind(curve("2026-11-27", "2026-11-29T23:30:00.000Z"))).toBeNull();
  expect(curveSettleBehind(curve("2026-11-25", "2026-11-29T23:30:00.000Z"))).toBe("2026-11-25");
});

test("spread basis and slope date read on the reader's clock with their zone across day boundaries", () => {
  const slope = { basis: "last" as const, asOf: "2026-12-05T20:59:00Z" };
  try {
    // 20:59 UTC is Sat 15:59 ET in New York and Sun 04:59 SGT in Singapore; newest 2026-12-06T02:00Z is Sat 21:00 ET (same day) and Sun 10:00 SGT (same day).
    setReaderClockZone("America/New_York");
    expect(curveSpreadBasis(slope, "2026-12-06T02:00:00Z")).toBe("last 15:59 ET");
    expect(curveSpreadBasis(slope, "2026-12-06T12:00:00Z")).toBe("last 05 Dec 15:59 ET");
    expect(curveSlopeDate({ asOf: "2026-12-05T20:59:00Z" }, "2026-12-06T12:00:00Z")).toBe("05 Dec 2026 15:59 ET");

    setReaderClockZone("Asia/Singapore");
    expect(curveSpreadBasis(slope, "2026-12-06T02:00:00Z")).toBe("last 04:59 SGT");
    // Newest 2026-12-05T15:30Z is Sat 23:30 SGT, whereas 20:59Z is Sun 04:59 SGT (next day on reader's clock).
    expect(curveSpreadBasis(slope, "2026-12-05T15:30:00Z")).toBe("last 06 Dec 04:59 SGT");
    expect(curveSlopeDate({ asOf: "2026-12-05T20:59:00Z" }, "2026-12-05T15:30:00Z")).toBe("06 Dec 2026 04:59 SGT");

    // Date-only observations keep their calendar day without inventing a clock time or zone.
    expect(curveSpreadBasis({ basis: "settle", asOf: "2026-12-05" }, "2026-12-06")).toBe("settle 05 Dec");
    expect(curveSlopeDate({ asOf: "2026-12-05" }, "2026-12-06")).toBe("05 Dec 2026");
    expect(curveSlopeDate({ asOf: "2026-12-05T20:59:00Z" }, "2026-12-05T20:59:00Z")).toBeNull();
  } finally {
    setReaderClockZone(null);
  }
});

test("live CME curve quotes overlay newer streamed prices and recompute settlement-anchored change", () => {
  expect(isRealtimeCurveRoot("ES")).toBe(true);
  expect(isRealtimeCurveRoot("CL")).toBe(true);
  expect(isRealtimeCurveRoot("GC")).toBe(true);
  expect(isRealtimeCurveRoot("ZN")).toBe(true);
  expect(isRealtimeCurveRoot("TN")).toBe(true);
  expect(isRealtimeCurveRoot("KC")).toBe(false);
  expect(isRealtimeCurveRoot("VX")).toBe(false);

  const base = archivedFuturesCurve("ES", {
    root: "ES", name: "E-mini S&P 500", date: "2026-12-11", asOf: "2026-12-11", currency: "USD", quoteUnit: "points",
    archiveStart: "2026-12-11", gaps: [],
    contracts: [
      { symbol: "ESZ26.CME", contract: "ESZ26", label: "Dec 2026", expiration: "2026-12-18", deliveryMonth: "2026-12-01",
        openInterest: 1_500_000, price: 7000, inDelivery: false, settled: true, stale: false, tradeDate: "2026-12-11", asOf: "2026-12-11", volume: 500_000 },
      { symbol: "ESH27.CME", contract: "ESH27", label: "Mar 2027", expiration: "2027-03-19", deliveryMonth: "2027-03-01",
        openInterest: 400_000, price: 7050, inDelivery: false, settled: true, stale: false, tradeDate: "2026-12-11", asOf: "2026-12-11", volume: 120_000 },
    ],
  }, { "1W": null, "1M": null }, "2026-12-14T14:00:00Z");

  const timed = { ...base.contracts[0]!, priceIsSettlement: true, asOf: "2026-12-11T21:00:00Z",
    spot: { symbol: "spot", price: 6900, minute: "2026-12-11T21:00:00Z" } };
  base.contracts[0] = timed;
  expect(curveLastTrade(timed, false)).toBeNull();
  expect(curveLastTrade({ ...timed, priceIsSettlement: false }, false)).toBe(timed.price);
  const bases = curveBasisRows([timed], curveSpotBars(null, [timed]));
  expect(bases.get(timed.symbol)?.vsSpotPct).toBeCloseTo((7000 / 6900 - 1) * 100);
  const tickAt = Date.parse("2026-12-14T14:05:00Z");
  const overlaid = withLiveCurveQuotes(base, new Map([
    ["ESZ26.CME", { price: 7089.25, lastUpdated: tickAt, volume: 612_000, dataSource: "live", stale: false }],
    ["ESH27.CME", { price: 7135.0, lastUpdated: tickAt, dataSource: "delayed", stale: false }],
  ]));
  expect(overlaid.liveCount).toBe(1);
  expect(curveLastTrade(overlaid.data.contracts[0]!, false)).toBe(7089.25);
  expect(overlaid.data.contracts[0]).toMatchObject({
    price: 7089.25,
    change: 89.25,
    delayMinutes: 0,
    stale: false,
    volume: 612_000,
    asOf: "2026-12-14T14:05:00.000Z",
  });
  // Delayed stream quotes do not overwrite the curve row.
  expect(overlaid.data.contracts[1]?.price).toBe(7050);
  // Referential identity holds when nothing changes.
  expect(withLiveCurveQuotes(overlaid.data, new Map([
    ["ESZ26.CME", { price: 7089.25, lastUpdated: tickAt, volume: 612_000, dataSource: "live", stale: false }],
  ])).data).toBe(overlaid.data);
});
