import { pairedHkListing } from "../../../../../api-client/hk-ccass";
import { issuerDepositaryPair, listingDepositaryPair, pairListingKey } from "../../../../../market-data/depositary-pair";
import { latestRegularSessionOpen, regularSessionCloseOn } from "../../../../../market-data/market/freshness";
import type { DataProvider, EarningsEvent } from "../../../../../types/data-provider";
import type { DepositaryPair, EarningsDateBasis, Quote } from "../../../../../types/financials";
import { mapWithConcurrency } from "../../../../../utils/concurrency";
import { canonicalExchange, isUsEquityExchange, parsePublicTickerKey } from "../../../../../utils/exchanges";
import { isCalendarDay } from "../../../../../utils/guards";
import { logFailure } from "../../../../../utils/log-failure";
import { fetchCatalysts } from "../../../filings/catalysts/client";
import { calendarEventOf, isLaterReport, listingDay, newYorkDay, resolveListingEvents, type ResolvedEarningsEvent } from "../../../shared/earnings-calendar";
import { hasPublishedEarnings } from "../../../shared/earnings-report";
import { boardKey, historyListing } from "../board-model";
import { fetchEarningsHistory } from "../client";

const SCHEDULE_VENUES = new Set(["HKEX", "NSE", "JPX", "SGX", "SSE", "SZSE"]);
const CONCURRENCY = 4;

async function listingQuote(provider: DataProvider, key: string) {
  const { symbol, exchange } = parsePublicTickerKey(key);
  return provider.getQuote(symbol, exchange ?? "").catch(logFailure("earnings", "Read listing and issuer failed", null));
}

/** A bare code can trade on several venues. Use the same listing as its quote. */
function quotedKey(key: string, quote: Quote | null): string {
  const venue = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  return !key.includes(":") && venue && !isUsEquityExchange(venue) ? boardKey(`${key}:${venue}`) : key;
}

export async function earningsKey(provider: DataProvider | null | undefined, symbol: string): Promise<string> {
  const key = boardKey(symbol);
  return provider && !key.includes(":") && /\d/.test(key) ? quotedKey(key, await listingQuote(provider, key)) : key;
}

interface ScheduledReport {
  date: string;
  basis: "board meeting" | "exchange";
}

async function scheduledReport(key: string, today: string): Promise<ScheduledReport | null> {
  const response = await fetchCatalysts({ symbol: key, type: "results", status: "scheduled", dateField: "effective", from: today });
  const dates = response.events.flatMap((event) => {
    const date = event.effectiveDate;
    if (event.status !== "scheduled" || event.type !== "results" || event.datePassed || event.supersededBy
      || !date || !isCalendarDay(date) || date < today || (event.datePrecision.effective && event.datePrecision.effective !== "day")
      || typeof event.metadata?.listing !== "string" || boardKey(event.metadata.listing) !== key) return [];
    const basis = /board meeting/i.test(String(event.metadata.dateBasis)) ? "board meeting" : "exchange";
    return [{ date, basis } as const];
  });
  return dates.sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
}

function dateOnly(symbol: string, name: string, date: string, dateBasis: EarningsDateBasis, confirmed: boolean): EarningsEvent {
  return {
    symbol, name, earningsDate: new Date(date), dateStatus: confirmed ? "confirmed" : "projected",
    dateBasis, isDateEstimate: !confirmed, timing: "", epsEstimate: null, epsActual: null,
    revenueEstimate: null, revenueActual: null, surprise: null,
  };
}

/** A receipt and its ordinary shares share the release, never a per-share forecast or a session label. */
function issuerDate(event: EarningsEvent, key: string, name: string, exchange: string): EarningsEvent {
  const time = event.releaseAt ? Date.parse(event.releaseAt) : event.earningsDate.getTime();
  const timed = Number.isFinite(time) && (!!event.releaseAt || time % 86_400_000 !== 0);
  const day = timed ? listingDay(exchange, time) : event.earningsDate.toISOString().slice(0, 10);
  const basis = event.dateBasis === "events" || event.dateBasis === "history" || event.dateBasis === "exchange"
    ? event.dateBasis : "issuer calendar";
  const result = dateOnly(key, name, day, basis, event.dateStatus === "confirmed" || event.isDateEstimate === false);
  if (timed) {
    const close = regularSessionCloseOn(exchange, day);
    const open = close && latestRegularSessionOpen(exchange, close);
    if (close && open) result.timing = time < open ? "BMO" : time >= close ? "AMC" : "";
    result.releaseAt = event.releaseAt;
  }
  return result;
}

function pairedKey(key: string, pair: DepositaryPair | null | undefined): string | undefined {
  if (!pair) return;
  const receipt = boardKey(pair.receipt);
  const ordinary = pair.ordinary.map((line) => boardKey(pairListingKey(line)));
  if (receipt === key) return ordinary[0];
  return ordinary.includes(key) ? receipt : undefined;
}

const dayOf = (event: EarningsEvent) => event.earningsDate.toISOString().slice(0, 10);
const upcoming = (event: EarningsEvent | null, today: string) => !!event && !hasPublishedEarnings(event) && dayOf(event) >= today;

interface Line {
  symbol: string;
  key: string;
  exchange: string;
  peer?: string;
  name: string;
  today: string;
}

function calendarChoice(line: Line, calendar: readonly EarningsEvent[], notices: Map<string, ScheduledReport | null>): EarningsEvent | null {
  const { key, peer, name, exchange, today } = line;
  const own = calendarEventOf(calendar, key);
  const other = peer ? calendarEventOf(calendar, peer) : null;
  let event: EarningsEvent | null = own && { ...own, dateBasis: "calendar" };
  if (event?.releaseAt && Number.isFinite(Date.parse(event.releaseAt))) {
    const local = issuerDate(event, key, name, exchange || "NYSE");
    event = { ...event, earningsDate: local.earningsDate, timing: local.timing };
  }
  const reported = event && hasPublishedEarnings(event) ? dayOf(event) : null;
  const noticeKey = notices.get(key) ? key : peer;
  const notice = noticeKey ? notices.get(noticeKey) : null;
  const shared = other && !hasPublishedEarnings(other) ? issuerDate(other, key, name, exchange || "NYSE") : null;
  if (noticeKey && notice && notice.date >= today && (!reported || isLaterReport(reported, notice.date))) {
    // Both candidates are in this listing's session. Match the instant on the venue that issued the notice.
    const venue = parsePublicTickerKey(noticeKey).exchange;
    const timed = [event, shared].find((candidate) => {
      const release = candidate?.releaseAt ? Date.parse(candidate.releaseAt) : NaN;
      return Number.isFinite(release) && listingDay(venue, release) === notice.date;
    });
    const confirmed = { dateStatus: "confirmed" as const, isDateEstimate: false, dateBasis: notice.basis };
    if (timed) {
      const figures = event && !reported && (dayOf(event) === notice.date || dayOf(event) === dayOf(timed)) ? event : timed;
      return { ...figures, ...confirmed, earningsDate: timed.earningsDate, timing: timed.timing, releaseAt: timed.releaseAt };
    }
    return event && !event.releaseAt && dayOf(event) === notice.date
      ? { ...event, ...confirmed }
      : dateOnly(key, name, notice.date, notice.basis, true);
  }
  if (shared && upcoming(shared, today) && (!reported || isLaterReport(reported, dayOf(shared)))) {
    const ownConfirmed = event?.dateStatus === "confirmed" || event?.isDateEstimate === false;
    if (event && dayOf(event) === dayOf(shared)) {
      // Share the instant while retaining the listing's own per-share figures.
      if (!event.releaseAt && shared.releaseAt) event = { ...event, releaseAt: shared.releaseAt, timing: shared.timing };
      if (!ownConfirmed && shared.dateStatus === "confirmed") {
        event = { ...event, dateStatus: "confirmed", isDateEstimate: false, dateBasis: shared.dateBasis };
      }
    } else if (!upcoming(event, today) || (!ownConfirmed && (shared.dateStatus === "confirmed" || exchange))) {
      // On conflicting estimates use the receipt calendar on both lines.
      event = shared;
    }
  }
  return event;
}

async function remainingDate(provider: DataProvider, line: Line): Promise<EarningsEvent | null> {
  const { key, today, name, exchange } = line;
  if (historyListing(key).ownAbroad) {
    const history = await fetchEarningsHistory(key).catch(logFailure("earnings", "Read listing report history failed", null));
    const next = history?.reports.filter((row) => row.date >= today && !hasPublishedEarnings(row))
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (next) return dateOnly(key, history?.name ?? name, next.date, next.dateStatus === "confirmed" ? "exchange" : "history", next.dateStatus === "confirmed");
  }
  const financials = await provider.getTickerFinancials(parsePublicTickerKey(key).symbol, exchange)
    .catch(logFailure("earnings", "Read next report from financials failed", null));
  const next = financials?.nextEarnings;
  if (next && isCalendarDay(next.date) && next.date >= today) {
    const event = dateOnly(key, financials?.quote?.name || name, next.date, "calendar", next.timingSource === "company");
    event.timing = next.timing === "amc" ? "AMC" : next.timing === "bmo" ? "BMO" : "";
    return event;
  }
  if (!exchange || line.peer || !provider.getEarningsCalendar) return null;
  let peer = pairedKey(key, listingDepositaryPair(financials));
  if (!peer && provider.getIssuerListings) {
    const directory = await provider.getIssuerListings(parsePublicTickerKey(key).symbol, exchange, { related: true })
      .catch(logFailure("earnings", "Read related listings failed", null));
    peer = pairedKey(key, issuerDepositaryPair(directory)?.pair);
  }
  if (!peer) return null;
  const events = await provider.getEarningsCalendar([peer]).catch(logFailure("earnings", "Read issuer report failed", []));
  const receipt = calendarEventOf(events, peer);
  if (!receipt || hasPublishedEarnings(receipt)) return null;
  const event = issuerDate(receipt, key, name, exchange);
  return upcoming(event, today) ? event : null;
}

/** Both calendars can be empty while only the paired listing has an upcoming announcement. */
async function pairedAnnouncement(provider: DataProvider, line: Line, now: number): Promise<EarningsEvent | null> {
  const key = line.peer;
  if (!key) return null;
  const { symbol, exchange = "" } = parsePublicTickerKey(key);
  const today = listingDay(exchange, now);
  const peer = { key, symbol, exchange, today, name: line.name, peer: line.key };
  const recorded = await resolveListingEvents(provider, [peer], [], today);
  const next = recorded.get(key) ?? await remainingDate(provider, peer);
  if (!next) return null;
  const event = issuerDate(next, line.key, line.name, line.exchange || "NYSE");
  return upcoming(event, line.today) ? event : null;
}

/** Resolve the same set of listing dates for the command, the board, history and research views. */
export async function readListingCalendar(
  provider: DataProvider,
  symbols: readonly string[],
  options: { includeReportedFiling?: boolean; schedule?: typeof scheduledReport; now?: number } = {},
): Promise<ResolvedEarningsEvent[]> {
  const now = options.now ?? Date.now();
  const lines = await mapWithConcurrency(symbols, CONCURRENCY, async (symbol) => {
    const typed = boardKey(symbol);
    const quote = typed.includes(":") || /\d/.test(typed) || pairedHkListing(typed) ? await listingQuote(provider, typed) : null;
    const key = quotedKey(typed, quote);
    const exchange = parsePublicTickerKey(key).exchange ?? "";
    const peer = pairedKey(key, listingDepositaryPair({ quote })) ?? pairedHkListing(key);
    return { symbol, key, exchange, peer, name: quote?.name || symbol, today: listingDay(exchange, now) };
  });
  const keys = [...new Set(lines.flatMap(({ key, peer }) => peer ? [key, peer] : [key]))];
  const schedules = keys.filter((key) => SCHEDULE_VENUES.has(parsePublicTickerKey(key).exchange ?? ""));
  let calendarError: unknown;
  const [calendar, notices] = await Promise.all([
    provider.getEarningsCalendar?.(keys).catch((error: unknown) => {
      calendarError = error;
      return [];
    }) ?? [],
    mapWithConcurrency(schedules, CONCURRENCY, async (key) => {
      const today = listingDay(parsePublicTickerKey(key).exchange, now);
      const notice = await (options.schedule ?? scheduledReport)(key, today)
        .catch(logFailure("earnings", "Read results schedule failed", null));
      return [key, notice] as const;
    }).then((entries) => new Map(entries)),
  ]);
  const events = lines.flatMap((line) => calendarChoice(line, calendar, notices) ?? []);
  const listings = lines.filter(({ key, exchange, today }) => {
    const event = calendarEventOf(events, key);
    return options.includeReportedFiling || exchange || !event || dayOf(event) < today;
  }).map(({ key, today, exchange }) => ({ key, symbol: parsePublicTickerKey(key).symbol, exchange, today }));
  const resolved = await resolveListingEvents(provider, listings, events, newYorkDay(now), options);
  const results = await mapWithConcurrency(lines, CONCURRENCY, async (line) => {
    const { key, symbol, today, exchange } = line;
    let event = resolved.get(key) ?? calendarEventOf(events, key);
    if (event && dayOf(event) < today && !hasPublishedEarnings(event)) event = null;
    if (!event || dayOf(event) < today) {
      const next = (!event || exchange ? await remainingDate(provider, line) : null)
        ?? (line.peer ? await pairedAnnouncement(provider, line, now) : null);
      if (next && (!event || isLaterReport(dayOf(event), dayOf(next)))) event = next;
    }
    if (!event) return null;
    const dateStatus = hasPublishedEarnings(event) ? "reported" as const : event.dateStatus ?? null;
    return { ...event, symbol, listingExchange: exchange || undefined, dateStatus };
  });
  const found = results.flatMap((event) => event ? [event] : []);
  if (!found.length && calendarError) throw calendarError;
  return found.sort((a, b) => a.earningsDate.getTime() - b.earningsDate.getTime());
}
