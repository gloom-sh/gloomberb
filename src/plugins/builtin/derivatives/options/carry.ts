import { formatLevelPercentTo, MISSING_VALUE } from "../../../../utils/format";
import { isPositiveNumber as positive } from "../../../../utils/guards";
import type { OptionContract } from "../../../../types/financials";
import { daysToExpiryFrom, optionMid, type OptionSide } from "../../shared/volatility";
import { optionSpread } from "./market-reference";

/**
 * What holding a contract costs in time value, read the same way by the OMON columns and the LEAPS
 * screen (`gloom options --leaps`).
 */
export interface OptionCarry {
  /** Time value per share, in the contract's currency. */
  extrinsic: number;
  /** Time value as a fraction of spot per year: 0.042 reads 4.2%. Null under a day from expiry. */
  extrinsicPerYear: number | null;
}

/** Less time than this to expiry and a yearly rate means nothing. */
const MIN_CARRY_DAYS = 1;

function optionIntrinsicValue(side: OptionSide, strike: number, spot: number): number {
  return Math.max(0, side === "call" ? spot - strike : strike - spot);
}

export function optionCarry(
  contract: Pick<OptionContract, "bid" | "ask" | "strike" | "expiration">,
  side: OptionSide,
  spot: number | null | undefined,
  valuationTime: number,
): OptionCarry | null {
  const mid = optionMid(contract);
  if (mid == null || !positive(spot) || !positive(contract.strike)) return null;
  const extrinsic = mid - optionIntrinsicValue(side, contract.strike, spot);
  const days = daysToExpiryFrom(contract.expiration, valuationTime);
  return { extrinsic, extrinsicPerYear: days >= MIN_CARRY_DAYS ? extrinsic / spot / (days / 365) : null };
}

/**
 * Extrinsic per year net of financing and dividends, a fraction of spot per year (`gloom options
 * --leaps --columns carry-net`).
 */
export function optionCarryNet(
  carry: OptionCarry,
  side: OptionSide,
  strike: number,
  spot: number,
  rate: number,
  dividendYield: number,
): number | null {
  if (carry.extrinsicPerYear == null || !positive(spot) || !positive(strike)) return null;
  const financing = rate * strike / spot - dividendYield;
  return side === "call" ? carry.extrinsicPerYear - financing : carry.extrinsicPerYear + financing;
}

/**
 * Where the underlying has to finish for a contract bought at its midpoint to pay back at expiry:
 * strike plus the midpoint for a call, strike less it for a put.
 */
export function optionBreakeven(contract: Pick<OptionContract, "bid" | "ask" | "strike">, side: OptionSide): number | null {
  const mid = optionMid(contract);
  if (mid == null || !positive(contract.strike)) return null;
  return side === "call" ? contract.strike + mid : contract.strike - mid;
}

/** Bid/ask width as a percent of the midpoint; null without a two-sided quote. */
export function optionSpreadPercent(contract: Pick<OptionContract, "bid" | "ask">): number | null {
  const spread = optionSpread(contract);
  return spread.kind === "two-sided" ? spread.percentOfMid : null;
}

/**
 * What a contract costs against the stock it covers: the midpoint of a two-sided quote over spot, so a
 * protective put's premium reads as a share of the position it protects (a 5.495 put on a 778.57 underlying is 0.706%).
 */
export function optionCostOfSpot(
  contract: Pick<OptionContract, "bid" | "ask">,
  spot: number | null | undefined,
): number | null {
  const mid = optionMid(contract);
  return mid == null || !positive(spot) ? null : mid / spot;
}

/** Below this a cost of spot reads as a bound: the digits would outrun the column. */
const MIN_COST_OF_SPOT_PERCENT = 0.001;

/** A fraction as a percent to three significant digits: 0.00706 reads 0.706%, 0.0123 reads 1.23%, 0.123 reads 12.3%. */
export function formatCostOfSpot(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return MISSING_VALUE;
  const percent = value * 100;
  if (percent === 0) return "0%";
  if (percent < MIN_COST_OF_SPOT_PERCENT) return `<${MIN_COST_OF_SPOT_PERCENT}%`;
  // Rounded first, so 9.996 reads 10.0% rather than 10.00%.
  const rounded = Number(percent.toPrecision(3));
  const decimals = Math.max(0, 2 - Math.floor(Math.log10(rounded)));
  return `${rounded.toFixed(decimals)}%`;
}

/** A fraction as a percent: one decimal under 100% (0.0421 reads 4.2%), whole percents above. */
export function formatCarryPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return formatLevelPercentTo(value, Math.abs(value * 100) < 100 ? 1 : 0);
}
