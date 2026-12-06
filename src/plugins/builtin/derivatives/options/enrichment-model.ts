import type { InstrumentRef } from "../../../../market-data/request-types";
import type { QueryEntry } from "../../../../market-data/result-types";
import { buildOptionsKey, resolveEntryData } from "../../../../market-data/selectors";
import type { OptionsChain } from "../../../../types/financials";
import { normalizeSymbol, parsePublicTickerKey } from "../../../../utils/exchanges";
import { daysToExpiryFrom, volatilityTermSlope, type ExpectedMove } from "../../shared/volatility";
import { isOptionsChainEntryStale } from "../../shared/volatility/option-snapshot";
import { buildSurfaceExpiry, type SurfaceExpiry } from "../vol-surface/model";
import type { YieldPoint } from "../../macro/yield-curve/treasury-data";

export interface OptionsEnrichmentSelection {
  instrument: InstrumentRef;
  expiration: number;
  /** The selected entry already resolved by OMON, under this exact instrument and expiry. */
  selectedEntry: QueryEntry<OptionsChain>;
  /** Latest authoritative catalogue, including removals and empty responses. */
  catalogue: readonly number[];
  spot: number;
  spotAsOf?: string | number | null;
}

export interface OptionsEnrichmentSnapshot {
  key: string;
  expiration: number;
  phase: "loading" | "partial" | "ready" | "unavailable";
  expectedMove: ExpectedMove;
  /** Decimal IV difference: 25-delta put minus 25-delta call. */
  skew25: number | null;
  /** Decimal IV change to the immediately later listed expiry; see termSlopeAnnualized for its time basis. */
  termSlope: number | null;
  /** Annualize only when the later expiry is at least 30 calendar days away. */
  termSlopeAnnualized: boolean;
  neighbourExpiration: number | null;
  source: string | null;
  asOf: string | null;
  neighbourSource: string | null;
  neighbourAsOf: string | null;
  rateAsOf: string[];
  spot: number;
  spotAsOf: string | number | null;
  warnings: string[];
  error: string | null;
  fetchedAt: number;
}

export interface OptionsEnrichmentProjection extends OptionsEnrichmentSelection {
  curve?: readonly YieldPoint[];
  curveLoading?: boolean;
  treasuryError?: string | null;
  neighbourEntry?: QueryEntry<OptionsChain> | null;
  neighbourLoading?: boolean;
  neighbourError?: string | null;
  now: number;
}

function emptyExpectedMove(): ExpectedMove {
  return { straddle: null, straddlePercent: null, sigma: null, sigmaPercent: null, strike: null };
}

/** A missing adjacent quote is a gap, never permission to substitute a farther tenor. */
export function optionsEnrichmentNeighbour(catalogue: readonly number[], expiration: number, now: number): number | null {
  return [...new Set(catalogue)].filter((date) => Number.isFinite(date) && date > expiration && daysToExpiryFrom(date, now) > 0)
    .sort((left, right) => left - right)[0] ?? null;
}

function optionsEnrichmentTermSlope(
  front: { years: number; volatility: number }, back: { years: number; volatility: number },
): Pick<OptionsEnrichmentSnapshot, "termSlope" | "termSlopeAnnualized"> {
  const annualized = volatilityTermSlope(front, back);
  const termSlopeAnnualized = back.years >= 30 / 365;
  return { termSlopeAnnualized, termSlope: annualized == null ? null
    : termSlopeAnnualized ? annualized : back.volatility - front.volatility };
}

function chainIssue(entry: QueryEntry<OptionsChain> | null | undefined, instrument: InstrumentRef, expiration: number, now: number): string | null {
  if (entry?.error) return entry.error.message;
  const chain = resolveEntryData(entry);
  if (!chain) return "Options chain unavailable";
  if (parsePublicTickerKey(normalizeSymbol(chain.underlyingSymbol)).symbol
    !== parsePublicTickerKey(normalizeSymbol(instrument.symbol)).symbol) {
    return `Options chain does not match underlying ${normalizeSymbol(instrument.symbol)}`;
  }
  if (isOptionsChainEntryStale(entry, chain, now, instrument.exchange, { symbol: instrument.symbol, exchange: instrument.exchange })) {
    return "Options chain is stale";
  }
  if ([...chain.calls, ...chain.puts].some((contract) => contract.expiration !== expiration)) {
    return "Options chain does not match the selected expiration";
  }
  if (!chain.asOf || !Number.isFinite(Date.parse(chain.asOf))) return "Options chain observation date unavailable";
  return null;
}

export function optionsEnrichmentSelectionIssue(input: OptionsEnrichmentSelection, now: number): string | null {
  if (!input.catalogue.includes(input.expiration) || !(daysToExpiryFrom(input.expiration, now) > 0)) {
    return "Selected expiration unavailable";
  }
  if (!(input.spot > 0) || !Number.isFinite(input.spot)) return "Underlying quote unavailable";
  return chainIssue(input.selectedEntry, input.instrument, input.expiration, now);
}

/**
 * Models kept between projections of one selection. The adjacent expiry does
 * not stream, so a live re-projection refits only the selected smile and keeps
 * the adjacent fit, whose ATM-forward level does not move with the spot.
 */
export interface OptionsEnrichmentCache {
  neighbour?: { chain: OptionsChain; curve: readonly YieldPoint[] | undefined; model: SurfaceExpiry };
}

/** Project snapshot quotes with the same cleaning, parity, fitting and pricer as OVDV. */
export function projectOptionsEnrichment(input: OptionsEnrichmentProjection, cache?: OptionsEnrichmentCache): OptionsEnrichmentSnapshot {
  const chain = resolveEntryData(input.selectedEntry);
  const neighbourExpiration = optionsEnrichmentNeighbour(input.catalogue, input.expiration, input.now);
  const result: OptionsEnrichmentSnapshot = {
    key: buildOptionsKey({ instrument: input.instrument, expirationDate: input.expiration }),
    expiration: input.expiration, phase: "unavailable", expectedMove: emptyExpectedMove(), skew25: null, termSlope: null, termSlopeAnnualized: false,
    neighbourExpiration, source: chain?.providerId ?? input.selectedEntry.source, asOf: chain?.asOf ?? null,
    neighbourSource: null, neighbourAsOf: null, rateAsOf: [], spot: input.spot, spotAsOf: input.spotAsOf ?? null,
    warnings: [], error: optionsEnrichmentSelectionIssue(input, input.now), fetchedAt: input.now,
  };
  if (result.error || !chain) return result;
  const selected = buildSurfaceExpiry({ chain, expiration: input.expiration, spot: input.spot,
    curve: input.curve ?? [], now: input.now, source: input.selectedEntry.source });
  result.expectedMove = selected.expectedMove;
  result.skew25 = selected.skew.putCallSkew;
  result.rateAsOf = [...selected.rateAsOf];
  result.warnings.push(...selected.warnings.filter((warning) => !(input.curveLoading && warning === "Treasury rate unavailable")));
  if (input.spotAsOf == null) result.warnings.push("Underlying quote observation date unavailable");
  if (selected.error) result.warnings.push(selected.error);
  const errors = input.treasuryError ? [`Treasury: ${input.treasuryError}`] : [];
  if (neighbourExpiration != null && !input.neighbourLoading) {
    const neighbourIssue = input.neighbourError ?? chainIssue(input.neighbourEntry, input.instrument, neighbourExpiration, input.now);
    const neighbourChain = resolveEntryData(input.neighbourEntry);
    result.neighbourSource = neighbourChain?.providerId ?? input.neighbourEntry?.source ?? null;
    result.neighbourAsOf = neighbourChain?.asOf ?? null;
    if (neighbourIssue) errors.push(`Adjacent expiry: ${neighbourIssue}`);
    else if (neighbourChain) {
      const cached = cache?.neighbour?.chain === neighbourChain && cache.neighbour.curve === input.curve
        ? cache.neighbour.model : null;
      const neighbour = cached ?? buildSurfaceExpiry({ chain: neighbourChain, expiration: neighbourExpiration, spot: input.spot,
        curve: input.curve ?? [], now: input.now, source: input.neighbourEntry?.source });
      if (cache && !cached) cache.neighbour = { chain: neighbourChain, curve: input.curve, model: neighbour };
      result.rateAsOf = [...new Set([...result.rateAsOf, ...neighbour.rateAsOf])];
      result.warnings.push(...neighbour.warnings
        .filter((warning) => !(input.curveLoading && warning === "Treasury rate unavailable"))
        .map((warning) => `Adjacent expiry: ${warning}`));
      // The slope runs between the two expiries' IVs at their forwards, as OVDV's does, so a print
      // against a closed session's chain does not tilt it.
      if (selected.skew.atm != null && neighbour.skew.atm != null) {
        Object.assign(result, optionsEnrichmentTermSlope({ years: selected.years, volatility: selected.skew.atm },
          { years: neighbour.years, volatility: neighbour.skew.atm }));
        if (new Date(selected.asOf!).toISOString().slice(0, 10) !== new Date(neighbour.asOf!).toISOString().slice(0, 10)) {
          result.warnings.push("Term slope uses option observations from different dates");
        }
      }
    }
  }
  const loading = !!input.curveLoading || !!input.neighbourLoading;
  if (!loading) {
    if (result.expectedMove.straddle == null) result.warnings.push("ATM straddle move unavailable from cleaned quotes");
    if (result.expectedMove.sigma == null) result.warnings.push("Modeled expected move unavailable");
    if (result.skew25 == null) result.warnings.push("25-delta skew unavailable within observed strikes");
    if (neighbourExpiration != null && result.termSlope == null) result.warnings.push("Adjacent-expiry term slope unavailable");
  }
  result.error = errors.join("; ") || null;
  result.warnings = [...new Set(result.warnings)];
  const usable = result.expectedMove.straddle != null || result.expectedMove.sigma != null || result.skew25 != null;
  result.phase = loading ? usable ? "partial" : "loading"
    : !usable ? "unavailable" : result.error || result.warnings.length > 0 ? "partial" : "ready";
  return result;
}
