import { canonicalExchange, isUsListingExchange, usIndexPublisherMarket } from "../../utils/exchanges";
import {
  activeMiddayBreak,
  activeUsMarketSession,
  closingPriceTime,
  hasPublishedSessionCalendar,
  hasRegularCloseHour,
  isAlwaysOpenExchange,
  isRegularSessionTime,
  latestRegularSessionClose,
  latestRegularSessionOpen,
  nextRegularSessionOpen,
  sessionCalendarTimeZone,
} from "../../market-data/market/freshness";
import { futuresWeekendClosure } from "../../market-data/market/futures-week";
import { publishedGlobexPrintTradeDate } from "../../market-data/market/globex-day";
import { futuresListingVenue } from "../../utils/futures-generic";
import { cnFixedPriceSession, mainlandFeedPhase, shownSessionDay } from "../../market-data/market/venue-session";
import { currentFxClosureStart, isFxWeekClosePrint, nextFxWeekOpen } from "../../utils/fx-market-hours";
import { zonedDateKey } from "../../utils/zoned-date-time";
import type { ReportTime } from "../../utils/utc-time";
import type { QuoteIndexSession } from "../../types/financials";

/** Where the venues behind a quote report stand, as a report says it after the delay. */
type ReportMarketState = "open" | "lunch" | "pre-market" | "after-hours" | "closed";

export interface ReportMarket {
  state: ReportMarketState;
  /** After-hours orders match at the regular closing price. */
  fixedPrice?: true;
  fixedPriceOpensAt?: string;
  reopeningMarket?: string;
  /** While no venue is in its regular session: the earliest regular open or midday resumption, when its calendar is known. */
  reopensAt?: string;
  /** That open's date at its venue, so a Monday open in Sydney reads Monday. */
  reopensOn?: string;
  /** The venue's time zone, so the open reads on its own clock too (`09:00 SGT`). */
  reopensTimeZone?: string;
  /**
   * The reopen is the week's first trade (a futures venue's Sunday evening),
   * not a regular session's open: `reopens 22:00 UTC`, never a session's name.
   */
  firstTrade?: true;
}

/** One dated row of a quote report: the venue it trades on and the session its source reports. */
export interface SessionObservation {
  exchange: string;
  marketState?: string;
  stale?: true;
  time: ReportTime | null;
  /** The regular sessions an index quote carries, for a publisher the app has no calendar for. */
  calendar?: QuoteIndexSession;
  /** The row is at its venue's nominal price: that session's price, however old its last trade. */
  nominal?: true;
  settlement?: true;
  cnFixedPriceTrading?: true;
  optionsCloseOffsetMs?: number;
}

interface VenueSession {
  state: ReportMarketState | "always";
  fixedPrice?: true;
  fixedPriceOpensAt?: number;
  next?: { date: string; open: number; firstTrade?: true };
  /**
   * The latest regular session that has closed: its local date, open, and
   * when its closing price was set, where the venue's close hour is known.
   */
  last?: { date: string; open: number | null; close?: number; closingPrice?: number };
  timeZone?: string;
  /** The sessions are the quote's own, not a calendar of the venue. */
  quoted?: true;
}

const CLOSED_STATES = new Set(["CLOSED", "PREPRE", "POSTPOST"]);
const US_EXCHANGE_TIME_ZONE = "America/New_York";

/** Index feeds that pause with the venue whose day they follow: the Nikkei 225's OSAKA, the Hang Seng's HKSE. */
const INDEX_BREAK_VENUES: Readonly<Record<string, string>> = { OSAKA: "JPX", HKSE: "HKEX" };

/** The venue a row's sessions are read on. An index row marked at lunch is read on the venue that pauses. */
function observationVenue({ exchange, marketState }: SessionObservation): string {
  const venue = canonicalExchange(exchange);
  return (marketState === "LUNCH" && INDEX_BREAK_VENUES[venue]) || venue;
}

/**
 * A venue's session now, from its calendar (weekends and published holidays), or from the state its
 * source reports when the app has no calendar for it, such as an index publisher or a futures exchange (whose weekend gap it knows); an index quote that states none is placed on the sessions it carries.
 */
function venueSession(exchange: string, { marketState, stale, time, calendar, cnFixedPriceTrading, optionsCloseOffsetMs = 0 }: SessionObservation, now: number): VenueSession | null {
  if (isAlwaysOpenExchange(exchange)) return { state: "always" };
  // A midday break, by the calendar where the app lists the venue's hours. Bursa Malaysia and Jakarta list
  // only the break, with no holidays, so there only a print from today says the session is on.
  const pause = activeMiddayBreak(exchange, now);
  if (pause && (hasRegularCloseHour(exchange)
    || (time && !time.dateOnly && zonedDateKey(time.time, pause.timeZone) === zonedDateKey(now, pause.timeZone)))) {
    const { end, timeZone } = pause;
    return { state: "lunch", timeZone, next: { date: zonedDateKey(end, timeZone), open: end } };
  }
  // Spot FX trades its week, Sunday 17:00 to Friday 17:00 New York, by the clock as an exchange rate's line has it.
  if (exchange === FX_VENUE) {
    const reopens = nextFxWeekOpen(now);
    return reopens == null ? { state: "open" } : { state: "closed", timeZone: US_EXCHANGE_TIME_ZONE,
      next: { date: zonedDateKey(reopens, US_EXCHANGE_TIME_ZONE), open: reopens, firstTrade: true } };
  }
  const next = nextRegularSessionOpen(exchange, now) ?? undefined;
  const mainland = exchange === "SSE" || exchange === "SZSE";
  const timeZone = next?.timeZone ?? (mainland ? sessionCalendarTimeZone(exchange) : null);
  if (mainland && timeZone && !hasPublishedSessionCalendar(exchange, zonedDateKey(now, timeZone))) {
    const state = mainlandFeedPhase(exchange, now, marketState, time?.dateOnly ? undefined : time?.time, stale);
    return state ? { state, timeZone } : null;
  }
  if (timeZone) {
    const last = lastSessionOf(exchange, now);
    if (isRegularSessionTime(exchange, now)) return { state: "open", timeZone };
    if (exchange === "OPTIONS" && last?.close != null && optionsCloseOffsetMs > 0) {
      const close = last.close + optionsCloseOffsetMs;
      if (now < close) return { state: "open", timeZone };
      return { state: "closed", next, last: { ...last, close, closingPrice: close }, timeZone };
    }
    const fixed = cnFixedPriceTrading ? cnFixedPriceSession(exchange, last) : null;
    if (fixed && now < fixed.close) {
      if (now < fixed.open) return { state: "closed", fixedPriceOpensAt: fixed.open, next, last, timeZone };
      return { state: "after-hours", fixedPrice: true, last, timeZone };
    }
    if (next && isUsListingExchange(exchange)) {
      const today = zonedDateKey(now, timeZone);
      const session = activeUsMarketSession(now, exchange);
      if (session === "PRE" && next.date === today) return { state: "pre-market", next, last, timeZone };
      if (session === "POST" && last?.date === today) return { state: "after-hours", next, last, timeZone };
    }
    return { state: "closed", next, last, timeZone };
  }
  // A futures venue's weekend gap closes every contract, so it outranks the state a quote stamped before the Friday close.
  const weekend = futuresWeekendClosure(exchange, now);
  if (weekend) return { state: "closed", ...(weekend.reopensAt != null && weekend.reopensOn ? { timeZone: weekend.timeZone, next: { date: weekend.reopensOn, open: weekend.reopensAt, firstTrade: true as const } } : {}) };
  if (marketState === "REGULAR") return { state: "open" };
  const stated = marketState === "PRE" ? "pre-market" : marketState === "POST" ? "after-hours" : marketState && CLOSED_STATES.has(marketState) ? "closed" : null;
  if (!calendar) return stated ? { state: stated } : null;
  const state = stated ?? quotedState(calendar, now);
  return state ? { state, ...quotedSessions(calendar, now) } : null;
}

/** Where an index quote's own sessions put the market now, for a quote that states no session. */
function quotedState({ timeZone, current, regular }: QuoteIndexSession, now: number): ReportMarketState | null {
  if (now >= current.end) return "closed";
  if (now >= current.start) return "open";
  // A regular session still running is not today's: the sessions disagree, so say nothing.
  if (regular.some((window) => window.end > now)) return null;
  return zonedDateKey(now, timeZone) === zonedDateKey(current.start, timeZone) ? "pre-market" : "closed";
}

/**
 * An index publisher's sessions (SNP, DJI, NASDAQ GIDS) as its quote dates them, read like a venue's
 * calendar: the open still to come, and the latest regular session that has closed.
 */
function quotedSessions({ timeZone, current, regular }: QuoteIndexSession, now: number): Pick<VenueSession, "next" | "last" | "timeZone" | "quoted"> {
  const closed = [...regular, current].filter((window) => window.end <= now).sort((left, right) => right.end - left.end)[0];
  return {
    timeZone,
    quoted: true,
    ...(current.start > now ? { next: { date: zonedDateKey(current.start, timeZone), open: current.start } } : {}),
    ...(closed ? { last: { date: zonedDateKey(closed.start, timeZone), open: closed.start, closingPrice: closed.end } } : {}),
  };
}

/** The venue spot FX pairs trade on. It has no session calendar here; its week is in `fx-market-hours`. */
const FX_VENUE = "CCY";

/**
 * A venue's latest regular session that closed by `now`, from its calendar: its local date, open, and
 * when its closing price was set (closingPriceTime), where the calendar knows its close hour.
 */
function lastSessionOf(exchange: string, now: number): VenueSession["last"] {
  const latestClose = latestRegularSessionClose(exchange, now);
  if (!latestClose) return undefined;
  if ((exchange === "SSE" || exchange === "SZSE") && !hasPublishedSessionCalendar(exchange, latestClose.date)) return undefined;
  return {
    date: latestClose.date,
    close: latestClose.close,
    open: latestRegularSessionOpen(exchange, latestClose.close),
    ...(hasRegularCloseHour(exchange) ? { closingPrice: closingPriceTime(exchange, latestClose.close) } : {}),
  };
}

/** How long before its closing price is set a print still is the close: a closing print stamped as its auction ends. */
const CLOSING_PRINT_WINDOW_MS = 2 * 60_000;

/**
 * Where a print stands in its venue's latest closed session: from two minutes before its closing price
 * was set on (`close`), before that, or in neither (another day, before the open, no calendar).
 */
function printInLastSession(time: number, session: VenueSession): "close" | "before-close" | null {
  const last = session.last;
  if (!last || !session.timeZone) return null;
  if (last.open != null && time < last.open) return null;
  if (zonedDateKey(time, session.timeZone) !== last.date) return null;
  return last.closingPrice != null && time < last.closingPrice - CLOSING_PRINT_WINDOW_MS ? "before-close" : "close";
}

/**
 * A print from before its session's close, from any feed: the EGX 30's 12:14:55 UTC read at 12:39, the
 * venue closing 12:25, is its last print, not the close, and so is a share's last trade at 14:40 on a day that closed at 16:00.
 */
function isPreClosePrint(observation: SessionObservation, session: VenueSession): boolean {
  const time = observation.time;
  return !observation.nominal && !!time && !time.dateOnly && printInLastSession(time.time, session) === "before-close";
}

/**
 * The newest observation is its venue's latest close: the venue has not opened since, and the print is
 * from that session's day, after its open (an after-hours print of that day counts), and not from before its close (`isPreClosePrint`).
 */
function closeDateOf(observation: SessionObservation, session: VenueSession, now: number): string | null {
  const time = observation.time;
  if (!time || time.dateOnly) return null;
  if (futuresListingVenue("", observation.exchange)) return null;
  // FX closes once a week, Friday 17:00 New York time: a print in its last minute is that Friday's close.
  const weekClose = canonicalExchange(observation.exchange) === FX_VENUE ? currentFxClosureStart(now) : null;
  if (weekClose != null) {
    return isFxWeekClosePrint(time.time, weekClose) ? zonedDateKey(weekClose - 1, "America/New_York") : null;
  }
  if (session.last && session.timeZone) {
    const fixed = observation.cnFixedPriceTrading ? cnFixedPriceSession(canonicalExchange(observation.exchange), session.last) : null;
    if (fixed && time.time >= fixed.open && time.time <= fixed.close) return null;
    return printInLastSession(time.time, session) && !isPreClosePrint(observation, session) ? session.last.date : null;
  }
  if (["SSE", "SZSE"].includes(canonicalExchange(observation.exchange))) return null;
  // No calendar: the source says the session is over, and the print is dated in UTC.
  return session.state === "closed" && !session.last ? new Date(time.time).toISOString().slice(0, 10) : null;
}

/**
 * Whose trading day a close on this venue is: `US` for the US listing venues, which share one
 * calendar, `FX` for currency pairs, whose day turns in New York, the venue's code elsewhere.
 */
function closeMarketOf(exchange: string, session: VenueSession): string | null {
  if (exchange === FX_VENUE) return "FX";
  if (!session.last || !session.timeZone) return null;
  // An index publisher's name is no market: a session dated in New York is the US's, any other is a bare date.
  if (session.quoted) return session.timeZone === US_EXCHANGE_TIME_ZONE ? "US" : null;
  return exchange === "OPTIONS" || isUsListingExchange(exchange) || usIndexPublisherMarket(exchange) ? "US" : exchange;
}

/**
 * The market a venue's sessions belong to, as a report that mixes markets names it: `US` for the US
 * listing venues, which share one calendar (and an index publisher's sessions dated in New York), `FX` for currency pairs, the venue's code for any other the app has a calendar of (`LSE`).
 */
function sessionMarketOf(exchange: string, session: VenueSession): string | null {
  if (exchange === FX_VENUE) return "FX";
  if (session.quoted) return session.timeZone === US_EXCHANGE_TIME_ZONE ? "US" : null;
  if (!session.timeZone) return null;
  return exchange === "OPTIONS" || isUsListingExchange(exchange) ? "US" : exchange;
}

/** One market's session behind a report that mixes markets: its local date, and whether that session has closed. */
export interface VenueSessionDate {
  /** `US` for the US listing venues, which share one calendar, the venue's code elsewhere (`XETRA`, `EPA`). */
  market: string;
  /** The session's local date, `YYYY-MM-DD`. */
  date: string;
  /** The newest row on that market is its latest close. */
  close: boolean;
}

/**
 * Each market's session, for a report whose rows trade on more than one (a US line beside Xetra and
 * Paris ones): the newest row of each, dated in its venue's own day, in the order the markets first appear.
 */
export function reportVenueSessionDates(observations: readonly SessionObservation[], now: number): VenueSessionDate[] {
  const newestByMarket = new Map<string, { observation: SessionObservation & { time: ReportTime }; session: VenueSession }>();
  for (const observation of observations) {
    const exchange = observationVenue(observation);
    const time = observation.time;
    if (!exchange || !time) continue;
    const session = venueSession(exchange, observation, now);
    if (!session || session.state === "always") continue;
    // An index quoted under its publisher's feed (SNP, DJI) is the US market's, never named by the feed's code.
    const market = exchange === FX_VENUE ? "FX" : isUsListingExchange(exchange) || usIndexPublisherMarket(exchange) ? "US" : exchange;
    const current = newestByMarket.get(market);
    if (!current || time.time > current.observation.time.time) newestByMarket.set(market, { observation: { ...observation, time }, session });
  }
  if (newestByMarket.size < 2) return [];
  return [...newestByMarket].map(([market, { observation, session }]) => {
    // A venue in its session whose newest row is from an earlier day has not printed today: that row is its last close.
    const exchange = observationVenue(observation);
    const inSession = session.state === "open" || session.state === "lunch";
    const last = (inSession && session.timeZone ? lastSessionOf(exchange, now) : undefined) ?? session.last;
    const closeDate = closeDateOf(observation, { ...session, last }, now);
    const date = closeDate
      ?? (!observation.time.dateOnly && session.timeZone ? zonedDateKey(observation.time.time, session.timeZone) : new Date(observation.time.time).toISOString().slice(0, 10));
    return { market, date, close: closeDate != null };
  });
}

/** One market behind a report that mixes markets, and where it stands now (`reportVenueMarkets`). */
export interface VenueMarket extends ReportMarket {
  /** The market as `sessionMarketOf` names it: `US`, `FX`, or the venue's code (`LSE`). */
  market: string;
}

const MIN_NAMED_MARKETS = 2;

/**
 * Where each market behind a mixed report stands now, each with its own next open (`LSE` opens 08:00
 * UTC, `US` 13:30 UTC), in the order the markets first appear.
 */
export function reportVenueMarkets(observations: readonly SessionObservation[], now: number): VenueMarket[] {
  const markets = new Map<string, VenueSession>();
  for (const observation of observations) {
    const exchange = observationVenue(observation);
    if (!exchange) continue;
    const session = venueSession(exchange, observation, now);
    const market = session && session.state !== "always" ? sessionMarketOf(exchange, session) : null;
    if (!session || !market) return [];
    // A venue can have a fixed-price session even when some rows (such as an index) do not trade in it.
    if (!markets.has(market) || session.fixedPrice || session.fixedPriceOpensAt != null) markets.set(market, session);
  }
  if (markets.size < MIN_NAMED_MARKETS) return [];
  return [...markets].map(([market, session]) => ({
    market,
    state: session.state as ReportMarketState,
    ...(session.fixedPrice ? { fixedPrice: true as const } : {}),
    ...(session.fixedPriceOpensAt != null ? { fixedPriceOpensAt: new Date(session.fixedPriceOpensAt).toISOString() } : {}),
    ...(session.next && session.state !== "open" && session.state !== "after-hours" ? {
      reopensAt: new Date(session.next.open).toISOString(),
      reopensOn: session.next.date,
      ...(session.timeZone ? { reopensTimeZone: session.timeZone } : {}),
      ...(session.next.firstTrade ? { firstTrade: true as const } : {}),
    } : {}),
  }));
}

/**
 * Where the markets behind a quote report stand now, and whether the newest observation is a close,
 * and whose, or the last print of a session that closed after it (`lastPrint`: a feed that stopped before the close).
 */
export function reportMarketSession(
  observations: readonly SessionObservation[],
  now: number,
): { market: ReportMarket | null; closeDate: string | null; closeMarket: string | null; lastPrint?: true; tradeDate?: { date: string; time: number } } {
  const sessions = new Map<string, VenueSession & { exchange: string }>();
  let newest: { observation: SessionObservation; session: VenueSession; exchange: string } | null = null;
  for (const observation of observations) {
    const exchange = observationVenue(observation);
    if (!exchange) continue;
    const key = `${exchange}:${observation.marketState ?? ""}:${observation.cnFixedPriceTrading === true}:${observation.optionsCloseOffsetMs ?? 0}`;
    // Outside mainland coverage the source state depends on each row's timestamp and staleness.
    const mainland = exchange === "SSE" || exchange === "SZSE";
    const known = (mainland ? null : sessions.get(key)) ?? venueSession(exchange, observation, now);
    const session = known ? { ...known, exchange } : null;
    if (!session && mainland) {
      return { market: null, closeDate: null, closeMarket: null };
    }
    if (!session) continue;
    sessions.set(key, session);
    if (observation.time && (!newest || observation.time.time > (newest.observation.time?.time ?? -Infinity))) {
      newest = { observation, session, exchange };
    }
  }
  const states = new Set([...sessions.values()].map((session) => session.state));
  if (states.size !== 1 || states.has("always")) return { market: null, closeDate: null, closeMarket: null };
  const state = [...states][0] as ReportMarketState;
  const reopening = state === "closed" || state === "pre-market" || state === "lunch"
    ? [...sessions.values()].reduce<(VenueSession & { exchange: string }) | null>((first, session) => (
      session.next && (!first?.next || session.next.open < first.next.open) ? session : first
    ), null)
    : null;
  const reopen = reopening?.next ?? null;
  const differentReopens = reopen && [...sessions.values()].some((session) => session.next?.open !== reopen.open
    || session.next?.firstTrade !== reopen.firstTrade);
  const reopeningMarket = reopening && differentReopens
    ? sessionMarketOf(reopening.exchange, reopening) ?? reopening.exchange : null;
  // A fixed-price session does not move the regular close. Keep a close stamped at the bell
  // distinct from a later observation, even while the market is trading at that price.
  const fixedPrice = state === "after-hours" && [...sessions.values()].every((session) => session.fixedPrice);
  const fixedPriceOpensAt = [...sessions.values()].find((session) => session.fixedPriceOpensAt != null)?.fixedPriceOpensAt;
  const fixingClose = newest?.session.fixedPrice && newest.observation.time?.time === newest.session.last?.closingPrice;
  const closeDate = (state === "closed" || state === "pre-market" || fixingClose) && newest
    ? closeDateOf(newest.observation, newest.session, now) : null;
  const futuresTime = newest && !newest.observation.settlement && !newest.observation.time?.dateOnly
    && futuresListingVenue("", newest.exchange) ? newest.observation.time : null;
  const tradeDate = futuresTime && newest ? publishedGlobexPrintTradeDate(newest.exchange, futuresTime.time) : null;
  const lastPrint = !closeDate && (state === "closed" || state === "pre-market") && newest
    && (futuresTime || isPreClosePrint(newest.observation, newest.session));
  return {
    ...(lastPrint ? { lastPrint: true as const } : {}),
    ...(tradeDate && futuresTime && tradeDate !== new Date(futuresTime.time).toISOString().slice(0, 10)
      ? { tradeDate: { date: tradeDate, time: futuresTime.time } } : {}),
    market: {
      state,
      ...(fixedPrice ? { fixedPrice: true as const } : {}),
      ...(fixedPriceOpensAt != null ? { fixedPriceOpensAt: new Date(fixedPriceOpensAt).toISOString() } : {}),
      ...(reopen ? {
        reopensAt: new Date(reopen.open).toISOString(),
        reopensOn: reopen.date,
        ...(reopening?.timeZone ? { reopensTimeZone: reopening.timeZone } : {}),
        ...(reopen.firstTrade ? { firstTrade: true as const } : {}),
        ...(reopeningMarket ? { reopeningMarket } : {}),
      } : {}),
    },
    closeDate,
    closeMarket: closeDate && newest ? closeMarketOf(newest.exchange, newest.session) : null,
  };
}

/**
 * A declared session list's session (`sessionList`), once its market is
 * shut: the trading day the list taken at `at` shows (`shownSessionDay`, or
 * the day the list states), whose trading day that is, and where the market
 * stands now. Null while the market trades, or for a list taken during a
 * regular session.
 */
export function shownSessionList(
  list: { exchange: string; session?: string; part?: "pre-market" | "after-hours" },
  at: number,
  now: number,
): { closeDate: string; closeMarket: string; market: ReportMarket | null; part?: "pre-market" | "after-hours" } | null {
  const exchange = canonicalExchange(list.exchange);
  const shown = exchange ? shownSessionDay(exchange, at, now) : null;
  if (!shown) return null;
  const stated = list.session && /^\d{4}-\d{2}-\d{2}$/.test(list.session) && list.session <= shown ? list.session : null;
  return {
    closeDate: stated ?? shown,
    closeMarket: isUsListingExchange(exchange) ? "US" : exchange,
    market: reportMarketSession([{ exchange, time: null }], now).market,
    ...(list.part ? { part: list.part } : {}),
  };
}
