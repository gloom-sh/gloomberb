import { barsPerYear, currencyPairInstrument, type BarsPerYear } from "../../../../market-data/bars-per-year";
import type { PricePoint, Quote } from "../../../../types/financials";
import {
  REALIZED_VOLATILITY_WINDOWS, realizedVolatilityCadenceIssue, realizedVolatilityResult, rollingRealizedVolatility, volatilityCone,
  type RealizedVolatilityEstimator, type RollingRealizedVolatilityPoint, type VolatilityConeStatistics,
} from "../../shared/volatility";
import type { IvMethod } from "../iv-history/client";
import type { SurfaceExpiry, SurfaceSnapshot } from "../vol-surface/model";
import { formingBarsState, formingBarsStep } from "../../shared/forming-bars";
import { VERIFIED_CLOSE_TEXT } from "../../../../time-series/daily-bar-state";
import { rollAdjustedHistory } from "../../../../market-data/futures-roll-returns";
import type { PaneFooterSegment } from "../../../../components/layout/pane/footer/model";
import { formatReaderTime } from "../../../../utils/utc-time";
import { t } from "../../../../i18n";

export interface RealizedVolatilityModel {
  symbol: string;
  estimator: RealizedVolatilityEstimator;
  lookbackYears: 1 | 2;
  windows: number[];
  /** The forming-bar-filtered, roll-adjusted daily history used by the volatility estimates. */
  returnHistory: PricePoint[];
  history: PricePoint[];
  series: RollingRealizedVolatilityPoint[];
  /** The cone's rows: `coneWindows`, every standard window unless asked, independent of chart selection. */
  cone: VolatilityConeStatistics[];
  asOf: Date | null;
  /** What the volatility is annualised at, read from the series' own dates. */
  barsPerYear: BarsPerYear;
  warnings: string[];
  /**
   * The windows the history is too short for, longest last: a stock that
   * listed in May has no 180- or 260-bar estimate yet, and nothing failed.
   */
  shortWindows: number[];
  /**
   * What a short history leaves out, said once: "History starts 2026-05-07: 121 daily bars so far; the
   * 180- and 260-bar windows need more".
   */
  historyNote: string | null;
  /**
   * The newest session left out while it is not final, as BT leaves it out: "2026-10-30 is today so far
   * (partial) and left out: the estimates run through 2026-10-29, the last complete session", or for a session that has ended with its bar still flagged partial "2026-11-27 is not final (partial) and left out: ...".
   */
  formingNote: string | null;
  /**
   * What the newest bar the estimates use is when it is a US cash close the quote verifies at the bell,
   * which close-to-close reads alone: "regular- session close price verified (not full daily bars)", as GR and CORR say it.
   */
  closeNote: string | null;
  /** A continuous future's estimates read within one contract at each roll: "rolls back-adjusted" (rollAdjustedHistory). Null for anything else. */
  rollNote: string | null;
  /** Earliest date from which every subsequent bar has continuous roll coverage; null when unadjusted or not a continuous future. */
  rollAdjustedFrom: string | null;
}

export function realizedVolatilityCloseFooter(model: Pick<RealizedVolatilityModel, "closeNote"> | null): PaneFooterSegment[] {
  return model?.closeNote ? [{ id: "verified-close", notice: t("The newest day has a verified regular-session close but no full daily bar yet."), parts: [{ text: model.closeNote, tone: "muted" }],
    variants: [[{ text: "verified regular-session close only", tone: "muted" }]] }] : [];
}

/** "the 180-bar window", "the 180- and 260-bar windows", "the 90-, 180- and 260-bar windows". */
function windowsText(windows: readonly number[]): string {
  if (windows.length === 1) return `the ${windows[0]}-bar window`;
  const head = windows.slice(0, -1).map((window) => `${window}-`);
  return `the ${head.join(", ")} and ${windows.at(-1)}-bar windows`;
}

export interface RealizedVolatilityProjectionOptions {
  symbol: string;
  /** The listing's exchange: a CCY listing is a currency pair, annualised at 260 bars as USDJPY=X is. */
  exchange?: string;
  estimator?: RealizedVolatilityEstimator;
  lookbackYears?: 1 | 2;
  windows?: readonly number[];
  /** The cone's rows, and the windows a short history or a failed estimate is said for: every standard window when left out. */
  coneWindows?: readonly number[];
  /**
   * The listing's quote, which places a bar flagged partial on its venue's
   * clock and can verify a US cash close at the bell (dailyBarState).
   */
  quote?: Quote | null;
  /** When the bars are read: what decides whether a partial bar's session still trades. */
  now?: number;
}

function lookbackCutoff(date: Date, years: number): number {
  const cutoff = new Date(date);
  const month = cutoff.getUTCMonth();
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  if (cutoff.getUTCMonth() !== month) cutoff.setUTCDate(0);
  return cutoff.getTime();
}

/** Calculate from the complete daily buffer before clipping the visible calendar lookback. */
export function projectRealizedVolatility(
  points: readonly PricePoint[], options: RealizedVolatilityProjectionOptions,
): RealizedVolatilityModel {
  const estimator = options.estimator ?? "close-to-close";
  const lookbackYears = options.lookbackYears === 2 ? 2 : 1;
  // A currency pair's year is every weekday, however much of its history is loaded.
  const instrument = currencyPairInstrument(options.symbol, options.exchange);
  const windows = [...new Set(options.windows ?? REALIZED_VOLATILITY_WINDOWS)]
    .filter((window) => REALIZED_VOLATILITY_WINDOWS.some((standard) => standard === window));
  const coneWindows = REALIZED_VOLATILITY_WINDOWS.filter((window) => !options.coneWindows || options.coneWindows.includes(window));
  const warnings: string[] = [];
  // What follows from a history shorter than the windows and lookback asked for: notes, not failures.
  let shortLookback = false;
  let shortWarmup = false;
  const shortWindows: number[] = [];
  const dates = new Map<number, PricePoint>();
  for (const point of points) {
    const date = new Date(point.date);
    if (!Number.isFinite(date.getTime())) {
      warnings.push("Realized volatility unavailable: invalid history date");
      dates.clear();
      break;
    }
    dates.set(date.getTime(), { ...point, date });
  }
  const served = [...dates.entries()].sort(([a], [b]) => a - b).map(([, point]) => point);
  // A bar that is not final moves every estimate it is in until it is: left out, as BT leaves it out, and said.
  // Close-to-close reads closes alone, so a US cash close the quote verifies at the bell stays, as a close only.
  const step = formingBarsStep(served, { listing: { symbol: options.symbol, exchange: options.exchange, quote: options.quote },
    now: options.now, closesOnly: estimator === "close-to-close" });
  const history = step.bars;
  const newest = history.at(-1);
  const asOf = newest?.date ?? null;
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const formingNote = step.left.length === 0 ? null
    : `${step.left.map(({ bar }) => day(bar.date)).join(", ")} ${formingBarsState(step.left)} and left out`
      + `${asOf ? `: the estimates run through ${day(asOf)}, the last complete session` : ""}`;
  const closeNote = newest && step.verifiedCloses.includes(newest) ? VERIFIED_CLOSE_TEXT : null;
  const cutoff = asOf ? lookbackCutoff(asOf, lookbackYears) : 0;
  const cadenceIssue = realizedVolatilityCadenceIssue(history);
  if (cadenceIssue) warnings.push(cadenceIssue);
  // A continuous future's returns are each one contract's; the price drawn beside them stays as traded.
  const returns = rollAdjustedHistory(history, options.symbol);
  const series = cadenceIssue
    ? history.map((point) => ({ date: point.date, values: Object.fromEntries(windows.map((window) => [window, null])) }))
    : rollingRealizedVolatility(returns.points, { windows, estimator, instrument });
  const cone = volatilityCone(cadenceIssue ? [] : returns.points, { windows: coneWindows, estimator, lookbackYears, instrument });
  const visible = history.filter((point) => point.date.getTime() > cutoff);
  const visibleSeries = series.filter((point) => point.date.getTime() > cutoff);
  if (history.length > 0 && history[0]!.date.getTime() > cutoff) shortLookback = true;
  for (const window of history.length > 0 && !cadenceIssue ? coneWindows : []) {
    const result = realizedVolatilityResult(returns.points, window, estimator, instrument);
    if (result.reason === "insufficient-history") shortWindows.push(window);
    else if (result.reason) warnings.push(`HV${window} unavailable: ${result.reason.replaceAll("-", " ")}`);
  }
  const priorWarmup = history.filter((point) => point.date.getTime() <= cutoff).length;
  const requiredWarmup = estimator === "close-to-close" || estimator === "yang-zhang" ? 260 : 259;
  if (history.length > 0 && !cadenceIssue && priorWarmup < requiredWarmup) {
    shortWarmup = true;
  } else if (!cadenceIssue && cone.some((row) => row.sampleSize < visible.length)) {
    warnings.push("Unavailable historical estimates reduce volatility-cone sample coverage");
  }
  const first = history[0]?.date.toISOString().slice(0, 10);
  // Where the history starts, never read as the listing date: a source's first bar is not proof of when it listed.
  const historyNote = !first || (!shortLookback && !shortWarmup && !shortWindows.length) ? null
    : `History starts ${first}: ${history.length} daily bars so far; ${shortWindows.length
      ? `${windowsText(shortWindows)} need${shortWindows.length === 1 ? "s" : ""} more`
      : "the long windows' cone covers part of the lookback"}`;
  return { symbol: options.symbol.trim().toUpperCase(), estimator, lookbackYears, windows,
    returnHistory: returns.points,
    history: visible, series: visibleSeries, cone, asOf, barsPerYear: barsPerYear(history.map((point) => point.date), instrument),
    warnings: [...new Set(warnings)], shortWindows, historyNote, formingNote, closeNote,
    rollNote: cadenceIssue ? null : returns.note,
    rollAdjustedFrom: cadenceIssue ? null : returns.adjustedFrom };
}

interface CurrentAtmIvReference {
  value: number;
  date: Date;
  label: string;
  daysToExpiry: number;
  expiration: number;
  source: string | null;
  stale: boolean;
  ivSource: "provider" | "recomputed";
  spot: number;
  spotAsOf: string | number | null;
  /** `"close-surface"` when stored close-surface ATM IV stands in; `"stored-close"` when stored EOD IV30 stands in. */
  basis?: "quotes" | "close-surface" | "stored-close";
  /** Session date (`YYYY-MM-DD`) of the stored close-surface or EOD IV30 fallback. */
  closeDate?: string;
  /** How the stored close IV30 was solved (`trade-close` or `quote-mid`). */
  method?: IvMethod;
}

export interface CurrentAtmIvSnapshot {
  reference: CurrentAtmIvReference | null;
  error: string | null;
  warnings: string[];
  /** The underlying has no option chain in the sources, so there is no IV to show and nothing failed. */
  noOptionChain?: boolean;
}

/** When an IV was observed, to the minute on the reader's clock (`2026-10-28 04:14 SGT`), in the pane and the report alike. */
export function atmIvObservedLabel(date: Date): string {
  return formatReaderTime(date.getTime());
}

/** A LEAPS ATM IV is not comparable with a 10 to 260 session realized cone. */
const MAX_CURRENT_ATM_IV_DAYS = 90;

/**
 * Use a listed expiry nearest 30 days, preserving its own observation date and tenor. Warnings and
 * failures are the chosen slice's and the surface's own, not those of expiries the reference does not use.
 */
export function projectCurrentAtmIv(surface: SurfaceSnapshot): CurrentAtmIvSnapshot {
  if (surface.catalogue.length === 0 && surface.failures.some((failure) => failure.expiration == null && failure.reasonCode === "NO_DATA")) {
    return { reference: null, error: null, warnings: [], noOptionChain: true };
  }
  const eligible = surface.expiries.filter((expiry) => expiry.years > 0 && expiry.years * 365 <= MAX_CURRENT_ATM_IV_DAYS);
  const usable = (expiry: SurfaceExpiry) => expiry.atmIV != null && Number.isFinite(expiry.atmIV) && expiry.atmIV > 0;
  const distance = (expiry: SurfaceExpiry) => Math.abs(expiry.years * 365 - 30);
  const warnings: string[] = [];
  const candidates = eligible.filter(usable);
  const fresh = candidates.filter((expiry) => !expiry.stale && !expiry.error);
  if (fresh.length < candidates.length) warnings.push("Stale or failed ATM IV slices excluded from the current reference");
  const dated = fresh.filter((expiry) => expiry.asOf != null && Number.isFinite(Date.parse(expiry.asOf)));
  if (dated.length < fresh.length) warnings.push("Some ATM IV observations have no valid source date");
  dated.sort((a, b) => distance(a) - distance(b) || a.expiration - b.expiration);
  const expiry = dated[0];
  if (!expiry) {
    const errors = [...new Set(surface.failures.map((failure) => failure.message))];
    return { reference: null, error: errors.join("; ") || "Current ATM IV unavailable from cleaned option quotes",
      warnings: [...new Set([...eligible.flatMap((entry) => entry.warnings), ...warnings])] };
  }
  const daysToExpiry = expiry.years * 365;
  if (eligible.some((entry) => !usable(entry) && distance(entry) < distance(expiry))) {
    warnings.push(`Expiries nearer 30 days have no usable ATM quotes; reference uses the ${Math.round(daysToExpiry)}d expiry`);
  }
  if (surface.spotAsOf == null) warnings.push("Underlying quote observation date unavailable");
  const errors = [...new Set(surface.failures.filter((failure) => failure.expiration == null).map((failure) => failure.message))];
  return { reference: {
    value: expiry.atmIV!, date: new Date(expiry.asOf!),
    label: `ATM IV ${Math.round(daysToExpiry)}d`,
    daysToExpiry, expiration: expiry.expiration, source: expiry.source, stale: expiry.stale,
    ivSource: surface.settings.ivSource, spot: surface.spot, spotAsOf: surface.spotAsOf ?? null,
  }, error: errors.join("; ") || null, warnings: [...new Set([...expiry.warnings, ...warnings])] };
}
