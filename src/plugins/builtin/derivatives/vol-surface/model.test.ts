import { describe, expect, test } from "bun:test";
import type { OptionContract, OptionsChain } from "../../../../types/financials";
import { DEFAULT_OPTION_CALC_DRAFT } from "../options-calculator/model";
import { daysToExpiryFrom, optionDelta, valueOption, type SmileFit } from "../../shared/volatility";
import {
  buildSurfaceExpiry, buildSurfaceGrid, cleanSurfaceQuotes, DEFAULT_SURFACE_SETTINGS,
  evaluateSurfaceSmile, pendingSurfaceExpiry, surfaceCalendarWarnings, surfaceExpirySkew, surfaceSheetSnapshot, surfaceTreasuryRate, windowSurfaceGrid,
  withSurfaceTermSlopes,
  type SurfaceExpiry, type SurfacePoint, type SurfaceSnapshot,
} from "./model";
import { blankGridExpiryNotes, skewGap, surfaceSkewRow } from "./tables";
import { surfaceFeedFreshness, surfaceFreshnessLabel } from "./live";
import { isOptionsChainEntryStale } from "../../shared/volatility/option-snapshot";
import { buildDistinctAxisTicks } from "../../../../components/chart/core/axis-ticks";
import { setReaderClockZone } from "../../../../utils/utc-time";

const now = Date.UTC(2026, 8, 22, 14);
const expiration = Date.UTC(2026, 11, 18) / 1000;
const curve = [{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-09-21" },
  { maturity: "1Y", maturityYears: 1, yield: 4, asOf: "2026-09-21" }];

function chain(expiry = expiration, volatility = 0.3, strikes = [70, 80, 90, 95, 100, 105, 110, 120, 130]): OptionsChain {
  const contract = (strike: number, side: "call" | "put"): OptionContract => {
    const price = valueOption({ ...DEFAULT_OPTION_CALC_DRAFT, side, spot: 100, strike,
      daysToExpiry: daysToExpiryFrom(expiry, now), rate: 0.04, dividendYield: 0.01, volatility }).price;
    return { contractSymbol: `${side}-${strike}-${expiry}`, strike, currency: "USD", expiration: expiry,
      bid: price * 0.99, ask: price * 1.01, lastPrice: price * 2, impliedVolatility: 0.44,
      openInterest: 10, volume: 2, lastTradeDate: now / 1000 - 1000,
      change: 0, percentChange: 0, inTheMoney: side === "call" ? strike < 100 : strike > 100 };
  };
  return { underlyingSymbol: "AAPL", expirationDates: [expiry], calls: strikes.map((strike) => contract(strike, "call")),
    puts: strikes.map((strike) => contract(strike, "put")), providerId: "test", dataSource: "delayed", delayMinutes: 15,
    asOf: "2026-09-22T13:45:00Z" };
}

describe("surface cleaning and midpoint model", () => {
  test("an announced expiry without contracts is distinct from rejected quotes", () => {
    const result = buildSurfaceExpiry({ chain: chain(expiration, 0.3, []), expiration, spot: 100, curve, now });
    expect(result.state).toBe("empty");
    expect(result.warnings).toContain("No contracts listed yet");
    expect(buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now }).warnings).not.toContain("No contracts listed yet");
  });

  test("closing quotes are valued at the time they were observed, not at the current clock", () => {
    // Priced at 30% at the quote time; read 16 hours later, before the next open.
    const quoted = { ...chain(), asOf: new Date(now).toISOString() };
    const result = buildSurfaceExpiry({ chain: quoted, expiration, spot: 100, curve, now: now + 16 * 3_600_000 });
    expect(result.years).toBeCloseTo(daysToExpiryFrom(expiration, now) / 365, 10);
    expect(result.atmIV).toBeCloseTo(0.3, 5);
  });

  test("keeps executable OTM quotes, recovers the parity forward and uses the shared IV solver", () => {
    const result = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now });
    const years = daysToExpiryFrom(expiration, now) / 365;
    expect(result.state).toBe("ready");
    expect(result.rate).toBeCloseTo(0.04, 12);
    expect(result.forward).toBeCloseTo(100 * Math.exp(0.03 * years), 6);
    expect(result.dividendYield).toBeCloseTo(0.01, 8);
    expect(result.atmIV).toBeCloseTo(0.3, 5);
    expect(result.points.length).toBeGreaterThan(5);
    for (const point of result.points) {
      expect(point.side === "call" ? point.strike >= result.forward! : point.strike < result.forward!).toBe(true);
      expect(point.volatility).toBeCloseTo(0.3, 4);
      expect(point.providerIV).toBe(0.44);
      expect(point.price).toBeCloseTo((point.contract.bid + point.contract.ask) / 2, 10);
    }
    expect(result.expectedMove.sigma).toBeCloseTo(100 * 0.3 * Math.sqrt(years), 4);
    expect(result.asOf).toBe("2026-09-22T13:45:00Z");
    expect(result.rateAsOf).toEqual(["2026-09-21"]);
  });

  test("provider mode never converts zero-bid placeholders or last trades into observations", () => {
    const input = chain();
    input.calls = input.calls.map((contract) => ({ ...contract, bid: 0, ask: 0, impliedVolatility: 0.12500875 }));
    input.puts = input.puts.map((contract) => ({ ...contract, bid: 0, ask: 0, impliedVolatility: 0.500005 }));
    for (const ivSource of ["recomputed", "provider"] as const) {
      const result = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now, settings: { ivSource } });
      expect(result.points).toHaveLength(0);
      expect(result.fit).toBeNull();
      expect(result.forward).toBeNull();
      expect(result.filterCounts["zero-bid"]).toBe(18);
      expect(result.warnings).toContain("No paired two-sided quotes after cleaning: 18 zero bid or ask");
    }
  });

  test("a chain without open interest counts still fits: zero throughout or unknown is not a filter", () => {
    // OPRA quotes carry no counts, and the delayed reference reported zero on every
    // SPY contract over a weekend; both emptied the surface before.
    const reference = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now });
    for (const openInterest of [0, undefined]) {
      const input = chain();
      input.calls = input.calls.map((contract) => ({ ...contract, openInterest }));
      input.puts = input.puts.map((contract) => ({ ...contract, openInterest }));
      const result = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now });
      expect(result.state).toBe("ready");
      expect(result.filterCounts["no-interest"]).toBe(0);
      expect(result.points).toHaveLength(reference.points.length);
      expect(result.atmIV).toBeCloseTo(0.3, 5);
      expect(result.expectedMove.straddle).toBe(reference.expectedMove.straddle);
      expect(result.skew.putCallSkew).toBeCloseTo(reference.skew.putCallSkew!, 10);
      expect(result.points.every((point) => point.openInterest === (openInterest ?? null))).toBe(true);
    }
  });

  test("a side reporting counts drops its known zeros and keeps its unknowns", () => {
    const input = chain();
    input.calls = input.calls.map((contract) => ({ ...contract,
      openInterest: contract.strike === 110 ? 0 : contract.strike === 120 ? undefined : contract.openInterest }));
    // Zero across the whole put side is a side without counts, not a side nobody holds.
    input.puts = input.puts.map((contract) => ({ ...contract, openInterest: 0 }));
    const result = cleanSurfaceQuotes(input, expiration, DEFAULT_SURFACE_SETTINGS, now);
    expect(result.filterCounts["no-interest"]).toBe(1);
    expect(result.calls.map((contract) => contract.strike)).toEqual([70, 80, 90, 95, 100, 105, 120, 130]);
    expect(result.puts).toHaveLength(9);
  });

  test("known zero open interest that empties an expiry is the filter its warning names", () => {
    const input = chain();
    // Calls held only in the deep in-the-money strikes, puts only far out: no strike keeps both.
    input.calls = input.calls.map((contract) => ({ ...contract, openInterest: contract.strike <= 80 ? 10 : 0 }));
    input.puts = input.puts.map((contract) => ({ ...contract, openInterest: contract.strike >= 120 ? 10 : 0 }));
    input.calls[0] = { ...input.calls[0]!, bid: 0 };
    const result = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now });
    expect(result.fit).toBeNull();
    expect(result.filterCounts["no-interest"]).toBe(14);
    expect(result.warnings).toContain("No paired two-sided quotes after cleaning: 14 zero open interest, 1 zero bid or ask");
    expect(result.warnings).not.toContain("No paired two-sided quotes for put-call parity");
  });

  test("does not fit a smile whose near-the-money quotes are all missing", () => {
    // Gloom's post-close LEAPS: the wings keep quotes while every strike near
    // the forward is zero-bid. A fit bridging the wings invented a 12% ATM.
    const input = chain(expiration, 0.3, Array.from({ length: 33 }, (_, index) => 60 + index * 2.5));
    const unquoted = (contract: OptionContract) => contract.strike > 80 && contract.strike < 120 ? { ...contract, bid: 0, ask: 0 } : contract;
    const gapped = { ...input, calls: input.calls.map(unquoted), puts: input.puts.map(unquoted) };
    const result = buildSurfaceExpiry({ chain: gapped, expiration, spot: 100, curve, now });
    expect(result.points.length).toBeGreaterThan(0);
    expect(result.fit).toBeNull();
    expect(result.atmIV).toBeNull();
    expect(result.state).not.toBe("ready");
  });

  test("names crossed quotes as why an expiry has none near the forward, after the close and in session", () => {
    // A crossed quote arrives with bid and ask 0, marked: some exchanges quote
    // past the 16:00 close while the others' closing quotes stand, and a move
    // crosses them, the strikes near the money first. Monday 16:14:59 New York.
    const input = chain(expiration, 0.3, Array.from({ length: 33 }, (_, index) => 60 + index * 2.5));
    const crossed = (contract: OptionContract) => contract.strike > 80 && contract.strike < 120
      ? { ...contract, bid: 0, ask: 0, quoteStale: true, quoteCrossed: true } : contract;
    const afterClose = { ...input, asOf: "2026-09-21T20:14:59Z", calls: input.calls.map(crossed), puts: input.puts.map(crossed) };
    const result = buildSurfaceExpiry({ chain: afterClose, expiration, spot: 100, curve, now });
    expect(result.state).toBe("empty");
    expect(result.warnings).toContain("Quotes near the forward crossed after the close");
    expect(result.warnings).not.toContain("No usable quotes near the forward");
    expect(result.filterCounts).toMatchObject({ crossed: 30, "zero-bid": 0 });
    const inSession = buildSurfaceExpiry({ chain: { ...afterClose, asOf: input.asOf }, expiration, spot: 100, curve, now });
    expect(inSession.warnings).toContain("Quotes near the forward are crossed");
  });

  test("records cleaning reasons, rejects mismatched expiries and prefers fresh duplicate quotes", () => {
    const template = chain().calls[4]!;
    const quote = (strike: number, patch: Partial<OptionContract> = {}): OptionContract => ({ ...template, strike, bid: 2, ask: 2.1, ...patch });
    const old = now / 1000 - 30 * 86400;
    const input: OptionsChain = { underlyingSymbol: "AAPL", expirationDates: [expiration], puts: [], calls: [
      quote(1, { bid: 0 }), quote(2, { bid: 3, ask: 2 }), quote(3, { bid: 1, ask: 4 }),
      quote(4, { openInterest: 0 }), quote(5, { openInterest: undefined }), quote(6, { expiration: expiration + 86400 }),
      quote(7, { lastTradeDate: old }), quote(7), quote(8, { lastTradeDate: old }), quote(9), quote(9, { ask: 2.05 }),
    ] };
    const result = cleanSurfaceQuotes(input, expiration, DEFAULT_SURFACE_SETTINGS, now);
    // Strike 4's zero sits beside reported counts; strike 5's count is unknown, not zero.
    expect(result.calls.map((contract) => contract.strike)).toEqual([5, 7, 8, 9]);
    expect(result.calls.at(-1)!.ask).toBe(2.05);
    expect(result.filterCounts["zero-bid"]).toBe(1);
    expect(result.filterCounts.crossed).toBe(1);
    expect(result.filterCounts["wide-spread"]).toBe(1);
    expect(result.filterCounts["no-interest"]).toBe(1);
    expect(result.filterCounts["expiry-mismatch"]).toBe(1);
    expect(result.filterCounts["stale-duplicate"]).toBe(1);
    expect(result.filterCounts.duplicate).toBe(1);
  });

  test("keeps quote side and provider comparison distinct and exposes absent rates/parity", () => {
    const input = chain();
    const mid = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now });
    const bid = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now, settings: { priceSide: "bid" } });
    const ask = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now, settings: { priceSide: "ask" } });
    expect(bid.atmIV!).toBeLessThan(mid.atmIV!);
    expect(ask.atmIV!).toBeGreaterThan(mid.atmIV!);
    const provider = buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve, now, settings: { ivSource: "provider" } });
    expect(provider.atmIV).toBeCloseTo(0.44, 8);
    expect(buildSurfaceExpiry({ chain: input, expiration, spot: 100, curve: [], now }).rate).toBeNull();
    const unpaired = buildSurfaceExpiry({ chain: { ...input, puts: [] }, expiration, spot: 100, curve, now });
    expect(unpaired.fit).toBeNull();
    expect(unpaired.parity.method).toBe("unavailable");
  });

  test("does not extrapolate old far-wing observations into a near-ATM surface", () => {
    const result = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now });
    result.points = result.points.filter((point) => point.strike >= 110);
    expect(evaluateSurfaceSmile(result, 100)).toBeNull();
    expect(evaluateSurfaceSmile(result, 115)).not.toBeNull();
  });

  test("preserves quoted ATM straddle when Treasury is unavailable without inventing modeled IV", () => {
    const result = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve: [], now });
    const complete = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now });
    expect(result.expectedMove.straddle).toBe(complete.expectedMove.straddle);
    expect(result.expectedMove.straddle).toBeGreaterThan(0);
    expect(result.expectedMove.sigma).toBeNull();
    expect(result.atmIV).toBeNull();
    expect(result.fit).toBeNull();
    expect(result.warnings).toContain("Treasury rate unavailable");
  });
});

test("Treasury rates use percent conversion, explicit boundaries, dates and valid negative yields", () => {
  const points = [{ maturity: "1M", maturityYears: 1 / 12, yield: 3, asOf: "2026-09-21" },
    { maturity: "1Y", maturityYears: 1, yield: 5, asOf: "2026-09-18", stale: true }];
  const middle = surfaceTreasuryRate(points, (1 / 12 + 1) / 2);
  expect(middle.rate).toBeCloseTo(0.04, 12);
  expect(middle.method).toBe("treasury-interpolated");
  expect(middle.asOf).toEqual(["2026-09-21", "2026-09-18"]);
  expect(middle.warnings).toHaveLength(2);
  expect(surfaceTreasuryRate(points, 7 / 365)).toMatchObject({ method: "treasury-boundary", rate: 0.03, warnings: [] });
  // A long-end hold, or a short-end hold on a curve missing its 1M point, is still flagged.
  expect(surfaceTreasuryRate(points, 2).warnings).toContain("Treasury 1Y rate held outside the published tenor range");
  expect(surfaceTreasuryRate(points.slice(1), 7 / 365).warnings).toContain("Treasury 1Y rate held outside the published tenor range");
  expect(surfaceTreasuryRate([{ maturity: "1Y", maturityYears: 1, yield: -0.5 }], 1).rate).toBe(-0.005);
  expect(surfaceTreasuryRate([{ maturity: "1Y", maturityYears: 1, yield: null }], 1).rate).toBeNull();
});

describe("surface grids", () => {
  function snapshot(): SurfaceSnapshot {
    const expirations = [Date.UTC(2027, 0, 15) / 1000, Date.UTC(2027, 5, 18) / 1000];
    return { symbol: "AAPL", spot: 100, phase: "ready", settings: DEFAULT_SURFACE_SETTINGS, catalogue: expirations,
      requested: 2, loaded: 2, failed: 0, failures: [], warnings: [], rateAsOf: "2026-09-21", fetchedAt: now,
      expiries: expirations.map((expiry, index) => buildSurfaceExpiry({ chain: chain(expiry, index ? 0.4 : 0.3),
        expiration: expiry, spot: 100, curve, now })) };
  }

  test("preserves missing observed strike coverage and keeps raster rows aligned", () => {
    const data = snapshot();
    const grid = buildSurfaceGrid(data, { coordinates: [0.5, 0.9, 1, 1.1, 2] });
    expect(grid.tenors).toEqual(data.expiries.map((expiry) => expiry.years));
    expect(grid.volatilities[0]![0]).toBeNull();
    expect(grid.volatilities[0]![4]).toBeNull();
    expect(grid.rows[0]!.cells[2]!.strike).toBe(100);
    expect(grid.rows[0]!.cells[2]!.point?.contract.contractSymbol).toContain("100");
    expect(grid.volatilities[0]![2]).toBeCloseTo(0.3, 5);
    expect(grid.volatilities[1]![2]).toBeCloseTo(0.4, 5);
  });

  test("the sigma window widens with tenor and leaves rows without an ATM IV alone", () => {
    const data = snapshot();
    const coordinates = Array.from({ length: 41 }, (_, i) => 0.8 + i * 0.01);
    const grid = buildSurfaceGrid(data, { axis: "forward", coordinates });
    const windowed = windowSurfaceGrid(grid, data, 1);
    const count = (row: (number | null)[]) => row.filter((value) => value != null).length;
    // One standard deviation at 30% and 40% IV: roughly +/-17% and +/-35% of the forward.
    expect(count(windowed.volatilities[0]!)).toBeLessThan(count(grid.volatilities[0]!));
    expect(count(windowed.volatilities[1]!)).toBeGreaterThan(count(windowed.volatilities[0]!));
    expect(windowed.volatilities[0]![20]).toBe(grid.volatilities[0]![20]);
    expect(windowed.rows[0]!.cells[0]!.strike).toBe(grid.rows[0]!.cells[0]!.strike);
    const blind = { ...data, expiries: data.expiries.map((expiry) => ({ ...expiry, atmIV: null })) };
    expect(windowSurfaceGrid(buildSurfaceGrid(blind, { axis: "forward", coordinates }), blind).volatilities)
      .toEqual(buildSurfaceGrid(blind, { axis: "forward", coordinates }).volatilities);
  });

  test("fixed tenors interpolate total variance at common forward moneyness", () => {
    const data = snapshot();
    const grid = buildSurfaceGrid(data, { axis: "forward", tenors: "fixed", coordinates: [1] });
    const row = grid.rows.find((value) => value.label === "6M")!;
    const first = data.expiries[0]!, last = data.expiries[1]!;
    const weight = (row.years - first.years) / (last.years - first.years);
    const expected = Math.sqrt(((1 - weight) * 0.3 ** 2 * first.years + weight * 0.4 ** 2 * last.years) / row.years);
    expect(row.cells[0]!.volatility).toBeCloseTo(expected, 5);
    expect(row.interpolated).toBe(true);
    expect(row.extrapolated).toBe(false);
    expect(row.rate).toBeCloseTo(0.04, 12);
    expect(row.dividendYield).toBeCloseTo(0.01, 8);
    expect(row.forward).toBeCloseTo(data.spot * Math.exp((row.rate! - row.dividendYield!) * row.years), 10);
    expect(grid.rows[0]!.extrapolated).toBe(true);
  });

  test("delta coordinates solve against each displayed tenor and fitted smile", () => {
    const data = snapshot();
    for (const tenors of ["listed", "fixed"] as const) {
      const grid = buildSurfaceGrid(data, { axis: "delta", tenors, coordinates: [-0.25, 0, 0.25] });
      const row = tenors === "fixed" ? grid.rows.find((value) => value.label === "6M")! : grid.rows[0]!;
      for (const [index, side] of [[0, "put"], [2, "call"]] as const) {
        const cell = row.cells[index]!;
        expect(cell.strike).not.toBeNull();
        expect(optionDelta({ spot: 100, years: row.years, rate: 0.04, dividendYield: 0.01,
          volatility: cell.volatility! }, cell.strike!, side)).toBeCloseTo(index ? 0.25 : -0.25, 6);
      }
    }
  });

  // `fn OVDV --tenors fixed --axis delta` printed -- in every wing column: the report rounds the forward,
  // and the solve's bracket, read from the points' stored log-moneyness, then fell outside every smile.
  test("fixed-tenor delta columns solve on a report's rounded forwards as on the pane's", () => {
    const data = snapshot();
    // Rounded down to 4 decimals: the lowest quoted strike now reads a hair below the forward's quotes.
    const rounded = { ...data, expiries: data.expiries.map((expiry) => ({ ...expiry, forward: Math.floor(expiry.forward! * 1e4 - 0.4) / 1e4 })) };
    const cells = (surface: SurfaceSnapshot) => buildSurfaceGrid(surface, { axis: "delta", tenors: "fixed", coordinates: [-0.25, 0, 0.25] })
      .rows.find((value) => value.label === "6M")!.cells.map((cell) => cell.volatility);
    const exact = cells(data);
    expect(exact.every((value) => value != null)).toBe(true);
    cells(rounded).forEach((value, index) => expect(value!).toBeCloseTo(exact[index]!, 4));
  });
});

test("the 3D sheet drops interpolation-fallback expiries only when four SVI slices remain", () => {
  const slice = (expiration: number, method: "svi" | "monotone-cubic") => ({ expiration, fit: { method } }) as unknown as SurfaceSnapshot["expiries"][number];
  const snapshot = (methods: ("svi" | "monotone-cubic")[]) => ({ expiries: methods.map((method, index) => slice(index + 1, method)) }) as unknown as SurfaceSnapshot;
  const mixed = surfaceSheetSnapshot(snapshot(["svi", "svi", "svi", "svi", "monotone-cubic"]));
  expect(mixed.snapshot.expiries.map((entry) => entry.expiration)).toEqual([1, 2, 3, 4]);
  expect(mixed.omitted.map((entry) => entry.expiration)).toEqual([5]);
  expect(surfaceSheetSnapshot({ ...snapshot(["svi", "svi", "monotone-cubic", "svi", "svi"]), symbol: "^VIX" })
    .snapshot.expiries).toHaveLength(5);
  const thin = surfaceSheetSnapshot(snapshot(["svi", "svi", "monotone-cubic"]));
  expect(thin.snapshot.expiries).toHaveLength(3);
  expect(thin.omitted).toEqual([]);
});

test("VIX smiles use the matched future without deriving a cash dividend", () => {
  const expiry = buildSurfaceExpiry({ chain: { ...chain(), underlyingSymbol: "^VIX" }, expiration, spot: 100, curve, now, vxPrice: 99 });
  expect(expiry.forward).toBe(99);
  expect(expiry.dividendYield).toBeNull();
  expect(expiry.parity.dividendYield).toBeNull();
  expect(expiry.fit).not.toBeNull();
  const snapshot = { symbol: "^VIX", spot: 100, expiries: [expiry] } as SurfaceSnapshot;
  expect(buildSurfaceGrid(snapshot, { axis: "delta", coordinates: [0] }).rows[0]!.cells[0]!.volatility).toBeGreaterThan(0);
});

test("the delta axis centres ATM on the delta-neutral straddle strike, between 45P and 45C", () => {
  const expiry = buildSurfaceExpiry({ chain: chain(), expiration, spot: 100, curve, now });
  const snapshot = { symbol: "AAPL", spot: 100, phase: "ready", settings: DEFAULT_SURFACE_SETTINGS, catalogue: [expiration], requested: 1, loaded: 1,
    failed: 0, expiries: [expiry], failures: [], warnings: [], rateAsOf: null, fetchedAt: now } as SurfaceSnapshot;
  const row = buildSurfaceGrid(snapshot, { axis: "delta", coordinates: [-0.45, 0, 0.45] }).rows[0]!;
  const [put45, atm, call45] = row.cells.map((cell) => cell.strike!);
  expect(atm).toBeCloseTo(expiry.forward! * Math.exp(0.3 * 0.3 * expiry.years / 2), 1);
  expect(put45).toBeLessThan(atm!);
  expect(call45).toBeGreaterThan(atm!);
});

describe("25-delta skew", () => {
  // An SVI fit that prices every quoted strike but turns negative in total
  // variance far past them (rho near -1, a below zero), as live fits can.
  const fit: SmileFit = { method: "svi", years: 0.2, residual: 0, points: [], droppedPoints: 0, slopes: [], fallbackReason: null,
    parameters: { a: -0.0005, b: 0.05, rho: -0.999, m: 0, sigma: 0.1 } };
  const fitted = (strikes: number[]): SurfaceExpiry => {
    // q = r makes the forward the spot, so delta and the smile read on the same strikes.
    const expiry: SurfaceExpiry = { ...pendingSurfaceExpiry(expiration, now), state: "ready", years: 0.2, rate: 0.04,
      dividendYield: 0.04, forward: 100, fit, points: strikes.map((strike) => ({ strike }) as SurfacePoint) };
    expiry.atmIV = evaluateSurfaceSmile(expiry, 100);
    return expiry;
  };
  const deltaCells = (expiry: SurfaceExpiry) => buildSurfaceGrid({ symbol: "AAPL", spot: 100, expiries: [expiry] } as SurfaceSnapshot,
    { axis: "delta" }).rows[0]!.cells.map((cell) => cell.volatility);

  test("a quoted expiry gets the 25-delta wings the Table's delta columns show, even where the fit fails far out", () => {
    const expiry = fitted([70, 80, 90, 95, 100, 105, 110, 120, 130]);
    const skew = surfaceExpirySkew(expiry, 100);
    const [, put25, , call25] = deltaCells(expiry);
    expect(skew.put25).toBeCloseTo(put25!, 8);
    expect(skew.call25).toBeCloseTo(call25!, 8);
    expect(skew.riskReversal).toBeCloseTo(call25! - put25!, 8);
    expect(skew.riskReversal!).toBeLessThan(0);
    expect(skew.butterfly).toBeCloseTo((put25! + call25!) / 2 - evaluateSurfaceSmile(expiry, expiry.forward!)!, 8);
    expect(surfaceSkewRow({ ...expiry, skew }).gap).toBeNull();
  });

  test("quotes that stop short of a 25-delta strike say which wing is missing instead of extrapolating", () => {
    const expiry = fitted([70, 80, 90, 95, 100, 101]);
    const skew = surfaceExpirySkew(expiry, 100);
    expect(skew.put25).not.toBeNull();
    expect([skew.call25, skew.riskReversal, skew.butterfly]).toEqual([null, null, null]);
    expect(surfaceSkewRow({ ...expiry, skew })).toMatchObject({ gap: "no 25D call", moneynessGap: "not quoted" });
    expect(skewGap({ ...expiry, fit: null, skew })).toBe("no smile fit");
  });

  test("the fly, 90/110 and slope are measured from the forward, not from a spot several percent below it", () => {
    // Two years out with the forward 8% over spot, as an index ETF's carry puts it: the skewed smile reads
    // well over its at-the-forward level at the spot, which dragged long-dated flies below zero.
    const years = 2, forward = 108, rate = 0.04;
    const longFit: SmileFit = { method: "svi", years, residual: 0, points: [], droppedPoints: 0, slopes: [], fallbackReason: null,
      parameters: { a: 0.06, b: 0.1, rho: -0.6, m: 0, sigma: 0.2 } };
    const atSpot = (spot: number) => {
      // The parity carry each spot implies for the same forward, as buildSurfaceExpiry derives it.
      const expiry: SurfaceExpiry = { ...pendingSurfaceExpiry(expiration, now), state: "ready", years, rate, forward,
        dividendYield: rate - Math.log(forward / spot) / years, fit: longFit,
        points: [40, 60, 80, 100, 108, 120, 140, 180, 240].map((strike) => ({ strike }) as SurfacePoint) };
      expiry.atmIV = evaluateSurfaceSmile(expiry, spot);
      return { expiry, skew: surfaceExpirySkew(expiry, spot) };
    };
    const { expiry, skew } = atSpot(100);
    const smile = (strike: number) => evaluateSurfaceSmile(expiry, strike)!;
    expect(skew.atm).toBeCloseTo(0.2, 10);
    expect(skew.butterfly).toBeCloseTo((skew.put25! + skew.call25!) / 2 - smile(forward), 10);
    expect(skew.butterfly!).toBeGreaterThan(0);
    expect((skew.put25! + skew.call25!) / 2 - smile(100)).toBeLessThan(0);
    expect(skew.moneynessSkew).toBeCloseTo(smile(0.9 * forward) - smile(1.1 * forward), 10);
    // A spot move leaves ATM and 90/110 where they are; the fly moves only through the wings' spot delta.
    const moved = atSpot(102).skew;
    expect(moved.atm).toBe(skew.atm);
    expect(moved.moneynessSkew).toBe(skew.moneynessSkew);
    const slopes = withSurfaceTermSlopes([{ ...expiry, skew }, { ...expiry, years: 3, skew: { ...skew, atm: 0.21 } }]);
    expect(slopes[0]!.termSlope).toBeCloseTo(0.01, 10);
  });

  test("the ATM slope out of an expiry under a week away is left out, and says so", () => {
    const slope = (days: number) => surfaceSkewRow({ ...fitted([90, 100, 110]), years: days / 365, termSlope: 3.79 });
    expect(slope(3)).toMatchObject({ termSlope: null, termSlopeHidden: true });
    expect(slope(7)).toMatchObject({ termSlope: 3.79, termSlopeHidden: false });
  });

  test("no slope is annualised across less than two weeks: it reaches to the first expiry at least 14 days on", () => {
    // QQQ's 19 and 20 Nov weeklies a day apart read 292 points a year.
    const at = (days: number, atm: number): SurfaceExpiry => ({ ...pendingSurfaceExpiry(expiration + days * 86_400, now), years: days / 365,
      skew: { ...fitted([90, 100, 110]).skew, atm } });
    const [first, second, third, last] = withSurfaceTermSlopes([at(9, 0.3), at(10, 0.33), at(23, 0.31), at(24, 0.32)]);
    expect(first!.termSlope).toBeCloseTo(0.01 / (14 / 365), 10);
    // Day 23 is 13 days past day 10, so its slope reaches to day 24.
    expect(second!.termSlope).toBeCloseTo(-0.01 / (14 / 365), 10);
    expect([third!.termSlope, last!.termSlope]).toEqual([null, null]);
  });
});

test("each calendar arbitrage warning names its two expiries and the moneyness where total variance falls", () => {
  const flat = (volatility: number): SmileFit => ({ method: "svi", years: 0.1, residual: 0, points: [], droppedPoints: 0, slopes: [],
    fallbackReason: null, parameters: { a: volatility ** 2 * 0.1, b: 0, rho: 0, m: 0, sigma: 0.1 } });
  const expiry = (date: number, years: number, volatility: number): SurfaceExpiry => ({ ...pendingSurfaceExpiry(date / 1000, now),
    state: "ready", years, forward: 100, rate: 0.04, dividendYield: 0.04, fit: { ...flat(volatility), years },
    points: [50, 100, 200].map((strike) => ({ strike }) as SurfacePoint) });
  // Total variance falls from 19 to 20 Nov at every moneyness: one line for the pair, every moneyness on it.
  expect(surfaceCalendarWarnings([expiry(Date.UTC(2026, 10, 19), 0.1, 0.3), expiry(Date.UTC(2026, 10, 20), 0.11, 0.2),
    expiry(Date.UTC(2026, 11, 18), 0.3, 0.3)]))
    .toEqual(["Calendar arbitrage 2026-11-19 to 2026-11-20 at 80%, 90%, 95%, 100%, 105%, 110% and 120% of the forward"]);
  expect(surfaceCalendarWarnings([expiry(Date.UTC(2026, 10, 19), 0.1, 0.3), expiry(Date.UTC(2026, 11, 18), 0.3, 0.3)])).toEqual([]);
});

// fn OVDV IBIT dated the surface by its newest expiry (18:51) while its capture dated the oldest (18:23).
test("every route dates a live surface by its oldest loaded expiry, and a smile by the one expiry it shows", () => {
  const expiry = (asOf: string, state = "ready") => ({ state, asOf, dataSource: "delayed", delayMinutes: 15, stale: false }) as unknown as SurfaceExpiry;
  const expiries = [expiry("2026-12-01T18:51:00.000Z"), expiry("2026-12-01T18:23:19.000Z"), expiry("2026-12-01T17:00:00.000Z", "loading")];
  expect(surfaceFeedFreshness({ expiries }, 15)).toEqual({ asOf: "2026-12-01T18:23:19.000Z", status: "delayed", delayMinutes: 15 });
  expect(surfaceFeedFreshness({ expiries: [expiries[0]!] }, 15)).toEqual({ asOf: "2026-12-01T18:51:00.000Z", status: "delayed", delayMinutes: 15 });
  expect(surfaceFeedFreshness({ expiries }, 15, { exchange: "NYSE" })).toMatchObject({
    asOf: "2026-12-01T18:23:19.000Z",
    status: "delayed",
    delayMinutes: 15,
    observations: [{ asOf: "2026-12-01T18:23:19.000Z", sessionExchange: "OPTIONS" }],
  });
});

test("closed-market options snapshot is dated, labeled markets closed, and never marked stale after in-session TTL", () => {
  setReaderClockZone("UTC");
  const sunday = Date.parse("2026-12-06T15:00:00Z");
  const fridayCloseChain: OptionsChain = {
    underlyingSymbol: "FXY",
    expirationDates: [Date.UTC(2026, 11, 18) / 1000],
    calls: [],
    puts: [],
    dataSource: "delayed",
    delayMinutes: 15,
    asOf: "2026-12-04T20:59:56Z",
  };
  const expiredTtlEntry = { staleAt: sunday - 60_000 };
  // Weekend last-session close is NOT stale when the 5-minute in-session cache TTL expires.
  expect(isOptionsChainEntryStale(expiredTtlEntry, fridayCloseChain, sunday, "NYSE")).toBe(false);
  // A chain from an earlier session (Thursday) IS stale even on Sunday.
  expect(isOptionsChainEntryStale(expiredTtlEntry, { ...fridayCloseChain, asOf: "2026-12-03T20:59:56Z" }, sunday, "NYSE")).toBe(true);
  // During Monday's regular US options session, an expired cache TTL IS stale.
  const mondayOpen = Date.parse("2026-12-07T16:00:00Z");
  expect(isOptionsChainEntryStale({ staleAt: mondayOpen - 60_000 }, fridayCloseChain, mondayOpen, "NYSE")).toBe(true);

  const expiry = { state: "ready", asOf: "2026-12-04T20:59:56Z", dataSource: "delayed", delayMinutes: 15, stale: false } as unknown as SurfaceExpiry;
  const label = surfaceFreshnessLabel({ expiries: [expiry] } as unknown as SurfaceSnapshot, 15, { closed: true, now: sunday });
  expect(label).toContain("markets closed");
  expect(label).toContain("4 Dec");
  expect(label).not.toContain("stale");
});

test("blankGridExpiryNotes explains ready expiries whose narrow strikes fall between displayed moneyness columns", () => {
  const jan2027 = Date.UTC(2027, 0, 15) / 1000;
  const narrow = {
    ...pendingSurfaceExpiry(jan2027, now),
    state: "ready" as const,
    years: 40 / 365,
    forward: 30.1,
    rate: 0.04,
    dividendYield: 0,
    fit: { method: "monotone-cubic" as const, years: 40 / 365, residual: 0, points: [], droppedPoints: 0, slopes: [], fallbackReason: null, parameters: null },
    points: [29, 30].map((strike) => ({ strike, side: "call", moneyness: strike / 30.02, forwardMoneyness: strike / 30.1, volatility: 0.08 }) as unknown as SurfacePoint),
  };
  const snap: SurfaceSnapshot = {
    symbol: "UUP",
    spot: 30.02,
    spotAsOf: "2026-12-04T20:59:56Z",
    phase: "ready",
    settings: DEFAULT_SURFACE_SETTINGS,
    catalogue: [jan2027],
    requested: 1,
    loaded: 1,
    failed: 0,
    expiries: [narrow],
    failures: [],
    warnings: [],
    rateAsOf: "2026-12-04",
    fetchedAt: now,
  };
  const grid = buildSurfaceGrid(snap, { axis: "spot", tenors: "listed" });
  const notes = blankGridExpiryNotes(snap, grid, "spot");
  expect(notes).toHaveLength(1);
  expect(notes[0]!.warning).toContain("strikes 29-30");
  expect(notes[0]!.warning).toContain("--axis strike");
  expect(notes[0]!.warning).toContain("--tab smile");
});

test("buildDistinctAxisTicks never emits duplicate labels on tight smile domains", () => {
  const ticks = buildDistinctAxisTicks(1.015, 1.045, (value, decimals) => `${(value * 100).toFixed(decimals)}%`, { count: 5 });
  const labels = ticks.map((tick) => tick.label);
  expect(new Set(labels).size).toBe(labels.length);
  expect(labels.length).toBeGreaterThanOrEqual(2);
  // Extra precision fallback keeps distinct labels even on sub-1% spans.
  const ultraTight = buildDistinctAxisTicks(0.996, 1.004, (value, decimals) => `${(value * 100).toFixed(decimals)}%`, { count: 4 });
  expect(new Set(ultraTight.map((tick) => tick.label)).size).toBe(ultraTight.length);
});
