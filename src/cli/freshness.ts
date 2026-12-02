import type { Quote, TickerFinancials } from "../types/financials";
import type { HeadlessPaneFreshness, HeadlessPaneRow } from "../types/headless";
import { deriveHeadlessFreshness, type ReportFreshness } from "./pane-functions/freshness";
import { quoteObservation, REPORTED_DATA } from "../plugins/builtin/shared/report-freshness";
import { latestReportedPeriod } from "../utils/latest-financial-period";
import { quotesSourceName, type BrokerNameOf } from "../market-data/quotes/export-identity";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";

/**
 * The source, as-of and status line of a plain CLI command, derived exactly as
 * an `fn` report derives it: rows read like a headless report's rows (quote
 * `dataSource`, `delayMinutes`, `stale` flags, observation times, worst of
 * across rows) under what the command declares about them. Nothing to cite, no line.
 */
export function rowsFreshness(
  rows: readonly object[],
  declared?: HeadlessPaneFreshness,
  metadata?: Record<string, unknown>,
  now = Date.now(),
): ReportFreshness | undefined {
  if (rows.length === 0 && !metadata && !declared) return undefined;
  return deriveHeadlessFreshness(
    { shape: "rows", freshness: declared },
    { rows: rows as HeadlessPaneRow[], ...(metadata ? { metadata } : {}) },
    now,
  );
}

/**
 * Worst of across the quotes shown, dated by the newest, with their delay and
 * where their markets stand. Quotes that failed to load say nothing. Their
 * source is named as their pane footer names it: Gloom Cloud, an exchange
 * whose own trade prices a coin, a broker or plugin data provider by the name
 * `brokerName` gives its id, joined with `and`. A source with no name to give
 * leaves the source out, never Gloom Cloud by default. A listing counts once,
 * at its newest print: `shot PF` loads each holding's quote with its
 * financials and again as the page reads it, and read "4 of 20 stale" for ten
 * holdings.
 */
export function quotesFreshness(
  quotes: Iterable<Quote | null | undefined>,
  declared?: HeadlessPaneFreshness,
  now = Date.now(),
  brokerName?: BrokerNameOf,
): ReportFreshness | undefined {
  const shown = newestPerListing(quotes);
  const rows = shown.map((quote) => quoteObservation(quote, now));
  const declaresSource = declared?.source === null || !!declared?.source?.trim() || !!declared?.sources?.length;
  const source = declaresSource ? undefined : quotesSourceName(shown, brokerName) || null;
  return rows.length > 0 ? rowsFreshness(rows, source === undefined ? declared : { ...declared, source }, undefined, now) : undefined;
}

/**
 * Fundamentals: reported figures, not a feed. Dated by when the statistics
 * block was observed, with the newest statement period they run through
 * named in the status; stale only when the block says so.
 */
export function fundamentalsFreshness(financials: TickerFinancials, now = Date.now()): ReportFreshness {
  const fundamentals = financials.fundamentals;
  const period = latestReportedPeriod(financials);
  return rowsFreshness([], {
    ...REPORTED_DATA,
    basis: period ? `reported through ${period}` : REPORTED_DATA.basis,
    asOf: fundamentals?.fetchedAt ?? null,
  }, { stale: fundamentals?.stale === true }, now)!;
}

/**
 * Valuation: market cap, multiples and yields measured at the quote's regular
 * session price, beside the reported figures they divide. Dated by the quote,
 * as `quote` dates it (after the close, its trading day's close), with the
 * statement period the reported figures run through after the status. Stale
 * fundamentals were measured at some older price, so they date it as
 * `fundamentals` does; so does a missing quote.
 */
export function valuationFreshness(financials: TickerFinancials, now = Date.now()): ReportFreshness {
  const quote = financials.quote;
  if (!quote || financials.fundamentals?.stale === true) return fundamentalsFreshness(financials, now);
  const period = latestReportedPeriod(financials);
  return rowsFreshness([quoteObservation(quote, now)], period ? { note: `reported through ${period}` } : undefined, undefined, now)!;
}

/**
 * Each listing's newest quote (its symbol on its venue, however the symbol is spelled), in the order first seen. Of
 * two copies of one print, the stale one: a stale listing is never hidden behind a copy that does not say so.
 */
function newestPerListing(quotes: Iterable<Quote | null | undefined>): Quote[] {
  const newest = new Map<string, Quote>();
  for (const quote of quotes) {
    if (quote == null) continue;
    const listing = parsePublicTickerKey(quote.symbol ?? "");
    const key = `${listing.symbol}:${canonicalExchange(listing.exchange || quote.listingExchangeName || quote.exchangeName)}`;
    const held = newest.get(key);
    const newer = !held || !(held.lastUpdated >= quote.lastUpdated);
    if (newer || (held.lastUpdated === quote.lastUpdated && quote.stale === true && held.stale !== true)) newest.set(key, quote);
  }
  return [...newest.values()];
}
