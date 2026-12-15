import { hkCcassCode } from "../../../../../api-client/hk-ccass";
import { listingDepositaryPair, pairListingKey } from "../../../../../market-data/depositary-pair";
import { latestRegularSessionOpen, regularSessionCloseOn } from "../../../../../market-data/market/freshness";
import type { DataProvider, EarningsEvent } from "../../../../../types/data-provider";
import type { EarningsDateBasis, Quote } from "../../../../../types/financials";
import { mapWithConcurrency } from "../../../../../utils/concurrency";
import { canonicalExchange, isUsEquityExchange, parsePublicTickerKey } from "../../../../../utils/exchanges";
import { isCalendarDay } from "../../../../../utils/guards";
import { logFailure } from "../../../../../utils/log-failure";
import { fetchCatalysts } from "../../../filings/catalysts/client";
import { calendarEventOf, listingDay, newYorkDay, resolveListingEvents } from "../../../shared/earnings-calendar";
import { boardKey, historyListing } from "../board-model";
import { fetchEarningsHistory } from "../client";

const SCHEDULE_VENUES = new Set(["HKEX", "NSE", "JPX", "SGX", "SSE", "SZSE"]);
const CONCURRENCY = 4;

/** A bare numeric code can trade on several venues. Use the same listing as its quote. */
export async function earningsKey(provider: DataProvider | null | undefined, symbol: string): Promise<string> {
  const key = boardKey(symbol);
  if (!provider || key.includes(":") || !/\d/.test(key)) return key;
  const quote = await provider.getQuote(key, "").catch(logFailure("earnings", "Read listing venue failed", null));
  const venue = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  return venue && !isUsEquityExchange(venue) ? boardKey(`${key}:${venue}`) : key;
}

interface ScheduledReport {
  date: string;
  basis: EarningsDateBasis;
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
  const result = dateOnly(key, name, day, "issuer calendar", event.dateStatus === "confirmed" || event.isDateEstimate === false);
  if (timed) {
    const close = regularSessionCloseOn(exchange, day);
    const open = close && latestRegularSessionOpen(exchange, close);
    if (close && open) result.timing = time < open ? "BMO" : time >= close ? "AMC" : "";
    result.releaseAt = event.releaseAt;
  }
  return result;
}

function pairedKey(key: string, quote: Quote | null): string | undefined {
  const pair = listingDepositaryPair({ quote });
  if (!pair) return;
  const receipt = boardKey(pair.receipt);
  const ordinary = pair.ordinary.map((line) => boardKey(pairListingKey(line)));
  if (receipt === key) return ordinary[0];
  return ordinary.includes(key) ? receipt : undefined;
}

const upcoming = (event: EarningsEvent | null, today: string) => event && event.epsActual == null
  && event.dateStatus !== "reported" && event.earningsDate.toISOString().slice(0, 10) >= today;

/** Resolve the same set of listing dates for the command, the board, history and research views. */
export async function readListingCalendar(
  provider: DataProvider,
  symbols: readonly string[],
  options: { includeReportedFiling?: boolean; schedule?: typeof scheduledReport; now?: number } = {},
): Promise<EarningsEvent[]> {
  const now = options.now ?? Date.now();
  const lines = await mapWithConcurrency(symbols, CONCURRENCY, async (symbol) => {
    const key = await earningsKey(provider, symbol);
    const parsed = parsePublicTickerKey(key);
    const exchange = parsed.exchange ?? "";
    const linked = !exchange && hkCcassCode(key)?.viaAdr;
    const quote = exchange || linked
      ? await provider.getQuote(parsed.symbol, exchange).catch(logFailure("earnings", "Read issuer listings failed", null)) : null;
    const peer = pairedKey(key, quote);
    return { symbol, key, exchange, peer, name: quote?.name || symbol, today: listingDay(exchange, now) };
  });
  const keys = [...new Set(lines.flatMap(({ key, peer }) => peer ? [key, peer] : [key]))];
  const schedules = keys.filter((key) => SCHEDULE_VENUES.has(parsePublicTickerKey(key).exchange ?? ""));
  const [calendar, notices] = await Promise.all([
    provider.getEarningsCalendar?.(keys) ?? [],
    mapWithConcurrency(schedules, CONCURRENCY, async (key) => {
      const today = listingDay(parsePublicTickerKey(key).exchange, now);
      const notice = await (options.schedule ?? scheduledReport)(key, today)
        .catch(logFailure("earnings", "Read results schedule failed", null));
      return [key, notice] as const;
    }).then((entries) => new Map(entries)),
  ]);
  const events = lines.flatMap(({ key, peer, name, exchange, today }) => {
    const own = calendarEventOf(calendar, key);
    const other = peer ? calendarEventOf(calendar, peer) : null;
    const shared = other && other.dateStatus !== "reported" && other.epsActual == null
      ? issuerDate(other, key, name, exchange || "NYSE") : null;
    const notice = notices.get(key) ?? (peer ? notices.get(peer) : null);
    let event: EarningsEvent | null = own && { ...own, dateBasis: "calendar" };
    if (shared && upcoming(shared, today) && (!upcoming(own, today)
      || (own?.isDateEstimate !== false && own?.dateStatus !== "confirmed"
        && (shared.dateStatus === "confirmed" || (!!exchange && shared.earningsDate.toISOString().slice(0, 10) !== own?.earningsDate.toISOString().slice(0, 10)))))) {
      event = shared;
    }
    if (notice && notice.date >= today && !(own && own.epsActual != null && own.earningsDate.toISOString().startsWith(notice.date))) {
      const confirmed = dateOnly(key, name, notice.date, notice.basis, true);
      event = event && event.earningsDate.toISOString().startsWith(notice.date)
        ? { ...event, dateStatus: "confirmed", isDateEstimate: false, dateBasis: notice.basis } : confirmed;
    }
    return event ? [event] : [];
  });
  const listings = lines.filter(({ key, exchange }) => options.includeReportedFiling || exchange || !calendarEventOf(events, key))
    .map(({ key, today, exchange }) => ({ key, symbol: parsePublicTickerKey(key).symbol, exchange, today }));
  const resolved = await resolveListingEvents(provider, listings, events, newYorkDay(now), options);
  const results = await mapWithConcurrency(lines, CONCURRENCY, async ({ key, symbol, today, exchange, name }) => {
    let event = resolved.get(key) ?? calendarEventOf(events, key);
    if (!upcoming(event, today) && historyListing(key).ownAbroad) {
      const history = await fetchEarningsHistory(key).catch(logFailure("earnings", "Read listing report history failed", null));
      const next = history?.reports.find((row) => row.date >= today && row.dateStatus !== "reported" && row.epsActual == null);
      if (next) event = dateOnly(key, history?.name ?? name, next.date, next.dateStatus === "confirmed" ? "exchange" : "history", next.dateStatus === "confirmed");
    }
    return event ? { ...event, symbol, listingExchange: exchange || undefined } : null;
  });
  return results.flatMap((event) => event ? [event] : []).sort((a, b) => a.earningsDate.getTime() - b.earningsDate.getTime());
}
