import { daysToExpiryFrom, valueOption, type OptionValuation } from "../../shared/volatility";
import { isFiniteNumber } from "../../../../utils/guards";
import { expiryIsoDate } from "../../../../utils/option-expiry";
import { isUsListingExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { formatDay, type DayCellForm } from "../../../../utils/day-format";

/** What the pane says before any leg is added. */
export const EMPTY_POSITION_TITLE = "Build an options position.";

/**
 * Summarizes legs priced with stored close-surface ATM IV, grouped by surface
 * session date: "ATM IV from close surface 15 Dec on N of M legs".
 */
export function formatCloseSurfaceLegsSummary(
  legs: readonly Pick<ScenarioLeg, "volatilitySource" | "volatilityAsOf">[],
  formatTag: (sessionDate: string) => string,
): string | null {
  if (!legs.length) return null;
  const counts = new Map<string, number>();
  for (const leg of legs) {
    if (leg.volatilitySource === "close-surface" && leg.volatilityAsOf) {
      counts.set(leg.volatilityAsOf, (counts.get(leg.volatilityAsOf) ?? 0) + 1);
    }
  }
  if (!counts.size) return null;
  return [...counts.entries()]
    .map(([date, count]) => `ATM IV from ${formatTag(date)} on ${count} of ${legs.length} legs`)
    .join("; ");
}

const DAY_MS = 86_400_000;
const MAX_DATE_MS = Date.UTC(9999, 11, 31);
const MAX_SCENARIO_LEGS = 32;

export interface ScenarioLeg {
  id: string;
  side: "call" | "put";
  /** Signed option contracts: positive buys, negative sells. */
  quantity: number;
  strike: number;
  /** Unix seconds identifying the expiration calendar date. */
  expiration: number;
  /** Entry premium per underlying unit. */
  price: number;
  /** Decimal annualized volatility. */
  volatility: number;
  /**
   * "mid" when the IV was solved from the quote midpoint, "close-surface" when
   * it fell back to the stored close surface, or undefined when taken from the provider.
   */
  volatilitySource?: "mid" | "close-surface";
  /** Session date (YYYY-MM-DD) when `volatilitySource === "close-surface"`. */
  volatilityAsOf?: string;
  /**
   * "mid" when a strategy seed entered the leg at the midpoint of the chain contract its id names; a
   * hedge budget then buys it at the ask.
   */
  priceSource?: "mid";
  multiplier: number;
}

/** Shares of the underlying held with the option legs: a collar's or a protective put's stock. */
interface ScenarioUnderlying {
  /** Signed shares: positive holds, negative is short. */
  quantity: number;
  /** Entry price per share. */
  price: number;
}

export interface ScenarioPosition {
  symbol: string;
  /** Listing identity when a symbol has multiple venues. */
  exchange?: string;
  currency: string;
  spot: number;
  /** Calendar date of the VX price used to seed this position, retained across edits and saves. */
  futureExpiry?: string;
  rate: number;
  dividendYield: number;
  /** Valuation origin in Unix milliseconds. */
  asOf: number;
  legs: ScenarioLeg[];
  optionQuotesAt?: number | null;
  unhedgedShares?: number;
  stockOnlyExpiry?: number;
  /** Shares held with the legs; absent for an options-only position. */
  underlying?: ScenarioUnderlying;
}

export interface ScenarioControls {
  date: number;
  /** Additive decimal shift, so .01 adds one volatility point. */
  volShift: number;
  spotRange: number;
}

export interface ScenarioValuation extends OptionValuation { pnl: number }

export interface ScenarioExpiryRisk {
  /** Roots and boundaries of any interval with identically zero P&L. */
  breakevens: number[];
  maxProfit: number | null;
  /** Nonnegative magnitude of the worst loss. */
  maxLoss: number | null;
  unlimitedProfit: boolean;
  unlimitedLoss: boolean;
  reason: string | null;
}

interface ScenarioGridRow {
  spot: number;
  move: number | null;
  values: number[];
  /** A strike or terminal breakeven inserted between the even steps. */
  landmark?: "strike" | "breakeven";
}
const SCENARIO_GRID_STEPS = 20;

export interface ScenarioModel {
  position: ScenarioPosition;
  controls: ScenarioControls;
  valuation: ScenarioValuation;
  expiryRisk: ScenarioExpiryRisk;
  dates: number[];
  grid: ScenarioGridRow[];
  payoff: Array<{ spot: number; selected: number; expiry: number }>;
  expiryDate: number;
  warnings: string[];
}

const validDate = (value: unknown): value is number => isFiniteNumber(value) && value >= 0 && value <= MAX_DATE_MS;

/** Match the shared pricer's expiration-session close, including daylight saving. */
export function optionExpirationClose(expiration: number): number {
  const midnight = Math.floor(expiration / 86_400) * DAY_MS;
  return midnight + daysToExpiryFrom(expiration, midnight) * DAY_MS;
}

function legProblem(input: unknown): string | null {
  if (!input || typeof input !== "object") return "Leg must be an object.";
  const leg = input as ScenarioLeg;
  if (typeof leg.id !== "string" || !leg.id.trim()) return "Leg needs an id.";
  if (leg.side !== "call" && leg.side !== "put") return "Side must be call or put.";
  if (!Number.isSafeInteger(leg.quantity) || leg.quantity === 0) return "Quantity must be a nonzero integer.";
  if (!isFiniteNumber(leg.strike) || leg.strike <= 0) return "Strike must be positive.";
  if (!isFiniteNumber(leg.expiration) || !Number.isSafeInteger(leg.expiration) || !validDate(leg.expiration * 1000)) {
    return "Expiration must be a valid Unix timestamp in seconds.";
  }
  if (!isFiniteNumber(leg.price) || leg.price < 0) return "Entry price must be nonnegative.";
  if (!isFiniteNumber(leg.volatility) || leg.volatility < 0) return "Volatility must be nonnegative.";
  if (!isFiniteNumber(leg.multiplier) || leg.multiplier <= 0) return "Multiplier must be positive.";
  if (![leg.volatility * 100, leg.quantity * leg.multiplier, leg.price * leg.quantity * leg.multiplier,
    leg.strike * leg.quantity * leg.multiplier].every(Number.isFinite)) return "Leg exceeds model precision.";
  return null;
}

/** Validate inputs and existing legs while allowing an empty position builder. */
export function validateScenarioInputs(position: ScenarioPosition): string | null {
  if (!position || typeof position !== "object") return "Position must be an object.";
  if (typeof position.symbol !== "string" || !position.symbol.trim()) return "Position needs a symbol.";
  if (position.exchange !== undefined && (typeof position.exchange !== "string" || !position.exchange.trim())) {
    return "Position exchange must be a nonempty string when supplied.";
  }
  if (typeof position.currency !== "string" || !position.currency.trim()) return "Position needs a currency.";
  if (!isFiniteNumber(position.spot) || position.spot < 0) return "Spot must be nonnegative.";
  if (!isFiniteNumber(position.rate) || !isFiniteNumber(position.dividendYield)) return "Rate and dividend yield must be finite.";
  if (!validDate(position.asOf)) return "As-of date is invalid.";
  if (!Array.isArray(position.legs)) return "Option legs must be an array.";
  if (position.legs.length > MAX_SCENARIO_LEGS) return `A position supports up to ${MAX_SCENARIO_LEGS} legs.`;
  const underlying = position.underlying;
  if (underlying !== undefined) {
    if (!underlying || typeof underlying !== "object" || !Number.isSafeInteger(underlying.quantity) || underlying.quantity === 0) {
      return "Shares must be a nonzero whole number.";
    }
    if (!isFiniteNumber(underlying.price) || underlying.price < 0) return "Share entry price must be nonnegative.";
    if (!Number.isFinite(underlying.price * underlying.quantity)) return "Shares exceed model precision.";
  }
  const vix = parsePublicTickerKey(position.symbol).symbol === "^VIX";
  const ids = new Set<string>();
  for (const [index, leg] of position.legs.entries()) {
    const problem = legProblem(leg);
    if (problem) return `Leg ${index + 1}: ${problem}`;
    if (ids.has(leg.id)) return "Leg ids must be unique.";
    ids.add(leg.id);
    if (vix) {
      const expiry = expiryIsoDate(leg.expiration);
      if (expiry !== expiryIsoDate(position.legs[0]!.expiration)) return "VIX expiries use different VX futures. Value one expiry at a time.";
      if (position.futureExpiry !== undefined && expiry !== position.futureExpiry) {
        return `The VX future is for ${position.futureExpiry}. Choose a leg with that expiry.`;
      }
    }
    // Current spot cannot stand in for a settlement observed before the origin.
    if (optionExpirationClose(leg.expiration) < position.asOf) {
      return `Leg ${index + 1} has expired; remove it or use an as-of date before its close.`;
    }
  }
  return null;
}

/** The stored stand-in for a currency nothing names; shown as `currency unknown`. */
export const UNKNOWN_CURRENCY = "UNKNOWN";
export const currencyLabel = (currency: string) => currency === UNKNOWN_CURRENCY ? "currency unknown" : currency;
/** The unit an export names beside an amount: the currency code, or `currency unknown`. */
export const amountUnit = (currency: string) => currency && currency !== UNKNOWN_CURRENCY ? currency : "currency unknown";

/**
 * A fraction as the percent an export carries: a rate of 0.041 is 4.1, not
 * the 4.1000000000000005 the product leaves. Twelve significant digits keep
 * every digit a figure has; null stays null.
 */
export function exportPercent(fraction: number): number;
export function exportPercent(fraction: number | null | undefined): number | null;
export function exportPercent(fraction: number | null | undefined): number | null {
  return fraction == null ? null : Number((fraction * 100).toPrecision(12));
}

/**
 * The position's currency: the one typed, else the underlying's quote
 * currency, else USD for a US listing (a bare symbol is one, as Gloom Cloud
 * lists only US options). A listing abroad with no quote stays unknown.
 */
export function scenarioCurrency(typed: unknown, quoted: string | null | undefined, exchange: string | undefined): string {
  const explicit = typed == null ? "" : String(typed).trim().toUpperCase();
  if (explicit) return explicit;
  if (quoted?.trim()) return quoted.trim().toUpperCase();
  return !exchange || isUsListingExchange(exchange) ? "USD" : UNKNOWN_CURRENCY;
}

/**
 * What the position's money figures (value, P&L, risk, Greeks in currency) are
 * for: they add every contract times its multiplier, while entry prices and
 * spot are per share. One contract reads `per contract`.
 */
export function scenarioValueUnit(position: Pick<ScenarioPosition, "legs" | "underlying">): string {
  const contracts = position.legs.reduce((sum, leg) => sum + Math.abs(leg.quantity), 0);
  const shares = Math.abs(position.underlying?.quantity ?? 0);
  if (!shares) return contracts === 1 ? "per contract" : `for ${contracts.toLocaleString("en-US")} contracts`;
  return `for ${contracts.toLocaleString("en-US")} ${contracts === 1 ? "contract" : "contracts"} and ${shares.toLocaleString("en-US")} ${shares === 1 ? "share" : "shares"}`;
}

/**
 * The legs a scenario values, named as a trader says them: `Long 1 SPY 695
 * put`. Legs on one expiry leave it out, as the payoff legend already dates
 * it; legs on several each carry theirs in the pane's own date form
 * (`Long 1 SPY 770 call · 2027-01-15`).
 */
export function scenarioLegsText(position: Pick<ScenarioPosition, "symbol" | "legs" | "underlying">): string {
  const shared = new Set(position.legs.map((leg) => leg.expiration)).size === 1;
  const shares = position.underlying ? [`${position.underlying.quantity < 0 ? "Short" : "Long"} `
    + `${Math.abs(position.underlying.quantity).toLocaleString("en-US")} ${position.symbol} ${Math.abs(position.underlying.quantity) === 1 ? "share" : "shares"}`] : [];
  return [...shares, ...position.legs.map((leg) => {
    const quantity = Number(Math.abs(leg.quantity).toFixed(4));
    const name = `${leg.quantity < 0 ? "Short" : "Long"} ${quantity} ${position.symbol} ${Number(leg.strike.toFixed(4))} ${leg.side}`;
    return shared ? name : `${name} · ${new Date(leg.expiration * 1000).toISOString().slice(0, 10)}`;
  })].join(", ");
}

/** Also validates restored persistence values at the model boundary. */
export function validatePosition(position: ScenarioPosition): string | null {
  return validateScenarioInputs(position) ?? (position.legs.length || (position.underlying && validDate(position.stockOnlyExpiry ?? NaN))
    ? null : "Add at least one option leg.");
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseScenarioNumber(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !DECIMAL.test(value.trim()) || !Number.isFinite(Number(value))) {
    throw new Error(`${field} must be a finite decimal number.`);
  }
  return Number(value);
}

/** call,100,2026-12-18,1,5,25[,100]; IV input is in percent. */
export function parseLegs(text: string): ScenarioLeg[] {
  if (typeof text !== "string" || !text.trim()) throw new Error("Add at least one option leg.");
  const entries = text.split(";");
  if (entries.length > MAX_SCENARIO_LEGS) throw new Error(`A position supports up to ${MAX_SCENARIO_LEGS} legs.`);
  return entries.map((entry, index) => parseScenarioLegFields(entry.split(",").map((field) => field.trim()), index));
}

/** The editor passes separate fields so a locale decimal can never change the leg layout. */
export function parseScenarioLegFields(fields: string[], index = 0): ScenarioLeg {
  if (fields.length < 6 || fields.length > 7) throw new Error(`Leg ${index + 1} needs side,strike,date,quantity,price,iv[,multiplier].`);
  const [side, strike, date, quantity, price, volatility, multiplier] = fields;
  if (side !== "call" && side !== "put") throw new Error(`Leg ${index + 1}: Side must be call or put.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date!)) throw new Error(`Leg ${index + 1}: Use an expiration date in YYYY-MM-DD form.`);
  const expirationMs = Date.parse(`${date}T00:00:00.000Z`);
  if (!validDate(expirationMs) || new Date(expirationMs).toISOString().slice(0, 10) !== date) {
    throw new Error(`Leg ${index + 1}: Expiration date is invalid.`);
  }
  if (!/^[+-]?\d+$/.test(quantity!)) throw new Error(`Leg ${index + 1}: Quantity must be a nonzero integer.`);
  const leg: ScenarioLeg = { id: `leg-${index + 1}`, side, strike: parseScenarioNumber(strike, "Strike"),
    expiration: expirationMs / 1000, quantity: Number(quantity), price: parseScenarioNumber(price, "Entry price"),
    volatility: parseScenarioNumber(volatility, "Volatility") / 100,
    multiplier: multiplier === undefined ? 100 : parseScenarioNumber(multiplier, "Multiplier") };
  const problem = legProblem(leg);
  if (problem) throw new Error(`Leg ${index + 1}: ${problem}`);
  return leg;
}

interface PreparedPosition { position: ScenarioPosition; closes: number[]; expiryDate: number }

function prepare(position: ScenarioPosition): PreparedPosition {
  const problem = validatePosition(position);
  if (problem) throw new Error(problem);
  const closes = position.legs.map((leg) => optionExpirationClose(leg.expiration));
  return { position, closes, expiryDate: closes.length ? Math.min(...closes) : position.stockOnlyExpiry! };
}

function aggregate(prepared: PreparedPosition, spot: number, date: number, volShift: number): ScenarioValuation {
  const { position, closes } = prepared;
  const vix = position.symbol === "^VIX";
  const result: ScenarioValuation = { price: 0, pnl: 0, delta: 0, gamma: 0, thetaPerDay: 0,
    vegaPerPoint: 0, rhoPerPoint: 0 };
  for (const [index, leg] of position.legs.entries()) {
    const daysToExpiry = Math.max(0, (closes[index]! - date) / DAY_MS);
    const value = valueOption({ side: leg.side, spot, strike: leg.strike,
      daysToExpiry, rate: position.rate,
      dividendYield: vix ? position.rate : position.dividendYield, volatility: Math.max(0, leg.volatility + volShift) });
    // With a fixed future only the discount factor moves when rates change.
    if (vix) value.rhoPerPoint = -daysToExpiry / 365 * value.price / 100;
    const units = leg.quantity * leg.multiplier;
    for (const key of ["price", "delta", "gamma", "thetaPerDay", "vegaPerPoint", "rhoPerPoint"] as const) {
      result[key] += value[key] * units;
    }
    // Entry cash flow remains nominal: no financing, fees, or stock assignment.
    result.pnl += (value.price - leg.price) * units;
  }
  // Shares are worth spot, one delta each; dividends they collect are not counted.
  if (position.underlying) {
    result.price += spot * position.underlying.quantity;
    result.delta += position.underlying.quantity;
    result.pnl += (spot - position.underlying.price) * position.underlying.quantity;
  }
  if (!Object.values(result).every(Number.isFinite)) throw new Error("Scenario inputs exceed model precision.");
  return result;
}

/** Aggregate currency P&L and Greeks in signed underlying units. */
export function scenarioValue(position: ScenarioPosition, spot: number, date: number, volShift = 0): ScenarioValuation {
  const prepared = prepare(position);
  if (!isFiniteNumber(spot) || spot < 0) throw new Error("Scenario spot must be nonnegative.");
  if (!validDate(date) || date < position.asOf || date > prepared.expiryDate) {
    throw new Error("Scenario date must lie between the as-of date and first expiration close.");
  }
  if (!isFiniteNumber(volShift)) throw new Error("Volatility shift must be finite.");
  return aggregate(prepared, spot, date, volShift);
}

function terminalPnl(position: ScenarioPosition, spot: number): number {
  const shares = position.underlying ? (spot - position.underlying.price) * position.underlying.quantity : 0;
  return position.legs.reduce((sum, leg) => sum + (Math.max(0, leg.side === "call"
    ? spot - leg.strike : leg.strike - spot) - leg.price) * leg.quantity * leg.multiplier, shares);
}

function unavailableRisk(reason: string): ScenarioExpiryRisk {
  return { breakevens: [], maxProfit: null, maxLoss: null, unlimitedProfit: false, unlimitedLoss: false, reason };
}

/** Exact piecewise-linear terminal risk on S >= 0, never a sampled-chart bound. */
export function expiryRisk(position: ScenarioPosition): ScenarioExpiryRisk {
  const problem = validatePosition(position);
  if (problem) return unavailableRisk(problem);
  const expiries = new Set(position.legs.map((leg) => optionExpirationClose(leg.expiration)));
  if (expiries.size > 1) return unavailableRisk("Mixed expirations: terminal breakevens and maximum profit/loss need an exercise and settlement path.");
  const knots = [...new Set([0, ...position.legs.map((leg) => leg.strike)])].sort((a, b) => a - b);
  const values = knots.map((spot) => terminalPnl(position, spot));
  if (!values.every(Number.isFinite)) return unavailableRisk("Position exceeds model precision.");
  const scale = Math.max(1, ...position.legs.flatMap((leg) => [leg.strike, leg.price]
    .map((value) => value * Math.abs(leg.quantity * leg.multiplier))),
  ...(position.underlying ? [position.underlying.price * Math.abs(position.underlying.quantity)] : []));
  const tolerance = scale * Number.EPSILON * 32;
  const roots: number[] = [];
  for (const [index, spot] of knots.entries()) {
    const value = values[index]!;
    if (Math.abs(value) <= tolerance) roots.push(spot);
    if (index === 0) continue;
    const leftValue = values[index - 1]!;
    if ((leftValue < -tolerance && value > tolerance) || (leftValue > tolerance && value < -tolerance)) {
      roots.push(knots[index - 1]! + (spot - knots[index - 1]!) * -leftValue / (value - leftValue));
    }
  }
  // Above the last strike the P&L moves with the calls and the shares, one unit each.
  const tailUnits = [...position.legs.filter((leg) => leg.side === "call").map((leg) => leg.quantity * leg.multiplier),
    ...(position.underlying ? [position.underlying.quantity] : [])];
  const sum = tailUnits.reduce((total, units) => total + units, 0);
  if (!Number.isFinite(sum)) return unavailableRisk("Position exceeds model precision.");
  // Adjusted contracts can have fractional multipliers. Floating cancellation
  // must not turn an exactly balanced call tail into unlimited risk.
  const slopeTolerance = Math.max(0, ...tailUnits.map(Math.abs)) * tailUnits.length * Number.EPSILON * 4;
  const tailSlope = Math.abs(sum) <= slopeTolerance ? 0 : sum;
  const lastSpot = knots.at(-1)!;
  const lastValue = values.at(-1)!;
  if (tailSlope !== 0) {
    const tailRoot = lastSpot - lastValue / tailSlope;
    if (Number.isFinite(tailRoot) && tailRoot > lastSpot) roots.push(tailRoot);
  }
  const unlimitedProfit = tailSlope > 0;
  const unlimitedLoss = tailSlope < 0;
  const breakevens = roots.sort((a, b) => a - b).filter((value, index, sorted) => index === 0
    || Math.abs(value - sorted[index - 1]!) > Math.max(1, value) * Number.EPSILON * 32);
  return { breakevens, maxProfit: unlimitedProfit ? null : Math.max(0, ...values),
    maxLoss: unlimitedLoss ? null : Math.max(0, -Math.min(...values)), unlimitedProfit, unlimitedLoss, reason: null };
}

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/**
 * The grid's dates: the origin, the scenario date the valuation is at, the
 * first expiration close, and up to three even steps between the origin and
 * the close, each on a day no other column is on. A three-day position reads
 * the 17th, 18th, 19th and the 20th's close, never two 20ths.
 */
function scenarioGridDates(asOf: number, expiry: number, selected: number): number[] {
  if (asOf === expiry) return [asOf];
  const fixed = [...new Set([asOf, selected, expiry])];
  const days = new Set(fixed.map(utcDay));
  const steps = [1, 2, 3].map((index) => asOf + (expiry - asOf) * index / 4).filter((date) => {
    const day = utcDay(date);
    if (days.has(day)) return false;
    days.add(day);
    return true;
  });
  return [...fixed, ...steps].sort((a, b) => a - b);
}

/** A scenario date's label as a table heads its column, day first: `03 Nov 2026`, `03 Nov 13:00` where one day has two times. */
export function scenarioDayText(label: string, form: DayCellForm = "full"): string {
  const [day, time] = label.split(" ");
  return `${formatDay(day!, form)}${time ? ` ${time}` : ""}`;
}

/**
 * Each grid date as its column heads it: the UTC day, with the time where another column is on the
 * same day (a position valued on its expiry day: `2026-11-20 14:30` and `2026-11-20 21:00`), so no two columns read alike.
 */
export function scenarioDateLabels(dates: readonly number[]): string[] {
  const days = dates.map(utcDay);
  return dates.map((date, index) => days.indexOf(days[index]!) !== days.lastIndexOf(days[index]!)
    ? `${days[index]} ${new Date(date).toISOString().slice(11, 16)}` : days[index]!);
}

export function buildScenario(position: ScenarioPosition, input: Partial<ScenarioControls> = {}): ScenarioModel {
  const prepared = prepare(position);
  const date = input.date ?? position.asOf;
  const volShift = input.volShift ?? 0;
  const spotRange = input.spotRange ?? 0.2;
  if (!validDate(date)) throw new Error("Scenario date is invalid.");
  if (!isFiniteNumber(volShift)) throw new Error("Volatility shift must be finite.");
  if (!isFiniteNumber(spotRange) || spotRange <= 0) throw new Error("Spot range must be positive.");
  const controls = { date: Math.max(position.asOf, Math.min(prepared.expiryDate, date)), volShift, spotRange };
  const warnings: string[] = [];
  if (controls.date !== date) warnings.push("Scenario date was limited to the as-of date through first expiration close.");
  if (position.legs.some((leg) => leg.volatility + volShift < 0)) warnings.push("Shifted volatility was floored at zero.");
  const risk = expiryRisk(position);
  if (risk.reason) warnings.push(risk.reason);
  if (position.spot === 0) warnings.push("Spot is zero; percentage moves are unavailable.");
  const dates = scenarioGridDates(position.asOf, prepared.expiryDate, controls.date);
  const anchor = position.spot || Math.max(...position.legs.map((leg) => leg.strike));
  const low = Math.max(0, position.spot * (1 - spotRange));
  const high = anchor * (1 + spotRange);
  if (!isFiniteNumber(high)) throw new Error("Spot range exceeds model precision.");
  // Even steps put spot on its own row; strikes and breakevens inside the range
  // are rows too, so the profit zone of a spread is never hidden between steps.
  const row = (spot: number, landmark?: ScenarioGridRow["landmark"]): ScenarioGridRow => ({
    spot, move: position.spot > 0 ? spot / position.spot - 1 : null, ...(landmark ? { landmark } : {}),
    values: dates.map((date) => aggregate(prepared, spot, date, volShift).pnl) });
  const steps = Array.from({ length: SCENARIO_GRID_STEPS + 1 }, (_, index) => low + (high - low) * index / SCENARIO_GRID_STEPS);
  // Only a landmark that coincides with a step is skipped; a strike a fraction
  // of a percent away still gets its own row, since it is the number a reader
  // wants to find.
  const near = (spot: number) => steps.some((step) => Math.abs(step - spot) <= Math.max(spot, 1) * 1e-6);
  const grid = [...steps.map((spot) => row(spot)),
    ...[...new Set(position.legs.map((leg) => leg.strike))].filter((spot) => spot > low && spot < high && !near(spot)).map((spot) => row(spot, "strike")),
    ...risk.breakevens.filter((spot) => spot > low && spot < high && !near(spot)).map((spot) => row(spot, "breakeven"))]
    .sort((a, b) => a.spot - b.spot);
  // Include all kinks and roots so strikes outside the spot grid remain visible.
  const landmarks = [...position.legs.map((leg) => leg.strike), ...risk.breakevens];
  const chartLow = Math.max(0, Math.min(low, ...landmarks.map((spot) => spot * 0.95)));
  const chartHigh = Math.max(high, ...landmarks.map((spot) => spot * 1.05));
  if (!isFiniteNumber(chartHigh)) throw new Error("Payoff range exceeds model precision.");
  const chartSpots = [...new Set([...landmarks, position.spot,
    ...Array.from({ length: 81 }, (_, index) => chartLow + (chartHigh - chartLow) * index / 80)])].sort((a, b) => a - b);
  const payoff = chartSpots.map((spot) => ({ spot,
    selected: aggregate(prepared, spot, controls.date, volShift).pnl,
    expiry: aggregate(prepared, spot, prepared.expiryDate, volShift).pnl }));
  return { position, controls, valuation: aggregate(prepared, position.spot, controls.date, volShift),
    expiryRisk: risk, dates, grid, payoff, expiryDate: prepared.expiryDate, warnings };
}
