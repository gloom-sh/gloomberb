import type { PricePoint, Quote } from "../types/financials";
import type { HistorySession } from "../types/price-history";
import { hasLikelyQuoteUnitMismatch } from "../utils/currency-units";
import { pricePointIntegrity, pricePointOpenWithheld } from "../utils/price-history-integrity";
import { latestRegularSessionClose } from "../market-data/market/freshness";
import { quoteTradingDay } from "../market-data/quotes/day-range";
import {
  calendarBarStart,
  intradayQuoteMembership,
  isCalendarResolution,
  isUsCashListing,
  keepsMultiSessionVolume,
  liveQuoteObservation,
  MIN_LIVE_QUOTE_TAIL_GAP_MS,
  onSameVenueDay,
  quoteBelongsToLatestBar,
  quoteSessionRange,
  startsCalendarPeriod,
  usAfterHoursSessionBell,
  withoutBarVolume,
  type CalendarPeriodVolumeCoverage,
} from "./chart-data";
import { CHART_RESOLUTION_STEP_MS, type ManualChartResolution } from "./resolution";
import { isFiniteNumber } from "../utils/guards";

const DAY_MS = 24 * 60 * 60_000;
const PRE_MARKET_STATES = new Set(["PRE", "PREPRE"]);
/** Bars formed without any history refresh stay bounded on a chart left open for weeks. */
const MAX_FORMED_BARS = 2_000;

export interface LiveBarOptions {
  now: number;
  resolution: ManualChartResolution;
  exchange?: string;
  assetCategory?: string;
  /** Start of the current uninterrupted live observation. */
  liveSince?: number;
  /** The history's declared bar contract and acquisition time, when its source provides one. */
  session?: Pick<HistorySession, "timestampConvention" | "observedAt">;
  /** Explicit daily coverage verified for the newest weekly/monthly bar, kept apart from fetch time. */
  volumeCoverage?: CalendarPeriodVolumeCoverage;
  /** The history includes pre-market and after-hours bars, so quotes then form bars too. */
  extendedHours?: boolean;
}

interface FormedBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Cumulative session volume before the bar's first observation, when known. */
  volumeStart: number | null;
  /** Cumulative session volume when the next bar opened. */
  volumeEnd: number | null;
  afterHoursStart?: number;
  bellBoundary?: { beforeVolume: number | null; extendedVolumeKnown: boolean };
  point: PricePoint | null;
}

interface HistoryAnchor {
  /** Identity of the loaded version of the history's newest bar. */
  key: string;
  time: number;
  /** The session's open, from a quote whose session is the whole bar (quoteSessionRange). */
  open: number | null;
  /** Live extremes and close observed while this bar is still forming. */
  high: number | null;
  low: number | null;
  close: number | null;
  /** Cumulative volume when this version of the bar was loaded (or verified session baseline). */
  volumeBase: number | null;
  /** Verified `coveredThrough` session volume already inside the anchor, when bound by coverage. */
  includedSessionVolume: number | null;
  /** Cumulative volume when the next bar opened. */
  volumeEnd: number | null;
  /** True when a weekly/monthly anchor was live-updated without verified volume coverage through that session. */
  volumeWithheld: boolean;
  point: { source: PricePoint; version: number; value: PricePoint } | null;
}

function pointTime(point: Pick<PricePoint, "date">): number {
  const date = point.date as Date | string | number;
  return date instanceof Date ? date.getTime() : new Date(date).getTime();
}

function anchorKey(
  point: PricePoint,
  time: number,
  observedAt?: number,
  volumeCoverage?: CalendarPeriodVolumeCoverage,
): string {
  return `${time}|${point.open}|${point.high}|${point.low}|${point.close}|${point.volume}|${observedAt ?? ""}|${volumeCoverage?.periodStart ?? ""}|${volumeCoverage?.coveredThrough ?? ""}|${volumeCoverage?.includedSessionVolume ?? ""}`;
}

function foldIntoBar(bar: PricePoint, observation: PricePoint): PricePoint {
  // A withheld open (pricePointOpenWithheld) sets no range of the bar a print folds into.
  const open = isFiniteNumber(bar.open) && !pricePointOpenWithheld(bar) ? bar.open : bar.close;
  const extremes = pricePointIntegrity(observation) ? [] : [observation.high, observation.low];
  const prices = [bar.high, bar.low, open, bar.close, observation.close, ...extremes].filter(isFiniteNumber);
  const volume = isFiniteNumber(bar.volume) || isFiniteNumber(observation.volume)
    ? (isFiniteNumber(bar.volume) ? bar.volume : 0) + (isFiniteNumber(observation.volume) ? observation.volume : 0)
    : undefined;
  return {
    ...bar,
    open,
    high: Math.max(...prices),
    low: Math.min(...prices),
    close: observation.close,
    ...(volume === undefined ? {} : { volume }),
  };
}

/**
 * Some sources end an intraday history with the latest trade stamped at its
 * own time, or at the session close, instead of at a bar open. It belongs to
 * the bar containing it. Kept as a point of its own, it would move the grid
 * every later bar is placed on.
 */
function foldFinalObservation(
  history: PricePoint[],
  stepMs: number,
  session?: Pick<HistorySession, "timestampConvention">,
  extendedCashVenue?: string,
): PricePoint[] {
  const last = history.at(-1);
  const previous = history.at(-2);
  if (!last || !previous || !isFiniteNumber(last.close) || !isFiniteNumber(previous.close) || pricePointIntegrity(previous)) return history;
  if (last.sessionClose || previous.sessionClose) return history;
  const previousTime = pointTime(previous);
  const lastTime = pointTime(last);
  const gap = lastTime - previousTime;
  if (!(gap > 0)) return history;
  const declared = session?.timestampConvention === "bar-open-with-final-observation";
  if (!declared && extendedCashVenue && gap < stepMs && latestRegularSessionClose(extendedCashVenue, lastTime)?.close === lastTime) return history;
  let barTime: number;
  if (gap % stepMs !== 0) {
    if (!declared) {
      // Without a declaration, only a point inside a bar that itself sits on
      // its predecessor's grid. A partial opening bar is not an observation.
      const before = history.at(-3);
      if (gap >= stepMs || !before || (previousTime - pointTime(before)) % stepMs !== 0) return history;
    }
    barTime = previousTime + Math.floor(gap / stepMs) * stepMs;
  } else if (declared) {
    // A declared observation on the grid is the closing print, which ends the previous bar.
    barTime = pointTime(last) - stepMs;
  } else {
    return history;
  }
  return barTime === previousTime
    ? [...history.slice(0, -2), foldIntoBar(previous, last)]
    : [...history.slice(0, -1), { ...last, date: new Date(barTime) }];
}

/**
 * Folds streamed quotes into the forming bar of one price history. Unlike a
 * single quote appended to the loaded bars, it remembers every observed price
 * of the forming bar (its high and low), opens a new bar at each boundary, and
 * derives bar volume from the change in the quote's cumulative session volume.
 * Loaded provider bars stay authoritative: once a refresh covers a formed bar,
 * the provider's version replaces it.
 */
export class LiveBarAccumulator {
  private anchor: HistoryAnchor | null = null;
  private bars: FormedBar[] = [];
  private lastQuote: Quote | undefined;
  private lastTime = Number.NEGATIVE_INFINITY;
  private lastVolumeTime = Number.NEGATIVE_INFINITY;
  private lastMembershipTime = Number.NEGATIVE_INFINITY;
  private lastReplayedBell = Number.NEGATIVE_INFINITY;
  private lastPrice = Number.NaN;
  /** The last observation was a pre-market quote, whose count is still the previous session's. */
  private lastPreMarket = false;
  private cumulative: number | null = null;
  private version = 0;
  private gapPending = false;
  private folded: { source: PricePoint[]; key: string; value: PricePoint[] } | null = null;
  private reported: { source: PricePoint[]; value: boolean } | null = null;

  apply(history: PricePoint[], quote: Quote | null | undefined, options: LiveBarOptions, bellPair?: readonly [Quote, Quote]): PricePoint[] {
    const exchange = options.exchange || quote?.listingExchangeName || quote?.exchangeName;
    const extendedCashVenue = options.extendedHours && !quote?.symbol.startsWith("^") && isUsCashListing(exchange, quote?.instrumentType || options.assetCategory)
      ? exchange : undefined;
    const bars = this.onGrid(history, options, extendedCashVenue);
    const latest = bars.at(-1);
    if (!latest) return bars;
    const latestTime = pointTime(latest);
    if (!Number.isFinite(latestTime)) return bars;
    this.syncAnchor(latest, latestTime, options, exchange, quote);
    if (bellPair && extendedCashVenue && !quote?.stale && !isCalendarResolution(options.resolution)
      && bellPair[0].lastUpdated > this.lastReplayedBell
      && bellPair[0].lastUpdated === usAfterHoursSessionBell(options.now, extendedCashVenue)) {
      this.lastReplayedBell = bellPair[0].lastUpdated;
      for (const print of bellPair) this.observe(latest, print, options, exchange);
    }
    if (quote) this.observe(latest, quote, options, exchange);
    return this.project(bars, latest);
  }

  /** The history with any trailing observation folded into its bar, computed once per loaded history. */
  private onGrid(history: PricePoint[], options: LiveBarOptions, extendedCashVenue?: string): PricePoint[] {
    if (isCalendarResolution(options.resolution)) return history;
    const key = `${options.resolution}|${options.session?.timestampConvention ?? ""}|${extendedCashVenue ?? ""}`;
    if (this.folded?.source === history && this.folded.key === key) return this.folded.value;
    const value = foldFinalObservation(history, CHART_RESOLUTION_STEP_MS[options.resolution], options.session, extendedCashVenue);
    this.folded = { source: history, key, value };
    return value;
  }

  /** True once after a quote could not extend the tail across missing history. */
  takeReconcileRequest(): boolean {
    const requested = this.gapPending;
    this.gapPending = false;
    return requested;
  }

  private inBar(time: number, barTime: number, options: LiveBarOptions, exchange?: string): boolean {
    const { resolution } = options;
    if (!isCalendarResolution(resolution)) return time >= barTime && time - barTime < CHART_RESOLUTION_STEP_MS[resolution];
    // A calendar bar labelled with its own zone's date at UTC midnight starts
    // after `now` while that zone is ahead of UTC: London FX opens its day at
    // 23:00 UTC in summer. A quote shortly before such a bar is its live price.
    if (time < barTime) return barTime > options.now && barTime - time < DAY_MS;
    return quoteBelongsToLatestBar(barTime, time, resolution, exchange);
  }

  private sameBar(bar: FormedBar, anchorTime: number, resolution: ManualChartResolution, exchange?: string): boolean {
    if (isCalendarResolution(resolution)) {
      return calendarBarStart(bar.time, resolution, exchange) === calendarBarStart(anchorTime, resolution, exchange);
    }
    return bar.time >= anchorTime && bar.time - anchorTime < CHART_RESOLUTION_STEP_MS[resolution]
      && (bar.afterHoursStart === undefined || anchorTime >= bar.afterHoursStart);
  }

  private quoteOpensLaterPeriod(
    latest: PricePoint,
    latestTime: number,
    quote: Quote | null | undefined,
    options: LiveBarOptions,
    exchange?: string,
  ): boolean {
    if (!quote) return false;
    const { resolution } = options;
    if (resolution !== "1wk" && resolution !== "1mo") return false;
    const observation = liveQuoteObservation(quote, options.now, options.assetCategory, "regular");
    if (!observation) return false;
    const { time, price } = observation;
    if (time < this.lastTime) return false;
    const latestClose = this.anchor?.time === latestTime ? (this.anchor.close ?? latest.close) : latest.close;
    if (hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: latestClose }, { currency: quote.currency, price })) {
      return false;
    }
    const anchorPeriod = calendarBarStart(latestTime, resolution, exchange);
    const quotePeriod = calendarBarStart(time, resolution, exchange, false);
    if (!(quotePeriod > anchorPeriod)) return false;
    const declaredDay = quoteTradingDay(quote);
    return !declaredDay || calendarBarStart(Date.parse(`${declaredDay}T00:00:00Z`), resolution, exchange) > anchorPeriod;
  }

  private syncAnchor(
    latest: PricePoint,
    latestTime: number,
    options: LiveBarOptions,
    exchange?: string,
    quote?: Quote | null,
  ): void {
    const { resolution } = options;
    const observedAt = options.session?.observedAt;
    const key = anchorKey(latest, latestTime, observedAt, options.volumeCoverage);
    const multiSession = resolution === "1wk" || resolution === "1mo";
    const quoteInLaterPeriod = multiSession && this.quoteOpensLaterPeriod(latest, latestTime, quote, options, exchange);
    if (this.anchor?.key === key && !(quoteInLaterPeriod && this.anchor.volumeWithheld && !latest.partial)) return;
    const previous = this.anchor?.time === latestTime ? this.anchor : null;
    const formed = this.bars.find((bar) => this.sameBar(bar, latestTime, resolution, exchange));
    const later = this.bars.filter((bar) => bar.time > latestTime && !this.sameBar(bar, latestTime, resolution, exchange));
    // A newest bar that is still forming keeps what was watched live; a
    // completed one (including one whose incoming quote has already rolled into
    // a later weekly/monthly period) is the provider's final version.
    const forming = later.length === 0 && !quoteInLaterPeriod;
    const carried = forming ? previous ?? formed : null;
    const calendar = isCalendarResolution(resolution);
    const anchorPeriod = calendar ? calendarBarStart(latestTime, resolution, exchange) : "";
    const coverage = multiSession && options.volumeCoverage?.periodStart === anchorPeriod
      ? options.volumeCoverage : undefined;
    const includedSessionVolume = coverage && isFiniteNumber(coverage.includedSessionVolume) && coverage.includedSessionVolume >= 0
      ? coverage.includedSessionVolume : null;
    const anchorSessionDay = !calendar ? null
      : resolution === "1d" ? anchorPeriod
      : coverage ? coverage.coveredThrough
      : calendarBarStart(latestTime, "1d", exchange);
    const sameVolumeSession = !calendar || (
      Number.isFinite(this.lastVolumeTime)
      && calendarBarStart(this.lastVolumeTime, "1d", exchange, false) === anchorSessionDay
    );
    // If a forming weekly/monthly anchor carries live observations from a session past its
    // verified coverage, withhold volume even when the unchanged quote skips observe.
    // Once rolled into a new period, a settled prior bar keeps its provider total; an
    // already-withheld partial snapshot stays withheld until settled history arrives.
    let volumeWithheld = !forming && latest.partial === true && previous?.volumeWithheld === true;
    if (multiSession && carried?.close != null && Number.isFinite(this.lastTime)) {
      const carriedDay = calendarBarStart(this.lastTime, "1d", exchange, false);
      const carriedPeriod = calendarBarStart(Date.parse(`${carriedDay}T00:00:00Z`), resolution, exchange);
      if (carriedPeriod === anchorPeriod) {
        const covered = coverage
          ? carriedDay <= coverage.coveredThrough
          : startsCalendarPeriod(carriedDay, resolution, exchange);
        volumeWithheld = !covered;
      }
    }
    this.anchor = {
      key,
      time: latestTime,
      open: forming ? previous?.open ?? null : null,
      high: carried?.high ?? null,
      low: carried?.low ?? null,
      close: carried?.close ?? null,
      // When verified coverage binds the exact `coveredThrough` count already in the anchor,
      // pin the baseline to that count once the accumulator is on that session. Otherwise,
      // use the cumulative count observed since load time on the same session.
      volumeBase: !forming || volumeWithheld || !sameVolumeSession ? null
        : includedSessionVolume !== null ? includedSessionVolume
        : this.observedSince(observedAt, this.lastVolumeTime) ? this.cumulative : null,
      includedSessionVolume: !forming || volumeWithheld ? null : includedSessionVolume,
      volumeEnd: forming && !volumeWithheld ? null : this.cumulative,
      volumeWithheld,
      point: null,
    };
    this.bars = later;
    this.version += 1;
  }

  private observedSince(observedAt: number | undefined, time: number): boolean {
    return observedAt === undefined || time >= observedAt;
  }

  private shiftVolumes(shift: number, restarted = false): void {
    const shifted = (value: number | null) => value === null ? null : value - shift;
    for (const bar of this.bars) {
      bar.volumeStart = shifted(bar.volumeStart);
      bar.volumeEnd = shifted(bar.volumeEnd);
    }
    const anchor = this.anchor!;
    // An explicit verified session count is an absolute floor for its session; a same-day
    // out-of-order quote drop must not shift it below what is already included in the anchor.
    if (restarted || anchor.includedSessionVolume === null) {
      anchor.volumeBase = shifted(anchor.volumeBase);
    }
    anchor.volumeEnd = shifted(anchor.volumeEnd);
  }

  /** Stops the forming bar's volume from absorbing trades that do not belong to it. */
  private closeFormingVolume(previous: number | null): void {
    const forming = this.bars.at(-1);
    if (!forming) {
      this.anchor!.volumeEnd ??= previous ?? this.cumulative;
      return;
    }
    if (forming.volumeEnd !== null) return;
    forming.volumeEnd = previous ?? this.cumulative;
    forming.point = null;
  }

  private applyCashPrintAtBoundary(
    latest: PricePoint, extended: FormedBar, price: number, volume: number | null, membershipTime: number, options: LiveBarOptions, currency: string,
  ): void {
    const boundary = extended.bellBoundary;
    const cash = this.bars.at(-2) ?? this.anchor!;
    if (!boundary || !this.inBar(membershipTime, cash.time, options) || hasLikelyQuoteUnitMismatch(
      { currency, price: cash.close ?? latest.close }, { currency, price },
    )) return;
    cash.high = Math.max(cash.high ?? price, price);
    cash.low = Math.min(cash.low ?? price, price);
    cash.close = price;
    cash.point = null;
    if (volume !== null) {
      if (cash.volumeEnd !== null && boundary.beforeVolume !== null) {
        cash.volumeEnd += Math.max(0, volume - boundary.beforeVolume);
      }
      if (!boundary.extendedVolumeKnown) this.cumulative = volume;
      extended.volumeStart = Math.min(volume, this.cumulative ?? volume);
      extended.point = null;
    }
    delete extended.bellBoundary;
    this.version += 1;
  }

  private observe(latest: PricePoint, quote: Quote, options: LiveBarOptions, exchange?: string): void {
    if (quote === this.lastQuote) return;
    this.lastQuote = quote;
    const { resolution } = options;
    const calendar = isCalendarResolution(resolution);
    const membership = calendar ? { time: quote.lastUpdated } : intradayQuoteMembership(quote, exchange, options.extendedHours === true);
    if (!membership) return;
    const { time: membershipTime, afterHoursStart } = membership;
    // A daily or longer bar is the regular session's: after the close it holds at the close.
    const observation = liveQuoteObservation(quote, options.now, options.assetCategory,
      calendar ? "regular" : "latest", membershipTime);
    if (!observation) return;
    const { time, price } = observation;
    const volume = isFiniteNumber(quote.volume) && quote.volume >= 0 ? quote.volume : null;
    if (time < this.lastTime) return;
    if (time === this.lastTime && membershipTime === this.lastMembershipTime
      && price === this.lastPrice && (volume === null || volume === this.cumulative)) return;

    const anchor = this.anchor!;
    const forming = this.bars.at(-1);
    const latestBarTime = forming?.time ?? anchor.time;
    if (options.extendedHours && forming?.time === time && time === this.lastTime && membershipTime === time - 1) {
      this.applyCashPrintAtBoundary(latest, forming, price, volume, membershipTime, options, quote.currency);
      return;
    }
    if (!calendar && membershipTime < latestBarTime) return;
    const latestClose = forming?.close ?? anchor.close ?? latest.close;
    if (hasLikelyQuoteUnitMismatch(
      { currency: quote.currency, price: latestClose },
      { currency: quote.currency, price },
    )) return;

    // A daily or longer bar also takes the session's own range from the quote: what traded before this watch began.
    const range = calendar ? quoteSessionRange(quote, observation, resolution, exchange) : null;
    const preMarket = !!quote.marketState && PRE_MARKET_STATES.has(quote.marketState);
    const previousTime = this.lastTime;
    const cashArrivedFirst = previousTime === time && this.lastMembershipTime === time - 1;
    const crossesBell = afterHoursStart !== undefined && latestBarTime < afterHoursStart && onSameVenueDay(latestBarTime, afterHoursStart, exchange);
    const multiSession = resolution === "1wk" || resolution === "1mo";
    const observationDay = calendar ? calendarBarStart(time, "1d", exchange, false) : "";
    const newDay = calendar && Number.isFinite(previousTime)
      && observationDay !== calendarBarStart(previousTime, "1d", exchange, false);
    const newVolumeDay = calendar && Number.isFinite(this.lastVolumeTime)
      && observationDay !== calendarBarStart(this.lastVolumeTime, "1d", exchange, false);
    const observedAt = options.session?.observedAt;
    const beforeVolume = this.cumulative;
    let previous = beforeVolume;
    const updatingForming = !!forming && !crossesBell && this.inBar(membershipTime, forming.time, options, exchange);
    const updatingAnchor = !forming && !crossesBell && this.inBar(membershipTime, anchor.time, options, exchange);
    if (multiSession) {
      if (updatingForming && newDay) {
        // Across trading days inside a forming weekly/monthly bar, single-session quotes
        // cannot prove prior sessions' closing totals or detect skipped days.
        forming.volumeStart = null;
        forming.point = null;
      } else if (updatingAnchor) {
        const anchorPeriod = calendarBarStart(anchor.time, resolution, exchange);
        if (!keepsMultiSessionVolume(quote, time, resolution, exchange, options.volumeCoverage, anchorPeriod)) {
          anchor.volumeWithheld = true;
          anchor.includedSessionVolume = null;
          anchor.volumeEnd ??= previous;
        }
      }
    }
    const restarted = calendar && !preMarket && previous !== null
      && (this.lastPreMarket || newVolumeDay);
    if (volume !== null && previous !== null && (restarted || volume < previous)) {
      // A new regular session's count starts from zero even when its first observed
      // volume exceeds the prior session's last print. Any other drop re-anchors the
      // count lower; volume already attributed to bars stays and only later trades are added.
      const base = restarted ? 0 : volume;
      this.shiftVolumes(previous - base, restarted);
      previous = base;
    }
    if (volume !== null) {
      if (anchor.volumeBase === null && !anchor.volumeWithheld) {
        if (anchor.includedSessionVolume !== null) {
          anchor.volumeBase = anchor.includedSessionVolume;
        } else if (this.observedSince(observedAt, time)) {
          const previousSameDay = !calendar || (
            Number.isFinite(previousTime)
            && calendarBarStart(previousTime, "1d", exchange, false) === observationDay
          );
          anchor.volumeBase = previous !== null && previousSameDay && !restarted && this.observedSince(observedAt, previousTime)
            ? previous : volume;
        }
      }
      if (forming && forming.volumeEnd === null && volume !== this.cumulative) forming.point = null;
      this.cumulative = volume;
      this.lastVolumeTime = time;
    }
    this.lastTime = time;
    this.lastMembershipTime = membershipTime;
    this.lastPrice = price;
    this.lastPreMarket = preMarket;
    this.version += 1;

    if (updatingForming) {
      if (forming.bellBoundary && time === forming.time && volume !== null) forming.bellBoundary.extendedVolumeKnown = true;
      forming.high = Math.max(forming.high, price, range?.high ?? price);
      forming.low = Math.min(forming.low, price, range?.low ?? price);
      forming.close = price;
      forming.point = null;
      return;
    }
    if (updatingAnchor) {
      if (range?.open !== undefined) anchor.open = range.open;
      anchor.high = Math.max(anchor.high ?? price, price, range?.high ?? price);
      anchor.low = Math.min(anchor.low ?? price, price, range?.low ?? price);
      anchor.close = price;
      return;
    }
    if (membershipTime < latestBarTime) return;

    let barTime = time;
    if (calendar) {
      if (anchor.time % DAY_MS === 0) {
        // Keep the history's date labels so a new session lines up with its neighbours.
        barTime = Date.parse(`${calendarBarStart(time, resolution, exchange, false)}T00:00:00Z`);
        if (!(barTime > latestBarTime)) return;
      }
    } else {
      const step = CHART_RESOLUTION_STEP_MS[resolution];
      const watched = options.liveSince !== undefined && latestBarTime + step >= options.liveSince;
      if (!watched && membershipTime - latestBarTime > Math.max(MIN_LIVE_QUOTE_TAIL_GAP_MS, 3 * step)) {
        // Bars in between are missing, not quiet: ask for the recent history.
        this.gapPending = true;
        // On the bars' own day the quote is still the price, in a bar of its own after the missing ones
        // (onSameVenueDay); a later day's waits for that day's history.
        if (!onSameVenueDay(latestBarTime, time, exchange)) {
          this.closeFormingVolume(previous);
          return;
        }
      }
      const gridStart = crossesBell ? afterHoursStart : latestBarTime;
      barTime = gridStart + Math.floor((membershipTime - gridStart) / step) * step;
    }

    this.closeFormingVolume(previous);
    if (this.bars.length >= MAX_FORMED_BARS) this.bars.splice(0, this.bars.length - MAX_FORMED_BARS + 1);
    // A calendar bar's first quote reports its session's whole count so far
    // only when that session starts the bar's period (always for 1d; first
    // trading session of the week/month for 1wk/1mo) and is not pre-market.
    // Mid-week or mid-month without prior days' bars, leave volume unset so a
    // single day's count is never shown as the period's total.
    const declaredDay = quoteTradingDay(quote);
    const quoteDay = declaredDay ?? observationDay;
    const quoteDayInBar = !multiSession
      || ((!declaredDay || declaredDay === observationDay)
        && calendarBarStart(Date.parse(`${quoteDay}T00:00:00Z`), resolution, exchange) === calendarBarStart(barTime, resolution, exchange));
    const startsPeriod = !calendar || resolution === "1d"
      || (quoteDayInBar && startsCalendarPeriod(quoteDay, resolution, exchange));
    const sessionCount = calendar && previous === null && !preMarket && startsPeriod;
    const volumeStart = calendar && !startsPeriod
      ? null
      : calendar && preMarket
        ? volume
        : sessionCount
          ? 0
          : previous ?? volume;
    this.bars.push({
      time: barTime,
      open: range?.open ?? price,
      high: range?.high ?? price,
      low: range?.low ?? price,
      close: price,
      volumeStart,
      volumeEnd: null,
      ...(afterHoursStart !== undefined ? { afterHoursStart } : {}),
      ...(!cashArrivedFirst && afterHoursStart === time && barTime === time ? {
        bellBoundary: { beforeVolume, extendedVolumeKnown: volume !== null },
      } : {}),
      point: null,
    });
  }

  private anchorPoint(latest: PricePoint): PricePoint {
    const anchor = this.anchor!;
    if (anchor.point?.source === latest && anchor.point.version === this.version) return anchor.point.value;
    let value = latest;
    // An open alone outside the bar's range is withheld (pricePointOpenWithheld): a quote that names the whole session
    // says which field was wrong (GOGL's high, not its open), else the rest of the bar stands and the open sets no range.
    const openWithheld = pricePointOpenWithheld(latest);
    if (pricePointIntegrity(latest) || (openWithheld && anchor.open !== null && anchor.close !== null)) {
      // A later quote cannot establish which reported OHLC field was wrong, unless it names the bar's whole session:
      // its open, range, price and count are the bar (mergeQuoteIntoLatestBar).
      if (anchor.open !== null && anchor.close !== null) {
        const close = anchor.close;
        value = { ...latest, open: anchor.open, high: Math.max(anchor.high ?? close, anchor.open, close),
          low: Math.min(anchor.low ?? close, anchor.open, close), close,
          ...this.cumulative !== null && anchor.volumeEnd === null && !anchor.volumeWithheld && anchor.includedSessionVolume === null
            ? { volume: this.cumulative } : {} };
      }
    } else {
      let volume = latest.volume;
      const end = anchor.volumeEnd ?? this.cumulative;
      if (!anchor.volumeWithheld && isFiniteNumber(volume) && end !== null && anchor.volumeBase !== null) {
        volume += Math.max(0, end - anchor.volumeBase);
      }
      if (anchor.close !== null && latest.partial && (latest.open == null || latest.high == null || latest.low == null)) {
        value = { ...latest, close: anchor.close };
      } else if (anchor.close !== null) {
        const close = anchor.close;
        const open = isFiniteNumber(latest.open) ? latest.open : latest.close;
        const body = openWithheld ? latest.close : open;
        const high = isFiniteNumber(latest.high) ? latest.high : Math.max(body, latest.close);
        const low = isFiniteNumber(latest.low) ? latest.low : Math.min(body, latest.close);
        value = {
          ...latest,
          open,
          high: Math.max(high, body, latest.close, anchor.high ?? close, close),
          low: Math.min(low, body, latest.close, anchor.low ?? close, close),
          close,
          ...(volume !== latest.volume ? { volume } : {}),
        };
      } else if (volume !== latest.volume) {
        value = { ...latest, volume };
      }
    }
    if (anchor.volumeWithheld) {
      value = withoutBarVolume(value);
    }
    anchor.point = { source: latest, version: this.version, value };
    return value;
  }

  private barPoint(bar: FormedBar, volumeKnown: boolean, sourceHasPriceStatus: boolean): PricePoint {
    if (bar.point && (bar.point.quoteDerived === true) === sourceHasPriceStatus) return bar.point;
    const end = bar.volumeEnd ?? this.cumulative;
    const volume = volumeKnown && bar.volumeStart !== null && end !== null ? Math.max(0, end - bar.volumeStart) : 0;
    bar.point = {
      date: new Date(bar.time),
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      ...(sourceHasPriceStatus ? { quoteDerived: true } : {}),
      ...(volume > 0 ? { volume } : {}),
    };
    return bar.point;
  }

  private project(history: PricePoint[], latest: PricePoint): PricePoint[] {
    const merged = this.anchorPoint(latest);
    if (merged === latest && this.bars.length === 0) return history;
    const projected = history.slice();
    projected[projected.length - 1] = merged;
    const volumeKnown = isFiniteNumber(latest.volume) || this.reportsVolume(history);
    const sourceHasPriceStatus = !!(latest.priceVenue || latest.priceDelayMinutes);
    for (const bar of this.bars) projected.push(this.barPoint(bar, volumeKnown, sourceHasPriceStatus));
    return projected;
  }

  /**
   * Whether the history reports volume at all, read once per loaded history. A coin's feed leaves some bars without
   * volume, so the latest bar alone cannot say whether the live bars after it should carry the quote's.
   */
  private reportsVolume(history: PricePoint[]): boolean {
    if (this.reported?.source !== history) this.reported = { source: history, value: history.some((point) => isFiniteNumber(point.volume)) };
    return this.reported.value;
  }
}
