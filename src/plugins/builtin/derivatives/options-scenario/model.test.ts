import { hydrateTickerMetadata } from "../../../../tickers/metadata";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { daysToExpiryFrom, valueOption } from "../../shared/volatility";
import {
  buildScenario, expiryRisk, formatCloseSurfaceLegsSummary, optionExpirationClose, parseLegs, scenarioDateLabels, scenarioLegsText, scenarioValue, validatePosition,
  type ScenarioLeg, type ScenarioPosition,
} from "./model";
import { liveScenarioPosition } from "./live";
import { closeSurfaceTag } from "../vol-surface/stored";
import { optionsScenarioHeadless } from "./headless";
import { scenarioCollar } from "./collar";
import { CachedQuery } from "../../../../data/cached-query";
import { MarketDataCoordinator } from "../../../../market-data/coordinator";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../../../test-support/data-provider";
import type { DataProvider } from "../../../../types/data-provider";
import type { OptionsChain, Quote, TickerFinancials } from "../../../../types/financials";
import { DATA_SERVICE_UNREACHABLE_MESSAGE } from "../../../../utils/network-failure";
import type { ImpliedVolatilityApi } from "../iv-history/client";
import { vcaUniverse } from "../iv-history/universe";
import { screenRiskReversalNote, type RichCheapRow } from "../iv-history/model";
import { formatPoints } from "../iv-history/format";
import { loadScenarioMarket, scenarioPositionFromSettings, scenarioSpotBasis, type ScenarioLoaderDependencies } from "./client";
import { restoreSavedStrategies, scenarioVixExpiration, withScenarioLeg } from "./state";
import { formatScenarioFieldNumber, saveScenarioLeg } from "./editor";
import { sanitizeNumberInput } from "../../../../components/ui/fields";
import { hedgeInputsFromSettings, parseHedgeAmount, scenarioHedgeBudget } from "./hedge";
import { CSP_SCREEN_DEFAULTS, cspEarningsCell, cspEarningsText, loadCspScreen, type CspScreenCriteria } from "./csp-screen";
import { scenarioFreshness, scenarioQuoteTimes, scenarioQuoteTimesLabel } from "./freshness";
import { formatReaderSpan, setReaderClockZone } from "../../../../utils/utc-time";
import { apiClient } from "../../../../api-client";
import { buildFunctionReport } from "../../../../cli/pane-functions/report";
import { parsePaneFunctionArgs } from "../../../../cli/pane-functions/options";
import { resolvePaneFunction } from "../../../../cli/pane-functions/resolver";
import { renderReportCsv } from "../../../../cli/report-tables";
import type { MarketContext } from "../../../../cli/types";
import { createDefaultConfig } from "../../../../types/config";
import { optionsScenarioModule } from ".";

const DAY_MS = 86_400_000;
const AS_OF = Date.UTC(2026, 8, 22, 16);
const EXPIRATION = Date.UTC(2026, 11, 18) / 1000;
const leg = (patch: Partial<ScenarioLeg> = {}): ScenarioLeg => ({ id: "call", side: "call", quantity: 1,
  strike: 100, expiration: EXPIRATION, price: 5, volatility: 0.25, multiplier: 100, ...patch });
const position = (legs: ScenarioLeg[] = [leg()], patch: Partial<ScenarioPosition> = {}): ScenarioPosition => ({
  symbol: "TEST", currency: "USD", spot: 100, rate: 0.04, dividendYield: 0.015, asOf: AS_OF, legs, ...patch,
});

test("a VX vertical uses its expiry future for both midpoint IV and terminal P&L", () => {
  const expiry = Date.parse("2027-01-20") / 1000;
  const asOf = Date.parse("2026-12-11T21:14:00Z");
  const spot = 22.6516;
  const calls = [23, 23.5].map((strike, index) => {
    const price = index ? 2.44 : 2.58;
    return { contractSymbol: `VX${strike}`, strike, bid: price - .01, ask: price + .01, expiration: expiry,
      currency: "USD", lastPrice: price, change: 0, percentChange: 0, inTheMoney: false, impliedVolatility: .5,
      volume: 100, openInterest: 100, lastTradeDate: asOf / 1000 };
  });
  const settings = { symbol: "^VIX", strategy: "vertical", strike: "23" };
  const market = { symbol: "^VIX", spot, asOf, currency: "USD", rate: .043, dividendYield: null, expirationDates: [expiry],
    modelSpot: { basis: "future" as const, price: spot, observedAt: asOf, valuationTime: asOf, session: null, futureSymbol: "VX/F7", futureExpiry: "2027-01-20" },
    chain: { underlyingSymbol: "^VIX", expirationDates: [expiry], calls, puts: [], asOf: new Date(asOf).toISOString() },
    source: null, underlyingQuote: null, rateAsOf: [], warnings: [] };
  const priced = scenarioPositionFromSettings(settings, market)!;
  expect(priced.futureExpiry).toBe("2027-01-20");
  const typed = { symbol: "^VIX", legs: "call,23,2027-01-20,1,2.58,92", expiration: "2026-12-16" };
  expect(scenarioVixExpiration(typed)).toBe(expiry);
  expect(scenarioVixExpiration({ seedLeg: JSON.stringify(priced.legs[0]) })).toBe(expiry);
  expect(scenarioPositionFromSettings(typed, market)?.futureExpiry).toBe("2027-01-20");
  const wrong = { ...market, modelSpot: { ...market.modelSpot, futureExpiry: "2026-12-16" } };
  expect(() => scenarioPositionFromSettings(typed, wrong)).toThrow("VX future");
  expect(() => scenarioPositionFromSettings(settings, wrong)).toThrow("VX future");
  expect(() => scenarioPositionFromSettings(typed, { ...market, modelSpot: null })).toThrow("No matching VX");
  expect(priced.legs[0]!.volatility).toBeCloseTo(.9202, 3);
  expect(priced.legs[1]!.volatility).toBeCloseTo(.9411, 3);
  expect(scenarioValue(priced, spot, asOf).pnl).toBeCloseTo(0, 3);
  expect(scenarioValue(priced, spot, optionExpirationClose(expiry)).pnl).toBeCloseTo(-14);
  expect(() => scenarioPositionFromSettings(settings, { ...market, modelSpot: null })).toThrow("No matching VX");
});

test("VIX edits, seeded positions and saved strategies must keep a single matching expiry", () => {
  const jan = leg({ expiration: Date.parse("2027-01-20") / 1000 });
  const base = position([jan], { symbol: "^VIX", futureExpiry: "2027-01-20" });
  const controls = { date: AS_OF, volShift: 0, spotRange: .3 };
  expect(withScenarioLeg(base, { ...jan, price: 4 }).legs[0]!.price).toBe(4);
  for (const date of ["2027-02-17", "2027-01-13"]) {
    const other = leg({ id: "other", expiration: Date.parse(date) / 1000 });
    expect(() => withScenarioLeg(base, other)).toThrow("one expiry");
    expect(() => withScenarioLeg(base, { ...other, id: jan.id })).toThrow("VX future");
    for (const invalid of [{ ...base, legs: [jan, other], futureExpiry: undefined }, { ...base, legs: [other] }]) {
      expect(() => scenarioPositionFromSettings({ symbol: "^VIX", seedPosition: invalid })).toThrow("VX future");
      expect(() => buildScenario(invalid)).toThrow("VX future");
      const restored = restoreSavedStrategies([{ id: "one", name: "spread", position: invalid, controls }]);
      expect(restored.strategies).toHaveLength(0);
      expect(restored.warnings[0]).toContain("VX future");
    }
    expect(validatePosition(position([jan, other]))).toBeNull();
  }
});

test("the leg editor saves locale numbers as separate fields and never commits a fractional contract count", () => {
  const draft = (text: string, decimal = true) => [...text].reduce((raw, key) => sanitizeNumberInput(raw + key, decimal, false), "");
  const fields = { strike: draft("1.234,5"), expiration: "2027-01-20", price: draft("21,80"),
    volatility: draft("92,02"), multiplier: draft("100", false), quantity: draft("2", false) };
  const saved: ScenarioLeg[] = [];
  const save = (changes: Partial<typeof fields>) => saveScenarioLeg("edited", "call", "sell", { ...fields, ...changes },
    (leg) => { saved.push(leg); });
  save({});
  expect(saved[0]).toMatchObject({ id: "edited", quantity: -2, strike: 1234.5, price: 21.8, multiplier: 100 });
  expect(saved[0]!.volatility).toBeCloseTo(.9202);
  save({ price: draft("1,234.5") });
  expect(saved[1]!.price).toBe(1234.5);
  for (const fraction of ["1.5", "1,5"]) expect(() => save({ quantity: draft(fraction, false) })).toThrow("whole number");
  expect(() => save({ price: draft("1,234") })).toThrow("could be");
  expect(() => save({ multiplier: draft("10.5", false) })).toThrow("whole number");
  expect(saved).toHaveLength(2);
});

describe("scenario aggregation", () => {
  const legs = [leg({ quantity: 2 }), leg({ id: "put", side: "put", strike: 95, quantity: -3,
    price: 3.5, multiplier: 10, volatility: 0.31 })];
  const p = position(legs);
  const date = AS_OF + 5 * DAY_MS;
  const shift = 0.04;

  test("signed quantities and per-leg multipliers apply to every value and entry cash flow", () => {
    const result = scenarioValue(p, 103, date, shift);
    const singles = legs.map((item) => valueOption({ side: item.side, spot: 103,
      strike: item.strike, daysToExpiry: daysToExpiryFrom(item.expiration, date), rate: p.rate,
      dividendYield: p.dividendYield, volatility: item.volatility + shift }));
    for (const key of ["price", "delta", "gamma", "thetaPerDay", "vegaPerPoint", "rhoPerPoint"] as const) {
      expect(result[key]).toBeCloseTo(singles[0]![key] * 200 - singles[1]![key] * 30, 8);
    }
    expect(result.pnl).toBeCloseTo(result.price - (5 * 200 - 3.5 * 30), 8);
    const opposite = scenarioValue(position(legs.map((item) => ({ ...item, quantity: -item.quantity }))), 103, date, shift);
    for (const key of Object.keys(result) as Array<keyof typeof result>) expect(opposite[key]).toBeCloseTo(-result[key], 8);
  });

  test("aggregate Greeks agree with perturbations in position P&L in displayed units", () => {
    const spot = 103;
    const result = scenarioValue(p, spot, date, shift);
    const ds = 0.02, dv = 0.00001, dr = 0.000001, dt = 0.001;
    const at = (spot: number, date: number, volShift: number) => scenarioValue(p, spot, date, volShift).pnl;
    const up = at(spot + ds, date, shift), down = at(spot - ds, date, shift);
    expect(result.delta).toBeCloseTo((up - down) / (2 * ds), 2);
    expect(result.gamma).toBeCloseTo((up + down - 2 * result.pnl) / (ds * ds), 2);
    expect(result.thetaPerDay).toBeCloseTo((at(spot, date + dt * DAY_MS, shift)
      - at(spot, date - dt * DAY_MS, shift)) / (2 * dt), 3);
    expect(result.vegaPerPoint).toBeCloseTo((at(spot, date, shift + dv) - at(spot, date, shift - dv)) / (200 * dv), 3);
    const rateUp = scenarioValue({ ...p, rate: p.rate + dr }, spot, date, shift).pnl;
    const rateDown = scenarioValue({ ...p, rate: p.rate - dr }, spot, date, shift).pnl;
    expect(result.rhoPerPoint).toBeCloseTo((rateUp - rateDown) / (200 * dr), 3);
  });

  test("expiry has intrinsic value and keeps the signed premium already paid or received", () => {
    const result = scenarioValue(p, 110, optionExpirationClose(EXPIRATION));
    expect(result).toEqual({ price: 2000, pnl: 1105, delta: 200, gamma: 0, thetaPerDay: 0,
      vegaPerPoint: 0, rhoPerPoint: 0 });
  });

  test("zero spot and zero volatility preserve finite discounted payoff and Greeks", () => {
    const p = position([leg({ side: "put", volatility: 0, strike: 90 })], { spot: 0 });
    const value = scenarioValue(p, 0, AS_OF);
    const years = daysToExpiryFrom(EXPIRATION, AS_OF) / 365;
    expect(value.price).toBeCloseTo(9000 * Math.exp(-p.rate * years), 8);
    expect(value.delta).toBeCloseTo(-100 * Math.exp(-p.dividendYield * years), 8);
    expect(value.gamma).toBe(0);
    expect(value.vegaPerPoint).toBe(0);
    const scenario = buildScenario(p);
    expect(scenario.grid.every((row) => row.move === null)).toBe(true);
    expect(scenario.payoff.every((point) => Object.values(point).every(Number.isFinite))).toBe(true);
    expect(JSON.stringify(scenario)).not.toContain("NaN");
    expect(scenario.grid.at(-1)!.spot).toBeGreaterThan(90);
  });
});

describe("exact terminal risk", () => {
  test("debit spread roots and bounds are independent of the chart spot range", () => {
    const p = position([leg({ strike: 100, price: 7 }), leg({ id: "short", strike: 110, quantity: -1, price: 3 })]);
    expect(expiryRisk(p)).toEqual({ breakevens: [104], maxProfit: 600, maxLoss: 400,
      unlimitedProfit: false, unlimitedLoss: false, reason: null });
    expect(buildScenario(p, { spotRange: 0.001 }).expiryRisk).toEqual(expiryRisk(p));
    const reversed = position(p.legs.map((item) => ({ ...item, quantity: -item.quantity })));
    expect(expiryRisk(reversed)).toMatchObject({ breakevens: [104], maxProfit: 400, maxLoss: 600 });
  });

  test("long and short straddles include both roots and identify the infinite tail", () => {
    const p = position([leg({ price: 6 }), leg({ id: "put", side: "put", price: 4 })]);
    expect(expiryRisk(p)).toEqual({ breakevens: [90, 110], maxProfit: null, maxLoss: 1000,
      unlimitedProfit: true, unlimitedLoss: false, reason: null });
    expect(expiryRisk(position(p.legs.map((item) => ({ ...item, quantity: -1 }))))).toEqual({
      breakevens: [90, 110], maxProfit: 1000, maxLoss: null, unlimitedProfit: false, unlimitedLoss: true, reason: null,
    });
  });

  test("the nonnegative spot boundary makes a long put's maximum finite", () => {
    expect(expiryRisk(position([leg({ side: "put", price: 5 })]))).toEqual({
      breakevens: [95], maxProfit: 9500, maxLoss: 500, unlimitedProfit: false, unlimitedLoss: false, reason: null,
    });
    expect(expiryRisk(position([leg({ side: "put", quantity: -2, multiplier: 10, price: 5 })]))).toMatchObject({
      breakevens: [95], maxProfit: 100, maxLoss: 1900,
    });
  });

  test("finds a kink root exactly once and reports bounded zero-profit intervals by their boundaries", () => {
    const butterfly = position([leg({ strike: 90, price: 5 }), leg({ id: "middle", strike: 100, quantity: -2, price: 0 }),
      leg({ id: "high", strike: 110, price: 5 })]);
    expect(expiryRisk(butterfly)).toMatchObject({ breakevens: [100], maxProfit: 0, maxLoss: 1000 });
    expect(expiryRisk(position([leg({ price: 0 })]))).toMatchObject({ breakevens: [0, 100], maxLoss: 0, unlimitedProfit: true });
  });

  test("a collar's shares cap its loss at the floor and its profit at the cap; the options alone lose without limit", () => {
    // 100 shares bought at 100, the 90 put bought at 2 and the 110 call sold at 3: a 1.00 credit.
    const options = [leg({ id: "put", side: "put", strike: 90, price: 2 }), leg({ id: "call", strike: 110, quantity: -1, price: 3 })];
    const collar = position(options, { underlying: { quantity: 100, price: 100 } });
    expect(expiryRisk(collar)).toEqual({ breakevens: [99], maxProfit: 1100, maxLoss: 900,
      unlimitedProfit: false, unlimitedLoss: false, reason: null });
    expect(scenarioCollar(collar, "typed")).toMatchObject({ netPremium: 1, netPremiumTotal: 100, floor: 91, cap: 111 });
    // Shares count at spot: one delta each, their move in P&L, nothing in the option Greeks.
    const shares = scenarioValue(collar, 104, AS_OF), alone = scenarioValue(position(options), 104, AS_OF);
    for (const [key, value] of [["price", 10_400], ["pnl", 400], ["delta", 100], ["gamma", 0], ["vegaPerPoint", 0]] as const) {
      expect(shares[key] - alone[key]).toBeCloseTo(value, 8);
    }
    const uncovered = position(options);
    expect(expiryRisk(uncovered)).toMatchObject({ maxLoss: null, unlimitedLoss: true, breakevens: [111] });
    expect(scenarioCollar(uncovered, "typed")).toMatchObject({ floor: null, cap: null, shares: 0 });
    // Short shares against the same options add to the call's tail.
    expect(expiryRisk(position(options, { underlying: { quantity: -100, price: 100 } })).unlimitedLoss).toBe(true);
  });

  test("fractional multiplier cancellation does not manufacture an infinite tail", () => {
    const p = position([leg({ multiplier: 0.1 }), leg({ id: "second", multiplier: 0.2 }),
      leg({ id: "short", quantity: -1, multiplier: 0.3 })]);
    expect(expiryRisk(p)).toMatchObject({ unlimitedProfit: false, unlimitedLoss: false });
    expect(expiryRisk(position([leg({ multiplier: 0.1000001 }),
      leg({ id: "short", quantity: -1, multiplier: 0.1 })])).unlimitedProfit).toBe(true);
  });

  test("mixed expirations do not claim terminal roots or sampled maxima", () => {
    const p = position([leg(), leg({ id: "later", quantity: -1, expiration: Date.UTC(2027, 0, 15) / 1000 })]);
    expect(expiryRisk(p)).toMatchObject({ breakevens: [], maxProfit: null, maxLoss: null,
      unlimitedProfit: false, unlimitedLoss: false });
    expect(expiryRisk(p).reason).toContain("Mixed expirations");
    const result = buildScenario(p);
    expect(result.warnings.some((warning) => warning.includes("Mixed expirations"))).toBe(true);
    const atMoney = result.payoff.find((point) => point.spot === 100)!;
    const remainingLeg = valueOption({ side: "call", spot: 100, strike: 100,
      rate: p.rate, dividendYield: p.dividendYield, volatility: 0.25,
      daysToExpiry: daysToExpiryFrom(p.legs[1]!.expiration, result.expiryDate) });
    expect(atMoney.expiry).toBeCloseTo(-100 * remainingLeg.price, 8);
    expect(result.dates.at(-1)).toBe(optionExpirationClose(EXPIRATION));
  });
});

describe("scenario controls and dates", () => {
  test("grid dates span through the first 16:00 ET close, with uniform tenor spacing", () => {
    const scenario = buildScenario(position());
    // Twenty even steps, spot on its own row, plus the 105 breakeven as a landmark row;
    // the 100 strike coincides with the spot step and is not duplicated.
    expect(scenario.grid).toHaveLength(22);
    expect(scenario.grid[0]!.spot).toBe(80);
    expect(scenario.grid[10]!.move).toBe(0);
    expect(scenario.grid.at(-1)!.spot).toBe(120);
    expect(scenario.grid.filter((row) => row.landmark)).toEqual([expect.objectContaining({ spot: 105, landmark: "breakeven" })]);
    expect(scenario.grid.map((row) => row.spot)).toEqual([...scenario.grid.map((row) => row.spot)].sort((a, b) => a - b));
    expect(scenario.dates).toHaveLength(5);
    expect(scenario.dates[0]).toBe(AS_OF);
    expect(scenario.expiryDate).toBe(Date.UTC(2026, 11, 18, 21));
    for (let i = 1; i < 5; i += 1) {
      expect(scenario.dates[i]! - scenario.dates[i - 1]!).toBe((scenario.expiryDate - AS_OF) / 4);
    }
    expect(optionExpirationClose(Date.UTC(2026, 8, 25, 23) / 1000)).toBe(Date.UTC(2026, 8, 25, 20));
  });

  test("the scenario date is a grid column, and no two columns read the same day", () => {
    // Valued on 5 Oct: that day is a column beside the even steps, and the valuation is at it.
    const date = Date.UTC(2026, 9, 5);
    const valued = buildScenario(position(), { date });
    expect(valued.dates).toContain(date);
    expect(scenarioDateLabels(valued.dates)).toContain("2026-10-05");
    // Three days out, the last even step falls on the close's day and gives way to it.
    const near = buildScenario(position([leg({ expiration: Date.UTC(2026, 8, 25) / 1000 })]));
    expect(scenarioDateLabels(near.dates)).toEqual(["2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"]);
    // On its expiry day the origin and the close share the day and say their times.
    const sameDay = buildScenario(position([leg({ expiration: Date.UTC(2026, 8, 22) / 1000 })], { asOf: Date.UTC(2026, 8, 22, 14, 30) }));
    expect(scenarioDateLabels(sameDay.dates)).toEqual(["2026-09-22 14:30", "2026-09-22 20:00"]);
  });

  test("clamps selected dates to the supported horizon but rejects unsafe direct valuations", () => {
    const p = position();
    const close = optionExpirationClose(EXPIRATION);
    expect(buildScenario(p, { date: AS_OF - DAY_MS }).controls.date).toBe(AS_OF);
    const last = buildScenario(p, { date: close + DAY_MS });
    expect(last.controls.date).toBe(close);
    expect(last.warnings).toHaveLength(1);
    expect(last.payoff.every((point) => point.selected === point.expiry)).toBe(true);
    expect(() => scenarioValue(p, 100, close + 1)).toThrow(/first expiration/);
    expect(() => scenarioValue(p, 100, AS_OF - 1)).toThrow(/as-of/);
  });

  test("rejects stale expired positions instead of reusing current spot as settlement", () => {
    const close = optionExpirationClose(EXPIRATION);
    const expired = position([leg()], { asOf: close + 1 });
    expect(validatePosition(expired)).toContain("has expired");
    expect(() => buildScenario(expired)).toThrow(/has expired/);
    expect(expiryRisk(expired).maxProfit).toBeNull();
    const atClose = buildScenario(position([leg()], { asOf: close }));
    expect(atClose.dates).toEqual([close]);
    expect(atClose.valuation.pnl).toBe(-500);
  });

  test("an additive vol shift affects every date before expiry and floors only below zero", () => {
    const p = position();
    const base = buildScenario(p);
    const shifted = buildScenario(p, { volShift: 0.1 });
    expect(shifted.valuation.price).toBeGreaterThan(base.valuation.price);
    expect(shifted.payoff.map((point) => point.expiry)).toEqual(base.payoff.map((point) => point.expiry));
    const floored = buildScenario(p, { volShift: -0.4 });
    expect(floored.valuation).toEqual(scenarioValue(position([leg({ volatility: 0 })]), 100, AS_OF));
    expect(floored.warnings).toContain("Shifted volatility was floored at zero.");
  });
});

describe("typed legs and restored inputs", () => {
  test("parses signed legs, zero premium/IV, custom multipliers and exponents", () => {
    const legs = parseLegs("call,100,2026-12-18,2,5.25,25; put,90,2026-12-18,-1,0,0,10");
    expect(legs[0]).toMatchObject({ quantity: 2, price: 5.25, volatility: 0.25, multiplier: 100 });
    expect(legs[1]).toMatchObject({ side: "put", quantity: -1, price: 0, volatility: 0, multiplier: 10 });
    expect(validatePosition(JSON.parse(JSON.stringify(position(legs))))).toBeNull();
    expect(parseLegs("call,100,2026-12-18,1,1e-10,1e-10,1e-8")[0]).toMatchObject({ price: 1e-10, volatility: 1e-12, multiplier: 1e-8 });
  });

  test("rejects malformed leg syntax without silently coercing blanks, dates or fractions", () => {
    for (const input of ["", "call,100,2026-12-18,1,5", "call,100,2026-12-18,1,5,25;", "call,100,2026-12-18,1,5,25,",
      "call,100,2026-02-30,1,5,25", "call,100,2026-2-20,1,5,25", "call,100,2026-12-18,0,5,25",
      "call,100,2026-12-18,1.5,5,25", "call,100,2026-12-18,1,,25", "call,0x64,2026-12-18,1,5,25",
      "call,Infinity,2026-12-18,1,5,25", "call,100,2026-12-18,1,-5,25", "call,100,2026-12-18,1,5,-25",
      "call,100,2026-12-18,1,5,25,0", "other,100,2026-12-18,1,5,25", "call,100,2026-12-18,9007199254740992,5,25"] ) {
      expect(() => parseLegs(input), input).toThrow();
    }
  });

  test("validates persisted object shapes, duplicate ids and nonfinite model controls", () => {
    const broken: unknown[] = [null, {}, { ...position(), legs: null }, { ...position(), legs: [null] },
      position([leg(), leg()]), position([leg({ quantity: 0 })]), position([leg({ expiration: Number.NaN })]),
      position([leg({ volatility: Number.POSITIVE_INFINITY })]), position([leg({ multiplier: -1 })]),
      { ...position(), rate: "0.04" }, { ...position(), spot: Number.NaN }, { ...position(), asOf: 1e100 }];
    for (const input of broken) expect(validatePosition(input as ScenarioPosition)).not.toBeNull();
    for (const controls of [{ volShift: Number.NaN }, { date: Number.POSITIVE_INFINITY }, { spotRange: 0 }]) {
      expect(() => buildScenario(position(), controls)).toThrow();
    }
    expect(() => scenarioValue(position(), -1, AS_OF)).toThrow();
    expect(() => buildScenario(position(), { spotRange: Number.MAX_VALUE })).toThrow(/precision/);
  });
});

test("the legs a scenario values read as a trader says them, each with its expiry only when they differ", () => {
  const jan = Date.UTC(2027, 0, 15) / 1000;
  const mar = Date.UTC(2027, 2, 19) / 1000;
  const named = (legs: ScenarioLeg[]) => scenarioLegsText({ symbol: "SPY", legs });
  // One expiry is the legend's to date.
  expect(named([leg({ side: "put", strike: 695, expiration: jan })])).toBe("Long 1 SPY 695 put");
  expect(named([leg({ side: "put", strike: 12.5, quantity: -2, expiration: jan })])).toBe("Short 2 SPY 12.5 put");
  expect(named([leg({ strike: 770, expiration: jan }), leg({ id: "b", strike: 780, quantity: -1, expiration: jan })]))
    .toBe("Long 1 SPY 770 call, Short 1 SPY 780 call");
  expect(named([leg({ strike: 770, expiration: jan }), leg({ id: "b", strike: 770, quantity: -1, expiration: mar })]))
    .toBe("Long 1 SPY 770 call · 2027-01-15, Short 1 SPY 770 call · 2027-03-19");
});

describe("cash-secured put screen chain freshness", () => {
  // A put screen through the app's own coordinator, whose source revalidates in the background as the terminal app's does.
  const NEAR = Date.UTC(2026, 11, 18) / 1000;
  const FAR = Date.UTC(2027, 0, 15) / 1000;
  const CLOSED = Date.UTC(2026, 10, 28, 15); // Saturday, US markets closed
  const ACTIVE = Date.UTC(2026, 10, 30, 16); // Monday 11:00 in New York
  const QUOTED_AT = "2026-11-27T18:15:00.000Z";
  const priced = (expiration: number, now: number) => {
    const daysToExpiry = daysToExpiryFrom(expiration, now);
    const contract = (side: "call" | "put", strike: number) => {
      const mid = valueOption({ side, spot: 100, strike, daysToExpiry, rate: 0.04, dividendYield: 0, volatility: 0.3 }).price;
      return { contractSymbol: `TEST${expiration}${side[0]}${strike}`, strike, currency: "USD", lastPrice: mid, change: 0, percentChange: 0,
        bid: Math.max(0.01, mid - 0.05), ask: mid + 0.05, impliedVolatility: 0.3, inTheMoney: false, expiration, lastTradeDate: 0 };
    };
    const strikes = [80, 85, 90, 95, 100, 105, 110, 115, 120];
    return { underlyingSymbol: "TEST", expirationDates: [NEAR, FAR], asOf: QUOTED_AT, dataSource: "delayed" as const,
      calls: strikes.map((strike) => contract("call", strike)), puts: strikes.map((strike) => contract("put", strike)) };
  };
  const ready = <T>(data: T) => ({ phase: "ready" as const, data, lastGoodData: data, source: "test", fetchedAt: 1, staleAt: null, error: null, attempts: [] });

  /** `refresh` is what reading a stored chain again answers: a current chain, a failure, or none listed. */
  function screen(now: number, refresh: "current" | Error | "none listed", stored = true) {
    const reads = new Map<string, number>();
    const queries = new Map<string, CachedQuery<OptionsChain>>();
    const provider = createTestDataProvider({
      revalidatesInBackground: true,
      getCachedQuery: ((_method: string, args: unknown[]) => {
        const expiration = args[2] as number | undefined;
        const key = String(expiration ?? "catalogue");
        let query = queries.get(key);
        if (!query) {
          const chain = priced(expiration ?? NEAR, now);
          query = new CachedQuery<OptionsChain>({
            // The copy a session read earlier, past its stale time: kept to show, never to rank.
            read: () => stored ? { value: chain, fetchedAt: 1, staleAt: 2, expiresAt: Number.MAX_SAFE_INTEGER, source: "test" } : null,
            fetch: async () => {
              reads.set(key, (reads.get(key) ?? 0) + 1);
              if (refresh instanceof Error) throw refresh;
              const value = refresh === "none listed" ? { underlyingSymbol: "TEST", expirationDates: [], calls: [], puts: [] } : chain;
              return { value, fetchedAt: Date.now(), staleAt: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER, source: "test" };
            },
          });
          queries.set(key, query);
        }
        return query;
      }) as DataProvider["getCachedQuery"],
    });
    const coordinator = new MarketDataCoordinator(provider);
    const scenario: ScenarioLoaderDependencies = {
      loadQuote: async () => ready({ symbol: "TEST", price: 100, currency: "USD", change: 0, changePercent: 0, lastUpdated: now - 60_000 } as Quote),
      loadSnapshot: async () => ready({ quote: { symbol: "TEST" }, fundamentals: { dividendYield: 0 } } as unknown as TickerFinancials),
      loadOptions: (request, options) => coordinator.loadOptions(request, options),
      loadYieldCurve: async () => [{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-11-27" },
        { maturity: "3M", maturityYears: 0.25, yield: 4, asOf: "2026-11-27" }],
      now: () => now,
    };
    const ivApi = { impliedVolatility: async () => ({ rows: [] }) } as unknown as ImpliedVolatilityApi;
    return {
      reads,
      load: (criteria: Partial<CspScreenCriteria> = {}) => loadCspScreen([{ symbol: "TEST" }],
        { ...CSP_SCREEN_DEFAULTS, expiration: null, ...criteria }, { scenario, earnings: null, ivApi })
        .finally(() => coordinator.destroy()),
    };
  }

  for (const [session, now] of [["closed", CLOSED], ["active", ACTIVE]] as const) {
    test(`an aged catalogue and requested expiry are read again before they rank, markets ${session}`, async () => {
      const { reads, load } = screen(now, "current");
      // The catalogue is on the near expiry, so the far one asked for is its own stored slice.
      const [row] = (await load({ expiration: FAR })).rows;
      expect(row!.state).toBeNull();
      expect(row!.rank).toBe(1);
      expect(row!.csp?.expiry).toBe("2027-01-15");
      expect(row!.quoteTimes?.options).toBe(Date.parse(QUOTED_AT));
      // Each aged chain is read once, the catalogue and the expiry: no more than the screen asks for.
      expect(Object.fromEntries(reads)).toEqual({ catalogue: 1, [String(FAR)]: 1 });
    });

    test(`a chain the service does not answer for is retried, never ranked stale or called unlisted, markets ${session}`, async () => {
      const [unreachable] = (await screen(now, new Error(DATA_SERVICE_UNREACHABLE_MESSAGE)).load()).rows;
      expect(unreachable!.rank).toBeNull();
      expect(unreachable!.csp).toBeNull();
      expect(unreachable!.state).toBe("retry");
      expect(unreachable!.note).toContain("Try again");
      // A refusal is no outage: the copy held is out of date, and the row says so rather than that none is listed.
      const [refused] = (await screen(now, new Error("Malformed options response")).load()).rows;
      expect([refused!.state, refused!.rank]).toEqual(["stale", null]);
      expect(refused!.note).toBe("The TEST options chain is out of date and could not be read again");
    });
  }

  test("a service that answers with no expiry lists none, and a past expiry is refused by its date", async () => {
    const [none] = (await screen(ACTIVE, "none listed", false).load()).rows;
    expect([none!.state, none!.note, none!.rank]).toEqual(["no chain", "No options chain is listed for TEST.", null]);
    const [past] = (await screen(CLOSED, "current").load({ expiration: Date.UTC(2026, 10, 27) / 1000 })).rows;
    expect(past!.rank).toBeNull();
    expect(past!.note).toStartWith("Expiry 2026-11-27 ");
    expect(["retry", "stale"]).not.toContain(past!.state);
  });

  test("the earnings flag names the report's date first, then whether it falls before the expiry", () => {
    const row = (earningsDate: string | null, earningsBeforeExpiry: boolean | null, earnings: string) => ({ earningsDate, earningsBeforeExpiry, earnings });
    // A report on 09 Dec against a 04 Dec put and an 11 Dec one; the comparison stays the calendar's.
    expect(cspEarningsCell(row("2026-12-09", false, ""))).toBe("09 Dec post-exp");
    expect(cspEarningsCell(row("2026-12-09", true, ""))).toBe("09 Dec pre-exp");
    expect(cspEarningsCell(row(null, null, "unknown"))).toBe("unknown");
    const csp = (date: string | null, beforeExpiry: boolean | null, unavailable?: true) => ({ earnings: { date, beforeExpiry, ...(unavailable ? { unavailable } : {}) } });
    expect(cspEarningsText(csp("2026-12-09", true))).toBe("2026-12-09 before expiry");
    expect(cspEarningsText(csp("2026-12-09", false))).toBe("2026-12-09 after expiry");
    expect(cspEarningsText(csp(null, null))).toBe("unknown");
    expect(cspEarningsText(csp(null, null, true))).toBe("unavailable");
  });

  test("fn CSP and a strategy family write the spot basis and DTE date after retrieved_at, so no column an export had moves", async () => {
    const quote = createTestQuote({ symbol: "TEST", price: 100, lastUpdated: ACTIVE - 60_000 });
    const market = { config: createDefaultConfig("."), store: { loadTicker: async () => null }, dataProvider: createTestDataProvider({
      getQuote: async () => quote,
      getTickerFinancials: async () => createTestFinancials({ quote, fundamentals: { dividendYield: 0 } } as Partial<TickerFinancials>),
      getOptionsChain: async (_ticker, _exchange, expiration) => ({ ...priced(expiration ?? NEAR, ACTIVE), asOf: "2026-11-30T15:55:00.000Z" }),
    }) } as unknown as MarketContext;
    const catalog = { panes: new Map((optionsScenarioModule.panes ?? []).map((entry) => [entry.id, entry])),
      paneTemplates: new Map((optionsScenarioModule.paneTemplates ?? []).map((entry) => [entry.id, entry])), destroy: () => {} };
    const curve = spyOn(apiClient, "getCloudYieldCurve").mockResolvedValue([{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-11-27" },
      { maturity: "3M", maturityYears: 0.25, yield: 4, asOf: "2026-11-27" }] as Awaited<ReturnType<typeof apiClient.getCloudYieldCurve>>);
    const iv = spyOn(apiClient, "impliedVolatility").mockResolvedValue({ rows: [] });
    const csv = async (...args: string[]) => {
      const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["CSP", "TEST", ...args]), { command: "fn" });
      const report = await buildFunctionReport(resolved, market, "TEST", catalog);
      const lines = renderReportCsv(report.tables!, report.data.freshness).split("\n");
      return { header: lines[0]!.split(","), row: lines[1]!.split(",") };
    };
    // Each export's header before the two columns were added; they close the row after it.
    const closing = ["Note", "status", "symbol_or_series", "currency_or_unit", "interval", "source", "as_of", "retrieved_at"];
    const shared = ["Wide spread", "Earnings before expiry", "Earnings date", "Spot", "Option quotes (UTC)", "Underlying quote (UTC)", ...closing];
    const base = {
      csp: ["\"#\"", "Symbol", "Expiry", "DTE", "Strike", "Bid", "Ask", "Spread (%)", "Delta", "OTM (%)", "Mid yield/yr (%)", "Bid yield/yr (%)",
        "IVR", "Earnings", ...shared],
      "put-credit": ["\"#\"", "Symbol", "Expiry", "DTE", "Trade", "Credit", "Max gain", "Max loss", "Break-even", "Second break-even", "PoP (%)",
        "Return/yr (%)", "IVR", "Spread (%)", "Earnings", "Return to expiry (%)", ...shared],
    };
    setSystemTime(new Date(ACTIVE));
    try {
      for (const [strategy, header] of Object.entries(base)) {
        const exported = await csv("--strategy", strategy);
        expect(exported.header).toEqual([...header, "Spot basis", "DTE from"]);
        expect(exported.row.slice(header.length - 2)).toEqual(["2026-11-30T15:55:00.000Z", "2026-11-30T16:00:00.000Z", "last price", "2026-11-30"]);
      }
    } finally {
      setSystemTime();
      curve.mockRestore();
      iv.mockRestore();
    }
  });

  test("report text reads each time on the reader's clock, its zone named", () => {
    const times = { options: Date.UTC(2026, 10, 27, 18, 15), underlying: Date.UTC(2026, 10, 30, 10, 6), earlierSession: true };
    setReaderClockZone("UTC");
    try {
      expect(scenarioQuoteTimesLabel(times)).toBe("Option quotes Fri 27 Nov 2026 18:15 UTC (earlier session) · Underlying Mon 30 Nov 2026 10:06 UTC");
      setReaderClockZone("Asia/Hong_Kong");
      expect(scenarioQuoteTimesLabel(times)).toBe("Option quotes Sat 28 Nov 2026 02:15 HKT (earlier session) · Underlying Mon 30 Nov 2026 18:06 HKT");
      // A bar across the reader's midnight names the day its close falls on.
      expect(formatReaderSpan(Date.UTC(2026, 10, 27, 15, 59), Date.UTC(2026, 10, 27, 16))).toBe("2026-11-27 23:59–2026-11-28 00:00 HKT");
    } finally {
      setReaderClockZone(null);
    }
  });

  test("closed-market OSA and CSP keep one regular-close spot basis instead of per-expiry parity or after-hours prints", async () => {
    const fridayCloseMs = Date.parse("2026-12-04T21:00:00.000Z");
    const fridayChainMs = Date.parse("2026-12-04T21:14:58.000Z");
    const satAfterHoursMs = Date.parse("2026-12-05T00:59:59.000Z");
    const saturdayNow = Date.parse("2026-12-05T16:15:00.000Z");
    const spyQuote = createTestQuote({
      symbol: "SPY",
      price: 728.08,
      regularClose: 728.08,
      regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 723.3,
      marketState: "CLOSED",
      lastUpdated: satAfterHoursMs,
    });
    const exp1 = Date.parse("2027-01-15T00:00:00Z") / 1000;
    const exp2 = Date.parse("2027-03-19T00:00:00Z") / 1000;
    const chainFor = (exp: number, offset: number): OptionsChain => ({
      underlyingSymbol: "SPY",
      expirationDates: [exp1, exp2],
      asOf: new Date(fridayChainMs).toISOString(),
      dataSource: "delayed",
      delayMinutes: 15,
      providerId: "test",
      calls: [{ contractSymbol: `SPY_${exp}_C728`, strike: 728, currency: "USD", bid: 22 + offset, ask: 22.4 + offset, lastPrice: 22.2 + offset, change: 0, percentChange: 0, volume: 100, openInterest: 500, impliedVolatility: 0.18, inTheMoney: false, expiration: exp, lastTradeDate: Math.floor(fridayCloseMs / 1000) }],
      puts: [
        { contractSymbol: `SPY_${exp}_P728`, strike: 728, currency: "USD", bid: 20.1, ask: 20.5, lastPrice: 20.3, change: 0, percentChange: 0, volume: 100, openInterest: 500, impliedVolatility: 0.18, inTheMoney: false, expiration: exp, lastTradeDate: Math.floor(fridayCloseMs / 1000) },
        { contractSymbol: `SPY_${exp}_P655`, strike: 655, currency: "USD", bid: 7.0, ask: 7.1, lastPrice: 7.05, change: 0, percentChange: 0, volume: 200, openInterest: 1000, impliedVolatility: 0.22, inTheMoney: false, expiration: exp, lastTradeDate: Math.floor(fridayCloseMs / 1000) },
      ],
    });
    const entry = <T,>(data: T) => ({ data, lastGoodData: data, error: null, staleAt: saturdayNow + 60_000, source: "network" as const, phase: "ready" as const, attempts: [], fetchedAt: saturdayNow });
    const deps: ScenarioLoaderDependencies = {
      loadQuote: async () => entry(spyQuote),
      loadSnapshot: async () => entry(createTestFinancials({ quote: spyQuote, fundamentals: { dividendYield: 0.012 } } as Partial<TickerFinancials>)),
      loadOptions: async ({ expirationDate }) => entry(chainFor(expirationDate ?? exp1, expirationDate === exp2 ? 3 : 0)),
      loadYieldCurve: async () => [{ maturity: "3M", maturityYears: 0.25, yield: 4.2, asOf: "2026-12-04" }] as Awaited<ReturnType<typeof apiClient.getCloudYieldCurve>>,
      now: () => saturdayNow,
    };
    const m1 = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, deps);
    const m2 = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp2 }, deps);
    const pos1 = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "655" }, m1)!;
    const pos2 = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "655" }, m2)!;
    expect(pos1.spot).toBe(728.08);
    expect(pos2.spot).toBe(728.08);
    expect(pos1.asOf).toBe(fridayChainMs);
    expect(scenarioSpotBasis({ strategy: "put" }, pos1, m1)).toBe("regular close");
    expect(buildScenario(pos1, {}).valuation.pnl).toBeCloseTo(0, 2);
    const hedge = scenarioHedgeBudget({ nav: "100m", budgetBps: "50", sleeve: "60m" }, pos1, m1)!;
    expect(hedge.spot).toBe(728.08);
    expect(hedge.notional).toBeCloseTo(hedge.contracts * 100 * 728.08, 2);
    const freshness = scenarioFreshness(m1, false, saturdayNow);
    expect(freshness.observations?.every((obs) => (typeof obs.updatedAt === "number" ? obs.updatedAt : 0) <= fridayChainMs)).toBe(true);
  });

  test("OSA and CSP gate closed-session pricing on live US options hours: weekend-stamped snapshots align to Friday close, extended-hours prints are never substituted, and open-session prior chains stay open", async () => {
    const fridayCloseMs = Date.parse("2026-12-04T21:00:00.000Z");
    const fridayChainMs = Date.parse("2026-12-04T21:14:58.000Z");
    const satAfterHoursMs = Date.parse("2026-12-05T00:59:59.000Z");
    const satStampedChainMs = Date.parse("2026-12-05T15:00:00.000Z");
    const saturdayNow = Date.parse("2026-12-05T16:15:00.000Z");
    const mondayOpenNow = Date.parse("2026-12-07T15:00:00.000Z"); // Monday 10:00 ET (regular US options session open)
    const exp1 = Date.parse("2027-01-15T00:00:00Z") / 1000;
    const exp2 = Date.parse("2027-03-19T00:00:00Z") / 1000;
    const strikes = [660, 680, 700, 720, 728, 735, 745];
    const chainPricedAt = (exp: number, anchorSpot: number, asOfMs: number): OptionsChain => {
      const days = daysToExpiryFrom(exp, asOfMs);
      const make = (side: "call" | "put", strike: number) => {
        const mid = valueOption({ side, spot: anchorSpot, strike, daysToExpiry: days, rate: 0.042, dividendYield: 0.012, volatility: 0.20 }).price;
        return {
          contractSymbol: `SPY_${exp}_${side[0]}${strike}`, strike, currency: "USD",
          bid: Math.max(0.05, Number((mid - 0.1).toFixed(2))), ask: Number((mid + 0.1).toFixed(2)), lastPrice: Number(mid.toFixed(2)),
          change: 0, percentChange: 0, volume: 200, openInterest: 1000, impliedVolatility: 0.20, inTheMoney: false, expiration: exp,
          lastTradeDate: Math.floor(fridayCloseMs / 1000),
        };
      };
      return {
        underlyingSymbol: "SPY", expirationDates: [exp1, exp2], asOf: new Date(asOfMs).toISOString(),
        dataSource: "delayed", delayMinutes: 15, providerId: "test",
        calls: strikes.map((strike) => make("call", strike)),
        puts: strikes.map((strike) => make("put", strike)),
      };
    };
    const makeDeps = (quote: Quote, anchorSpot: number, chainAsOfMs: number, nowMs: number): ScenarioLoaderDependencies => {
      const entry = <T,>(data: T) => ({ data, lastGoodData: data, error: null, staleAt: nowMs + 60_000, source: "network" as const, phase: "ready" as const, attempts: [], fetchedAt: nowMs });
      return {
        loadQuote: async () => entry(quote),
        loadSnapshot: async () => entry(createTestFinancials({ quote, fundamentals: { dividendYield: 0.012 } } as Partial<TickerFinancials>)),
        loadOptions: async ({ expirationDate }) => entry(chainPricedAt(expirationDate ?? exp1, anchorSpot, chainAsOfMs)),
        loadYieldCurve: async () => [{ maturity: "3M", maturityYears: 0.25, yield: 4.2, asOf: "2026-12-04" }] as Awaited<ReturnType<typeof apiClient.getCloudYieldCurve>>,
        now: () => nowMs,
      };
    };
    const ivApi = { impliedVolatility: async () => ({ rows: [] }) } as unknown as ImpliedVolatilityApi;

    // 1. Saturday-stamped snapshot of Friday's chain: OSA and CSP both align to Friday's regular close (728.08),
    // never falling through to the after-hours print (723.30) or dating option quotes on Saturday.
    const weekendQuote = createTestQuote({
      symbol: "SPY", price: 728.08, regularClose: 728.08, regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 723.30, marketState: "CLOSED", lastUpdated: satAfterHoursMs,
    });
    const satDeps = makeDeps(weekendQuote, 728.08, satStampedChainMs, saturdayNow);
    const satM1 = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, satDeps);
    const satM2 = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp2 }, satDeps);
    const satPos1 = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, satM1)!;
    const satPos2 = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, satM2)!;
    expect(satM1.optionsClosed).toBe(true);
    expect(satM1.modelSpot?.basis).toBe("close");
    expect(satPos1.spot).toBe(728.08);
    expect(satPos2.spot).toBe(728.08);
    expect(satPos1.asOf).toBe(fridayCloseMs);
    expect(satPos1.optionQuotesAt).toBe(fridayCloseMs);
    expect(scenarioSpotBasis({ strategy: "put" }, satPos1, satM1)).toBe("regular close");
    expect(scenarioFreshness(satM1, false, saturdayNow).observations?.every((obs) => (typeof obs.updatedAt === "number" ? obs.updatedAt : 0) <= fridayCloseMs)).toBe(true);

    const [satCspRow] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: satDeps, earnings: null, ivApi })).rows;
    expect(satCspRow!.rank).toBe(1);
    expect(satCspRow!.csp?.spot).toBe(728.08);
    expect(satCspRow!.csp?.spotBasis).toBe("regular close");
    expect(satCspRow!.csp?.valuationDate).toBe("2026-12-04");
    expect(satCspRow!.quoteTimes).toEqual({ options: fridayCloseMs, underlying: fridayCloseMs, earlierSession: false });

    // 2. Closed US options with ONLY an extended-hours print (no regularClose): never silently substitute after-hours.
    const extOnlyQuote = createTestQuote({
      symbol: "SPY", price: 723.30, postMarketPrice: 723.30, regularClose: undefined, regularCloseSessionDate: undefined,
      marketState: "POST", lastUpdated: satAfterHoursMs,
    });
    const extOnlyDeps = makeDeps(extOnlyQuote, 728.08, satStampedChainMs, saturdayNow);
    const extMarket = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, extOnlyDeps);
    expect(extMarket.optionsClosed).toBe(true);
    expect(extMarket.spot).toBeNull();
    expect(extMarket.warnings.some((warning) => warning.includes("extended-hours print not substituted"))).toBe(true);
    expect(() => scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, extMarket)).toThrow(/underlying price/i);

    const [extCspRow] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: extOnlyDeps, earnings: null, ivApi })).rows;
    expect(extCspRow!.csp).toBeNull();
    expect(extCspRow!.state).toBe("no price");
    expect(extCspRow!.note).toContain("extended-hours print not substituted");

    // 3. Prior-session (Friday) chain read after Monday's regular open: US options are OPEN, so neither OSA nor CSP
    // may take the closed regular-close branch.
    const mondayQuote = createTestQuote({
      symbol: "SPY", price: 735.00, regularClose: 728.08, regularCloseSessionDate: "2026-12-04",
      marketState: "REGULAR", lastUpdated: mondayOpenNow,
    });
    const openPriorDeps = makeDeps(mondayQuote, 728.08, fridayChainMs, mondayOpenNow);
    const openMarket = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, openPriorDeps);
    const openPos = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, openMarket)!;
    expect(openMarket.optionsClosed).toBe(false);
    expect(openMarket.modelSpot?.basis).toBe("last");
    expect(openMarket.spot).toBe(735.00);
    expect(scenarioSpotBasis({ strategy: "put" }, openPos, openMarket)).toBe("implied by option quotes");
    expect(openPos.asOf).toBe(mondayOpenNow);

    const [openCspRow] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: openPriorDeps, earnings: null, ivApi })).rows;
    expect(openCspRow!.rank).toBe(1);
    expect(openCspRow!.csp?.spotBasis).toBe("implied by option quotes");
    expect(openCspRow!.csp?.valuationDate).toBe("2026-12-07");
    expect(openCspRow!.quoteTimes).toEqual({ options: fridayChainMs, underlying: mondayOpenNow, earlierSession: true });

    // 4. Open-session current chain: both OSA and CSP price at the live regular session spot ("last price").
    const mondayChainMs = Date.parse("2026-12-07T14:55:00.000Z");
    const openLiveDeps = makeDeps(mondayQuote, 735.00, mondayChainMs, mondayOpenNow);
    const liveMarket = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, openLiveDeps);
    const livePos = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, liveMarket)!;
    expect(liveMarket.optionsClosed).toBe(false);
    expect(livePos.spot).toBeCloseTo(735.00, 1);
    expect(scenarioSpotBasis({ strategy: "put" }, livePos, liveMarket)).toBe("last price");

    const [liveCspRow] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: openLiveDeps, earnings: null, ivApi })).rows;
    expect(liveCspRow!.rank).toBe(1);
    expect(liveCspRow!.csp?.spot).toBeCloseTo(735.00, 1);
    expect(liveCspRow!.csp?.spotBasis).toBe("last price");
    expect(liveCspRow!.quoteTimes).toEqual({ options: mondayChainMs, underlying: mondayOpenNow, earlierSession: false });
  });

  test("OSA and CSP use each instrument's own options close: SPY (ETF) stays open at 16:10 ET and closes by 16:20 ET while AAPL (equity) closes at 16:00 ET", async () => {
    const fridayEqCloseMs = Date.parse("2026-12-04T21:00:00.000Z"); // 16:00 ET
    const friday1610Ms = Date.parse("2026-12-04T21:10:00.000Z");    // 16:10 ET (before 16:15 ETF close, after 16:00 equity close)
    const friday160950Ms = Date.parse("2026-12-04T21:09:50.000Z");  // 16:09:50 ET live SPY options quote
    const friday161458Ms = Date.parse("2026-12-04T21:14:58.000Z");  // 16:14:58 ET closing SPY options quote
    const friday1620Ms = Date.parse("2026-12-04T21:20:00.000Z");    // 16:20 ET (after 16:15 ETF close)
    const friday155950Ms = Date.parse("2026-12-04T20:59:50.000Z");  // 15:59:50 ET closing AAPL options quote
    const exp1 = Date.parse("2027-01-15T00:00:00Z") / 1000;
    const makeChain = (symbol: string, strikes: number[], anchorSpot: number, asOfMs: number): OptionsChain => {
      const days = daysToExpiryFrom(exp1, asOfMs);
      const make = (side: "call" | "put", strike: number) => {
        const mid = valueOption({ side, spot: anchorSpot, strike, daysToExpiry: days, rate: 0.042, dividendYield: 0.012, volatility: 0.20 }).price;
        return {
          contractSymbol: `${symbol}_${exp1}_${side[0]}${strike}`, strike, currency: "USD",
          bid: Math.max(0.05, Number((mid - 0.1).toFixed(2))), ask: Number((mid + 0.1).toFixed(2)), lastPrice: Number(mid.toFixed(2)),
          change: 0, percentChange: 0, volume: 200, openInterest: 1000, impliedVolatility: 0.20, inTheMoney: false, expiration: exp1,
          lastTradeDate: Math.floor(asOfMs / 1000),
        };
      };
      return {
        underlyingSymbol: symbol, expirationDates: [exp1], asOf: new Date(asOfMs).toISOString(),
        dataSource: "live", delayMinutes: 0, providerId: "test",
        calls: strikes.map((strike) => make("call", strike)),
        puts: strikes.map((strike) => make("put", strike)),
      };
    };
    const makeDeps = (quote: Quote, strikes: number[], anchorSpot: number, chainAsOfMs: number, nowMs: number): ScenarioLoaderDependencies => {
      const entry = <T,>(data: T) => ({ data, lastGoodData: data, error: null, staleAt: nowMs + 60_000, source: "network" as const, phase: "ready" as const, attempts: [], fetchedAt: nowMs });
      return {
        loadQuote: async () => entry(quote),
        loadSnapshot: async () => entry(createTestFinancials({ quote, fundamentals: { dividendYield: 0.012 } } as Partial<TickerFinancials>)),
        loadOptions: async () => entry(makeChain(quote.symbol, strikes, anchorSpot, chainAsOfMs)),
        loadYieldCurve: async () => [{ maturity: "3M", maturityYears: 0.25, yield: 4.2, asOf: "2026-12-04" }] as Awaited<ReturnType<typeof apiClient.getCloudYieldCurve>>,
        now: () => nowMs,
      };
    };
    const ivApi = { impliedVolatility: async () => ({ rows: [] }) } as unknown as ImpliedVolatilityApi;
    const spyStrikes = [660, 680, 700, 720, 728, 730, 735, 745];
    const aaplStrikes = [215, 225, 235, 240, 245, 255];

    // 1. Friday 16:10 ET: SPY (ETF) options are STILL OPEN until 16:15 ET.
    // Both OSA and CSP stay on the open-session path (live 730.25 print, NOT locked to 728.08 regular close).
    const spy1610Quote = createTestQuote({
      symbol: "SPY", instrumentType: "ETF", exchangeName: "ARCA",
      price: 728.08, regularClose: 728.08, regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 730.25, marketState: "POST", lastUpdated: friday1610Ms,
    });
    const spy1610Deps = makeDeps(spy1610Quote, spyStrikes, 730.25, friday160950Ms, friday1610Ms);
    const spy1610Market = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, spy1610Deps);
    const spy1610Pos = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, spy1610Market)!;
    expect(spy1610Market.optionsClosed).toBe(false);
    expect(spy1610Market.modelSpot?.basis).toBe("last");
    expect(spy1610Pos.spot).toBeCloseTo(730.25, 1);
    expect(spy1610Pos.asOf).toBe(friday1610Ms);
    expect(scenarioSpotBasis({ strategy: "put" }, spy1610Pos, spy1610Market)).toBe("after hours");
    expect(scenarioQuoteTimes(spy1610Market)).toEqual({ options: friday160950Ms, underlying: friday1610Ms, earlierSession: false });

    const [spy1610Csp] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: spy1610Deps, earnings: null, ivApi })).rows;
    expect(spy1610Csp!.rank).toBe(1);
    expect(spy1610Csp!.csp?.spot).toBeCloseTo(730.25, 1);
    expect(spy1610Csp!.csp?.spotBasis).toBe("after hours");
    expect(spy1610Csp!.quoteTimes).toEqual({ options: friday160950Ms, underlying: friday1610Ms, earlierSession: false });

    // 2. Friday 16:10 ET (exact same timestamp): AAPL (single-stock equity) options ALREADY CLOSED at 16:00 ET.
    // Both OSA and CSP lock to AAPL's 240.00 regular close, ignoring its 243.50 after-hours print.
    const aapl1610Quote = createTestQuote({
      symbol: "AAPL", instrumentType: "EQUITY", exchangeName: "NASDAQ",
      price: 240.00, regularClose: 240.00, regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 243.50, marketState: "POST", lastUpdated: friday1610Ms,
    });
    const aapl1610Deps = makeDeps(aapl1610Quote, aaplStrikes, 240.00, friday155950Ms, friday1610Ms);
    const aapl1610Market = await loadScenarioMarket({ instrument: { symbol: "AAPL", exchange: "NASDAQ" }, expiration: exp1 }, aapl1610Deps);
    const aapl1610Pos = scenarioPositionFromSettings({ symbol: "AAPL", strategy: "put", strike: "225" }, aapl1610Market)!;
    expect(aapl1610Market.optionsClosed).toBe(true);
    expect(aapl1610Market.modelSpot?.basis).toBe("close");
    expect(aapl1610Pos.spot).toBe(240.00);
    expect(aapl1610Pos.asOf).toBe(friday155950Ms);
    expect(scenarioSpotBasis({ strategy: "put" }, aapl1610Pos, aapl1610Market)).toBe("regular close");

    const [aapl1610Csp] = (await loadCspScreen([{ symbol: "AAPL", exchange: "NASDAQ" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: aapl1610Deps, earnings: null, ivApi })).rows;
    expect(aapl1610Csp!.rank).toBe(1);
    expect(aapl1610Csp!.csp?.spot).toBe(240.00);
    expect(aapl1610Csp!.csp?.spotBasis).toBe("regular close");
    expect(aapl1610Csp!.quoteTimes).toEqual({ options: friday155950Ms, underlying: fridayEqCloseMs, earlierSession: false });

    // 3. Friday 16:20 ET: SPY (ETF) options are now CLOSED (past 16:15 ET).
    // Both OSA and CSP lock to Friday's 728.08 regular close and preserve the 16:14:58 ET closing quote timestamp.
    const spy1620Quote = createTestQuote({
      symbol: "SPY", instrumentType: "ETF", exchangeName: "ARCA",
      price: 728.08, regularClose: 728.08, regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 730.25, marketState: "POST", lastUpdated: friday1620Ms,
    });
    const spy1620Deps = makeDeps(spy1620Quote, spyStrikes, 728.08, friday161458Ms, friday1620Ms);
    const spy1620Market = await loadScenarioMarket({ instrument: { symbol: "SPY", exchange: "ARCA" }, expiration: exp1 }, spy1620Deps);
    const spy1620Pos = scenarioPositionFromSettings({ symbol: "SPY", strategy: "put", strike: "700" }, spy1620Market)!;
    expect(spy1620Market.optionsClosed).toBe(true);
    expect(spy1620Market.modelSpot?.basis).toBe("close");
    expect(spy1620Pos.spot).toBe(728.08);
    expect(spy1620Pos.asOf).toBe(friday161458Ms);
    expect(scenarioSpotBasis({ strategy: "put" }, spy1620Pos, spy1620Market)).toBe("regular close");

    const [spy1620Csp] = (await loadCspScreen([{ symbol: "SPY", exchange: "ARCA" }], { ...CSP_SCREEN_DEFAULTS, expiration: exp1 }, { scenario: spy1620Deps, earnings: null, ivApi })).rows;
    expect(spy1620Csp!.rank).toBe(1);
    expect(spy1620Csp!.csp?.spot).toBe(728.08);
    expect(spy1620Csp!.csp?.spotBasis).toBe("regular close");
    expect(spy1620Csp!.quoteTimes).toEqual({ options: friday161458Ms, underlying: fridayEqCloseMs, earlierSession: false });
  });

  test("VCA records dropped index symbols with reason, names short-history subset symbols, and prints no signed zero", () => {
    const legacy = ["SPY", "VOD.L"].map((ticker) => ({ metadata: hydrateTickerMetadata({ ticker, watchlists: ["list"] }) }));
    expect(vcaUniverse("collection", "", "list", legacy).instruments.map((i) => i.symbol)).toEqual(["SPY"]);
    const u = vcaUniverse("custom", "SPY,^VIX", null, []);
    expect(vcaUniverse("custom", "SPY，^VIX", null, [])).toEqual(u);
    expect(u.instruments.map((i) => i.symbol)).toEqual(["SPY"]);
    expect(u.dropped).toHaveLength(1);
    expect(u.dropped[0]!.symbol).toBe("^VIX");
    expect(u.dropped[0]!.reason).toContain("index");
    expect(u.error).toContain("^VIX");

    const row = (symbol: string, full: boolean, samples: number, since: string): RichCheapRow => ({
      symbol, status: "ready", date: "2026-12-04", method: "trade-close", basis: null, stale: false,
      warning: null, sessionsBehind: 0, rankDate: "2026-12-04", skewMethod: "trade-close",
      spot: 100, iv30: 0.2, iv1y: 0.22, iv1yPercentile: 50, rank: 50, percentile: 50,
      verdict: "fair", termSlope: -0.01, riskReversal: -0.03, riskReversalPercentile: 40,
      riskReversalSamples: samples, riskReversalSince: since, riskReversalFullYear: full,
      skewDate: "2026-12-04", hv: 0.18, hvDate: "2026-12-04", ivHv: 1.11, queuedAt: null, backfilledThrough: null,
    });
    expect(screenRiskReversalNote([row("SPY", true, 252, "2025-12-04"), row("IEF", false, 60, "2025-12-16")]))
      .toBe("25D RR pctl for IEF rests on 60 sessions from 2025-12-16; a year is about 250.");
    expect(formatPoints(-0.000136)).toBe("0.0");
    expect(formatPoints(0)).toBe("0.0");
    expect(formatPoints(-0.015)).toBe("-1.5");
    expect(formatPoints(0.023)).toBe("+2.3");
  });

  test("OSA seeds dividendYield on the regular close when options are closed, and rounds editor floats cleanly", async () => {
    const saturday = Date.parse("2026-12-05T15:00:00Z");
    const fridayClose = Date.parse("2026-12-04T21:00:00Z");
    const expiration = Date.UTC(2027, 2, 19) / 1000;
    const ready = <T>(data: T) => ({ phase: "ready" as const, data, lastGoodData: data, source: "test", fetchedAt: saturday, staleAt: null, error: null, attempts: [] });
    const quote = createTestQuote({
      symbol: "AVGO", instrumentType: "EQUITY", exchangeName: "NASDAQ", listingExchangeName: "NASDAQ",
      price: 312.2, regularClose: 317.18, regularCloseSessionDate: "2026-12-04",
      postMarketPrice: 312.2, marketState: "CLOSED", lastUpdated: fridayClose,
    });
    const market = await loadScenarioMarket(
      { instrument: { symbol: "AVGO", exchange: "NASDAQ" }, expiration },
      {
        loadQuote: async () => ready(quote),
        loadSnapshot: async () => ready(createTestFinancials({
          quote,
          fundamentals: { dividendRate: 2.6, dividendYield: 2.6 / 312.2 },
        })),
        loadOptions: async () => ready({
          underlyingSymbol: "AVGO", expirationDates: [expiration], asOf: new Date(fridayClose).toISOString(), dataSource: "delayed" as const,
          calls: [{ contractSymbol: "AVGO270319C00350000", strike: 350, currency: "USD", lastPrice: 24.62, change: 0, percentChange: 0, bid: 24.4, ask: 24.8, impliedVolatility: 0.54, inTheMoney: false, expiration, lastTradeDate: fridayClose / 1000 }],
          puts: [{ contractSymbol: "AVGO270319P00290000", strike: 290, currency: "USD", lastPrice: 22.0, change: 0, percentChange: 0, bid: 21.8, ask: 22.2, impliedVolatility: 0.55, inTheMoney: false, expiration, lastTradeDate: fridayClose / 1000 }],
        }),
        loadYieldCurve: async () => [{ maturity: "1Y", maturityYears: 1, yield: 4.365538812785388, asOf: "2026-12-04" }],
        now: () => saturday,
      },
    );
    expect(market.spot).toBe(317.18);
    expect(market.dividendYield).toBeCloseTo(2.6 / 317.18, 6);
    expect(market.dividendYield).not.toBeCloseTo(2.6 / 312.2, 4);

    expect(formatScenarioFieldNumber(4.365538812785388, 2)).toBe("4.37");
    expect(formatScenarioFieldNumber(0.8197238161296425, 2)).toBe("0.82");
    expect(formatScenarioFieldNumber(54.8421679, 2)).toBe("54.84");
    expect(formatScenarioFieldNumber(-0.0001, 2)).toBe("0");
  });
});

test("sizing accepts grouped decimal amounts, scaled amounts and fractional basis points", () => {
  expect(parseHedgeAmount("1.234,5", "bankroll")).toBe(1234.5);
  expect(parseHedgeAmount("250,000", "bankroll")).toBe(250000);
  expect(hedgeInputsFromSettings({ nav: "2,5m", budgetBps: "50,5" })).toMatchObject({ nav: 2500000, budgetBps: 50.5 });
  expect(() => parseHedgeAmount("10,1,1", "nav")).toThrow("--nav");
});

test("strategy seed applies close-surface ATM IV only on matching expiry, formats leg counts in live and headless views, and skips fallback fetches on healthy closed chains", async () => {
  const expiration = Date.UTC(2027, 5, 17, 20, 0, 0) / 1000;
  const otherExpiration = Date.UTC(2027, 8, 17, 20, 0, 0) / 1000;
  const asOf = Date.UTC(2026, 11, 15, 21, 0, 0);
  const marketBase = {
    symbol: "FXE",
    spot: 99.39,
    currency: "USD",
    asOf,
    expirationDates: [expiration, otherExpiration],
    rate: 0.04,
    dividendYield: 0.02,
    source: "test",
    underlyingQuote: null,
    optionsClosed: true,
    closeSurfaceAtm: {
      value: 0.068271,
      sessionDate: "2026-12-15",
      capturedAt: "2026-12-15T20:42:00Z",
      spot: 99.39,
      expiration,
      daysToExpiry: 184,
      matchedExpiry: true,
    },
    rateAsOf: ["2026-12-15"],
    warnings: [],
  };

  // Matching expiry: deep-ITM put priced below intrinsic (BS IV unsolved) with provider IV = 0 gets close-surface ATM IV.
  const matched = scenarioPositionFromSettings(
    { symbol: "FXE", strategy: "put", strike: "105" },
    {
      ...marketBase,
      chain: {
        underlyingSymbol: "FXE",
        expirationDates: [expiration],
        asOf: "2026-12-15T21:00:00Z",
        calls: [],
        puts: [{
          contractSymbol: "FXE270617P00105000",
          strike: 105,
          currency: "USD",
          lastPrice: 4.1,
          change: 0,
          percentChange: 0,
          bid: 4.0,
          ask: 4.2,
          impliedVolatility: 0,
          inTheMoney: true,
          expiration,
          lastTradeDate: asOf / 1000,
        }],
      },
    },
  );
  expect(matched?.legs[0]?.volatility).toBeCloseTo(0.068271, 6);
  expect(matched?.legs[0]?.volatilitySource).toBe("close-surface");
  expect(matched?.legs[0]?.volatilityAsOf).toBe("2026-12-15");
  expect(formatCloseSurfaceLegsSummary(matched!.legs, closeSurfaceTag))
    .toBe("ATM IV from close surface 15 Dec on 1 of 1 legs");

  // Mismatched expiry: contract on a different expiry than the surface slice must NOT borrow that slice's ATM IV.
  expect(() => scenarioPositionFromSettings(
    { symbol: "FXE", strategy: "put", strike: "105" },
    {
      ...marketBase,
      closeSurfaceAtm: {
        ...marketBase.closeSurfaceAtm,
        matchedExpiry: false,
      },
      chain: {
        underlyingSymbol: "FXE",
        expirationDates: [otherExpiration],
        asOf: "2026-12-15T21:00:00Z",
        calls: [],
        puts: [{
          contractSymbol: "FXE270917P00105000",
          strike: 105,
          currency: "USD",
          lastPrice: 3.1,
          change: 0,
          percentChange: 0,
          bid: 3.0,
          ask: 3.2,
          impliedVolatility: 0,
          inTheMoney: true,
          expiration: otherExpiration,
          lastTradeDate: asOf / 1000,
        }],
      },
    },
  )).toThrow(/no complete quoted put at strike 105 with usable IV/);

  // Live mode retains close-surface attribution on unsolved legs and clears it once live quotes solve a leg's IV.
  const twoLegPosition: ScenarioPosition = {
    ...matched!,
    legs: [
      matched!.legs[0]!,
      { ...matched!.legs[0]!, id: "call-100", side: "call", strike: 100, price: 3.5 },
    ],
  };
  expect(formatCloseSurfaceLegsSummary(twoLegPosition.legs, closeSurfaceTag))
    .toBe("ATM IV from close surface 15 Dec on 2 of 2 legs");
  const liveUpdated = liveScenarioPosition(
    twoLegPosition,
    99.39,
    asOf + 60_000,
    new Map([["call-100", 3.5]]),
  );
  expect(liveUpdated.legs[0]?.volatilitySource).toBe("close-surface");
  expect(liveUpdated.legs[1]?.volatilitySource).toBe("mid");
  expect(liveUpdated.legs[1]?.volatilityAsOf).toBeUndefined();
  expect(formatCloseSurfaceLegsSummary(liveUpdated.legs, closeSurfaceTag))
    .toBe("ATM IV from close surface 15 Dec on 1 of 2 legs");

  // Closed-market healthy chain (two-sided contracts already carry usable provider IV): zero close-surface fetches.
  const closedNow = Date.parse("2026-12-16T13:45:00Z"); // Wed pre-market US options closed
  const ready = <T,>(data: T) => ({ phase: "ready" as const, data, lastGoodData: data, source: "test", fetchedAt: closedNow, staleAt: null, error: null, attempts: [] });
  const quote = createTestQuote({
    symbol: "FXE", price: 99.39, regularClose: 99.39, regularCloseSessionDate: "2026-12-15",
    marketState: "PRE", lastUpdated: asOf,
  });
  let surfaceCalls = 0;
  await loadScenarioMarket(
    { instrument: { symbol: "FXE", exchange: "ARCA" }, expiration },
    {
      loadQuote: async () => ready(quote),
      loadSnapshot: async () => ready(createTestFinancials({ quote, fundamentals: { dividendYield: 0.02 } } as Partial<TickerFinancials>)),
      loadOptions: async () => ready({
        underlyingSymbol: "FXE", expirationDates: [expiration], asOf: "2026-12-15T21:00:00Z", dataSource: "delayed" as const,
        calls: [{ contractSymbol: "FXE270617C00100000", strike: 100, currency: "USD", lastPrice: 3.5, change: 0, percentChange: 0, bid: 3.4, ask: 3.6, impliedVolatility: 0.07, inTheMoney: false, expiration, lastTradeDate: asOf / 1000 }],
        puts: [],
      }),
      loadYieldCurve: async () => [{ maturity: "6M", maturityYears: 0.5, yield: 4, asOf: "2026-12-15" }],
      loadCloseSurfaceAtm: async () => { surfaceCalls += 1; return marketBase.closeSurfaceAtm; },
      now: () => closedNow,
    },
  );
  expect(surfaceCalls).toBe(0);

  // Headless OSA report writes "ATM IV from close surface 15 Dec" in IV from and includes leg-count note.
  const headlessMarketData = createTestDataProvider({
    getQuote: async () => quote,
    getTickerFinancials: async () => createTestFinancials({ quote, fundamentals: { dividendYield: 0.02 } } as Partial<TickerFinancials>),
    getOptionsChain: async () => ({
      underlyingSymbol: "FXE",
      expirationDates: [expiration],
      asOf: "2026-12-15T21:00:00Z",
      dataSource: "delayed" as const,
      calls: [],
      puts: [{
        contractSymbol: "FXE270617P00105000",
        strike: 105,
        currency: "USD",
        lastPrice: 4.1,
        change: 0,
        percentChange: 0,
        bid: 4.0,
        ask: 4.2,
        impliedVolatility: 0,
        inTheMoney: true,
        expiration,
        lastTradeDate: asOf / 1000,
      }],
    }),
  });
  const headlessApi = {
    getCloudYieldCurve: async () => [{ maturity: "6M", maturityYears: 0.5, yield: 4, asOf: "2026-12-15" }],
    impliedVolatility: async () => ({
      version: 1,
      symbol: "FXE",
      sessionDate: "2026-12-15",
      capturedAt: "2026-12-15T20:42:00Z",
      spot: 99.39,
      surface: {
        version: 1,
        symbol: "FXE",
        spot: 99.39,
        spotAsOf: "2026-12-15T20:42:00Z",
        capturedAt: "2026-12-15T20:42:00Z",
        source: "stored close capture",
        failures: [],
        expiries: [{
          expiration,
          years: 184 / 365,
          rate: 0.04,
          rateMethod: "treasury-interpolated",
          rateAsOf: ["2026-12-15"],
          forward: 100.3,
          dividendYield: 0.02,
          atmIV: 0.068271,
          termSlope: null,
          skew: { atm: 0.068271, put25: null, call25: null, riskReversal: null, butterfly: null, moneynessSkew: null },
          expectedMove: { strike: 100, straddle: null, straddlePercent: null, sigma: 4.8, sigmaPercent: 4.83 },
          fit: null,
          filterCounts: { total: 6, accepted: 3, missingQuote: 0, crossedQuote: 0, wideSpread: 0, noOpenInterest: 0, deepItm: 0, solverFailed: 0 },
          warnings: [],
          asOf: "2026-12-15T20:42:00Z",
          points: [[99, 0, 0.068, 1.2, 1.15, 1.25, 100, "FXE270617P00099000"]],
        }],
      },
    }),
  };
  setSystemTime(new Date(closedNow));
  try {
    const result = await optionsScenarioHeadless.load(
      { rawArgument: "FXE", argument: "FXE", symbols: ["FXE"], options: { strategy: "put", strike: "105" } },
      { marketData: headlessMarketData, apiClient: headlessApi as never, config: createDefaultConfig("."), signal: new AbortController().signal },
    );
    const positionSection = result.sections.find((section) => section.title === "Position") as { rows?: Array<Record<string, unknown>> } | undefined;
    expect(positionSection?.rows?.[0]?.volatilityFrom).toBe("ATM IV from close surface 15 Dec");
    expect(result.notes).toContain("ATM IV from close surface 15 Dec on 1 of 1 legs");
  } finally {
    setSystemTime();
  }
});
