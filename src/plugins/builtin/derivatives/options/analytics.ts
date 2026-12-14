import type { PriceHistoryIntegrity } from "../../../../utils/price-history-integrity";
import { isPositiveNumber as positive } from "../../../../utils/guards";
import type { OptionContract, OptionsChain, PricePoint } from "../../../../types/financials";
import {
  daysToExpiryFrom,
  extractImpliedForward,
  forwardFromCarry,
  optionMid,
  quoteUnderIntrinsic,
  realizedVolatilityCadenceIssue,
  realizedVolatilityResult,
  solveImpliedVolatility,
  valueOption,
  withQuotesUnderIntrinsicMarked,
  type OptionSide,
  type OptionValuation,
} from "../../shared/volatility";
import { DEFAULT_OPTION_CALC_DRAFT } from "../options-calculator/model";
import { optionQuoteValuationTime } from "../vol-surface/model";
import { withoutPendingTailPlaceholders } from "../../../../market-data/realized-volatility";

const HISTORICAL_VOLATILITY_SESSIONS = 30;

export interface OptionsSummary {
  atmImpliedVolatility: number | null;
  /** Single nearest listed strike `atmImpliedVolatility` came from; null when unavailable or tied across two strikes (see `atmStrikes`). */
  atmStrike: number | null;
  /** The nearest listed strike(s) averaged for `atmImpliedVolatility` (1 strike normally, 2 when spot sits midway between two strikes). */
  atmStrikes: number[];
  historicalVolatility30d: number | null;
  historicalVolatilityUnavailableReason?: string;
  historicalVolatilityIntegrity?: PriceHistoryIntegrity;
  impliedHistoricalRatio: number | null;
  expirationVolume: number | null;
  putCallVolumeRatio: number | null;
  putCallOpenInterestRatio: number | null;
  /** Contracts the source sent without a volume or an open interest count. */
  uncounted: { volume: number; openInterest: number };
}

function ratio(numerator: number | null, denominator: number | null): number | null {
  return numerator != null && denominator != null && denominator > 0 ? numerator / denominator : null;
}

const counted = (value: number | null | undefined): value is number => value != null && Number.isFinite(value) && value >= 0;

function uncounted(contracts: readonly OptionContract[], field: "volume" | "openInterest"): number {
  return contracts.reduce((total, contract) => total + (counted(contract[field]) ? 0 : 1), 0);
}

function sum(contracts: readonly OptionContract[], field: "volume" | "openInterest"): number | null {
  let total = 0;
  for (const contract of contracts) {
    const value = contract[field];
    if (!counted(value)) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

/** Implied volatility per strike of one expiry, shared by its call and put. */
export interface ChainVolatilities {
  /** Valuation instant the volatilities were solved at, reused for the Greeks. */
  valuationTime: number;
  /** Discount rate used to solve `byStrike`, reused for the Greeks so solve and Greeks never drift apart. */
  rate?: number;
  /** True when `spot` is already the pricing forward (futures-style q = r, Black-76). */
  spotIsForward?: boolean;
  byStrike: ReadonlyMap<number, number>;
  /**
   * Strikes in `byStrike` whose volatility was not solved: with no two-sided out-of-the-money quote to
   * solve from, it is read off the neighbouring solved strikes (flat beyond the last of them).
   */
  filled: ReadonlySet<number>;
  /**
   * The forward each expiry's IVs were solved against (by expiration, Unix seconds): the supplied
   * futures forward when `spotIsForward`, else its quotes' put-call parity forward or carry forward.
   */
  forwards: ReadonlyMap<number, { forward: number; parity: boolean }>;
}

export interface SolveChainVolatilitiesOptions {
  /** Treat `spot` directly as the expiry's forward (Black-76, q = r) instead of inferring a parity forward. */
  useSpotAsForward?: boolean;
}

/**
 * How a chain's IV is solved, said under the chain in a report and in the pane's footer while a
 * strike's IV is filled: marked "~", it is read off the neighbouring solved strikes, not solved from a quote.
 */
export const IV_FILLED_NOTE = "~ IV filled from neighbouring strikes";
export const IV_FILLED_SHORT = "~ IV filled";
export const IV_FILLED_DETAIL = "Each strike's IV is solved from the midpoint of its out-of-the-money option. A strike with no two-sided quote there "
  + "has its IV read off the nearest solved strikes, flat beyond the last one, and its cell leads with ~.";
/**
 * Why a chain has no IV at all: every out-of-the-money contract is offered with no bid (a
 * short-Treasury fund's, whose strikes sit a point apart around a price that moves pennies a day), so there is no midpoint to solve one from.
 */
export const IV_UNSOLVED_NOTE = "no IV: no out-of-the-money strike has a bid to solve it from";
export const IV_UNSOLVED_SHORT = "no IV: no OTM bid";
/** The report's line on how IV was solved, with what "~" marks when a strike is filled, or why none was. */
export const ivSolvedNote = (anyFilled: boolean, anySolved = true) => !anySolved ? IV_UNSOLVED_NOTE
  : `IV solved from quote mids${anyFilled ? ", ~ filled from neighbouring strikes" : ""}`;

function tightestQuotes(contracts: readonly OptionContract[], expiration: number): Map<number, OptionContract> {
  const quotes = new Map<number, OptionContract>();
  for (const contract of contracts) {
    if (contract.expiration !== expiration || !positive(contract.strike) || optionMid(contract) == null) continue;
    const current = quotes.get(contract.strike);
    if (!current || contract.ask - contract.bid < current.ask - current.bid) quotes.set(contract.strike, contract);
  }
  return quotes;
}

/**
 * Solve IV from quote midpoints the way OVDV does: calendar time to the 16:00 ET
 * close, the put-call parity forward, and the out-of-the-money side of each
 * strike, so a call and put share one volatility. Vendor IVs are not used: they
 * can be placeholders (1e-5) and, for same-day expiries, sit on a trading-time
 * basis that reads well under half the calendar-time value.
 */
export function solveChainVolatilities(
  chain: OptionsChain,
  spot: number | undefined,
  dividendYield: number | undefined,
  now: number = Date.now(),
  options?: SolveChainVolatilitiesOptions,
): ChainVolatilities {
  const valuationTime = optionQuoteValuationTime(chain, now);
  const rate = optionChainRate(chain);
  const spotIsForward = options?.useSpotAsForward === true;
  const byStrike = new Map<number, number>();
  const filled = new Set<number>();
  const forwards = new Map<number, { forward: number; parity: boolean }>();
  // A venue that marks every contract (Deribit) states its volatility: the out-of-the-money side's at each strike.
  if ([...chain.calls, ...chain.puts].some((contract) => contract.mark)) {
    for (const [side, contracts] of [["call", chain.calls], ["put", chain.puts]] as const) {
      for (const contract of contracts) {
        const mark = contract.mark;
        if (!mark || !positive(mark.iv)) continue;
        const outOfTheMoney = side === "call" ? contract.strike >= mark.forward : contract.strike < mark.forward;
        if (outOfTheMoney || !byStrike.has(contract.strike)) byStrike.set(contract.strike, mark.iv);
      }
    }
    return { valuationTime, rate, spotIsForward, byStrike, filled, forwards };
  }
  if (!positive(spot)) return { valuationTime, rate, spotIsForward, byStrike, filled, forwards };
  // A quote under intrinsic is no market: no midpoint, forward or IV is read from it.
  chain = withQuotesUnderIntrinsicMarked(chain, spot);
  const carry = Number.isFinite(dividendYield) ? dividendYield! : 0;
  const expirations = new Set([...chain.calls, ...chain.puts].map((contract) => contract.expiration));
  for (const expiration of expirations) {
    const years = daysToExpiryFrom(expiration, valuationTime) / 365;
    if (!(years > 0)) continue;
    const calls = tightestQuotes(chain.calls, expiration);
    const puts = tightestQuotes(chain.puts, expiration);
    const parity = spotIsForward
      ? null
      : extractImpliedForward([...calls.values()], [...puts.values()], spot, years, rate, chain.underlyingSymbol).forward;
    const forward = spotIsForward ? spot : (parity ?? forwardFromCarry(spot, years, rate, carry));
    if (forward == null) continue;
    forwards.set(expiration, { forward, parity: parity != null });
    // q=r turns the shared spot pricer into discounted forward pricing.
    const solve = (side: OptionSide, contract: OptionContract | undefined): number | null => {
      const mid = contract ? optionMid(contract) : null;
      if (mid == null) return null;
      const solved = solveImpliedVolatility({ side, spot: forward, strike: contract!.strike,
        daysToExpiry: years * 365, rate, dividendYield: rate }, mid).volatility;
      return solved != null && Number.isFinite(solved) && solved > 0 ? solved : null;
    };
    const strikes = [...new Set([...calls.keys(), ...puts.keys()])].sort((a, b) => a - b);
    const solved = strikes.map((strike) => strike >= forward
      ? solve("call", calls.get(strike)) : solve("put", puts.get(strike)));
    // Without a two-sided out-of-the-money quote a strike's time value sits inside
    // the tick, and the in-the-money quote is intrinsic plus spread noise. Read its
    // volatility off the neighbouring solved strikes so delta stays monotonic, and
    // say it was filled: it is no market's volatility.
    strikes.forEach((strike, index) => {
      let volatility = solved[index];
      if (volatility == null) {
        let below = index - 1, above = index + 1;
        while (below >= 0 && solved[below] == null) below -= 1;
        while (above < strikes.length && solved[above] == null) above += 1;
        const low = below >= 0 ? solved[below]! : null;
        const high = above < strikes.length ? solved[above]! : null;
        volatility = low != null && high != null
          ? low + (high - low) * (strike - strikes[below]!) / (strikes[above]! - strikes[below]!)
          : low ?? high;
      }
      if (volatility != null) {
        byStrike.set(strike, volatility);
        if (solved[index] == null) filled.add(strike);
        else filled.delete(strike);
      }
    });
  }
  return { valuationTime, rate, spotIsForward, byStrike, filled, forwards };
}

function atmImpliedVolatility(chain: OptionsChain, volatilities: ChainVolatilities, spot: number | undefined): { value: number | null; strike: number | null; strikes: number[] } {
  const unavailable = { value: null, strike: null, strikes: [] };
  if (!positive(spot)) return unavailable;
  const strikes = [...new Set([...chain.calls, ...chain.puts].map((contract) => contract.strike).filter(positive))];
  const distance = Math.min(...strikes.map((strike) => Math.abs(strike - spot)));
  const atmStrikes = strikes.filter((strike) => Math.abs(Math.abs(strike - spot) - distance) < 1e-8).sort((a, b) => a - b);
  const solved = atmStrikes.map((strike) => volatilities.filled.has(strike) ? undefined : volatilities.byStrike.get(strike));
  if (!solved.length || !solved.every(positive)) return unavailable;
  const value = solved.reduce((total, volatility) => total + volatility, 0) / solved.length;
  return { value, strike: atmStrikes.length === 1 ? atmStrikes[0]! : null, strikes: atmStrikes };
}

interface HistoricalVolatilityResult {
  value: number | null;
  unavailableReason?: string;
  integrity?: PriceHistoryIntegrity;
}

function historicalVolatilityResult(points: readonly PricePoint[]): HistoricalVolatilityResult {
  // Reconcile corrections and skip only trailing pending partial placeholders; interior placeholders stay so missing-close catches gaps.
  const priced = withoutPendingTailPlaceholders(points);
  const cadenceIssue = realizedVolatilityCadenceIssue(priced);
  if (cadenceIssue) return { value: null, unavailableReason: `HV30 unavailable: ${cadenceIssue}` };
  const result = realizedVolatilityResult(priced, HISTORICAL_VOLATILITY_SESSIONS, "close-to-close");
  const reason = result.reason === "invalid-date" ? "invalid history date"
    : result.reason === "inconsistent-ohlc" ? "contradictory prices in the history"
    : result.reason === "missing-close" ? "missing or nonpositive close"
    : result.reason && result.reason !== "insufficient-history" ? result.reason.replaceAll("-", " ") : null;
  return { value: result.value,
    ...(reason ? { unavailableReason: `HV30 unavailable: ${reason}` } : {}),
    ...(result.integrity ? { integrity: result.integrity } : {}) };
}

/** Annualized sample standard deviation of the latest 30 daily log returns. */
export function historicalVolatility30d(points: readonly PricePoint[]): number | null {
  return historicalVolatilityResult(points).value;
}

export function calculateOptionsSummary(
  chain: OptionsChain,
  spot: number | undefined,
  priceHistory: readonly PricePoint[],
  volatilities: ChainVolatilities,
): OptionsSummary {
  const atm = atmImpliedVolatility(chain, volatilities, spot);
  const atmIv = atm.value;
  const historical = historicalVolatilityResult(priceHistory);
  const historicalVolatility = historical.value;
  const callVolume = sum(chain.calls, "volume");
  const putVolume = sum(chain.puts, "volume");
  const callOpenInterest = sum(chain.calls, "openInterest");
  const putOpenInterest = sum(chain.puts, "openInterest");

  return {
    atmImpliedVolatility: atmIv,
    atmStrike: atm.strike,
    atmStrikes: atm.strikes,
    historicalVolatility30d: historicalVolatility,
    ...(historical.unavailableReason ? { historicalVolatilityUnavailableReason: historical.unavailableReason } : {}),
    ...(historical.integrity ? { historicalVolatilityIntegrity: historical.integrity } : {}),
    impliedHistoricalRatio: atmIv != null && historicalVolatility != null && historicalVolatility > 0
      ? atmIv / historicalVolatility
      : null,
    expirationVolume: callVolume != null && putVolume != null ? callVolume + putVolume : null,
    putCallVolumeRatio: ratio(putVolume, callVolume),
    putCallOpenInterestRatio: ratio(putOpenInterest, callOpenInterest),
    uncounted: {
      volume: uncounted(chain.calls, "volume") + uncounted(chain.puts, "volume"),
      openInterest: uncounted(chain.calls, "openInterest") + uncounted(chain.puts, "openInterest"),
    },
  };
}

/** The rate a chain's premiums are valued at: the venue's own when it states one (Deribit's zero), else the model rate. */
export function optionChainRate(chain: Pick<OptionsChain, "rate">): number {
  return Number.isFinite(chain.rate) ? chain.rate! : DEFAULT_OPTION_CALC_DRAFT.rate;
}

/**
 * Greeks at the displayed spot, from the strike's solved volatility (0 when the market prices no time value).
 * A contract its venue marks (Deribit) has the venue's greeks, at the expiry's forward.
 */
export function calculateOptionGreeks(
  contract: OptionContract | undefined,
  side: OptionSide,
  spot: number | undefined,
  dividendYield: number | undefined,
  volatilities: ChainVolatilities,
): OptionValuation | undefined {
  if (contract?.mark) {
    const { price, delta, gamma, theta, vega } = contract.mark;
    return { price, delta, gamma, thetaPerDay: theta, vegaPerPoint: vega, rhoPerPoint: 0 };
  }
  const volatility = contract ? volatilities.byStrike.get(contract.strike) : undefined;
  // A side nobody bids, or a stale quote, has no market to measure sensitivity against.
  if (!contract || optionMid(contract) == null || quoteUnderIntrinsic(contract, side, spot) || !positive(spot) || !positive(contract.strike)
    || volatility == null || !(volatility >= 0)) {
    return undefined;
  }
  const rate = Number.isFinite(volatilities.rate) ? volatilities.rate! : DEFAULT_OPTION_CALC_DRAFT.rate;
  const effectiveDividendYield = volatilities.spotIsForward
    ? rate
    : (Number.isFinite(dividendYield) ? dividendYield! : 0);
  return valueOption({
    side,
    spot,
    strike: contract.strike,
    daysToExpiry: daysToExpiryFrom(contract.expiration, volatilities.valuationTime),
    rate,
    volatility,
    dividendYield: effectiveDividendYield,
  });
}
