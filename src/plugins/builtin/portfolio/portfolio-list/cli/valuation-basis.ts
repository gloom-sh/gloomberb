import {
  valuationBasisLabel,
  type PortfolioValuationBasis,
} from "../../../../../portfolio/valuation-basis";
import { canonicalExchange, isUsListingExchange } from "../../../../../utils/exchanges";
import { formatReaderDayTime, formatUtcDayTime, parseReportTime } from "../../../../../utils/utc-time";
import { quoteFreshnessFields } from "../../../shared/report-freshness";
import {
  getCompletedRegularSessionDisplay,
} from "../../../../../market-data/market/status";
import type { Quote } from "../../../../../types/financials";
import type { ExportIdentity } from "../../../../../cli/export-source";
import { rowsFreshness } from "../../../../../cli/freshness";
import type { PortfolioPositionValue, PortfolioValuation } from "./valuation";

/**
 * What an exported book row is, with its own as-of from `asOfKey` (an ISO
 * time or epoch ms) where it has one: a book's rows are dated apart, and
 * Tencent's close at 08:08 UTC is no observation of New York's 21:00 UTC. A
 * row without one (cash, the total) keeps the closing lines' date.
 */
export function bookRowIdentity(asOfKey: string, unitOf?: (row: Record<string, unknown>) => string | null | undefined) {
  return (row: Record<string, unknown>): ExportIdentity => {
    const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
    const value = row[asOfKey];
    const asOf = typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : text(value);
    const unit = unitOf ? unitOf(row) ?? null : text(row.currency);
    return { symbolOrSeries: text(row.symbol), currencyOrUnit: unit, ...asOf ? { asOf } : {} };
  };
}

/**
 * The observations a portfolio's value is dated by, one per quote: when the
 * price it is valued at is from, with the quote's feed, delay and venue.
 */
export function valuationObservations(positions: readonly PortfolioPositionValue[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return positions.flatMap(({ ticker, quote, valuation }) => {
    if (!quote || seen.has(ticker.metadata.ticker)) return [];
    seen.add(ticker.metadata.ticker);
    return [{ ...quoteFreshnessFields(quote), valuationAsOf: valuation.valuationAsOf }];
  });
}

/**
 * How current a valued portfolio is: dated by the prices its value uses, the
 * regular close when it is valued there, and in exports by the oldest of them
 * too (`citeOldest`), so an audit file does not date an equity's Friday price
 * by the newest row. `note` names the basis where no header line does.
 */
export function portfolioValuationFreshness(
  valuation: Pick<PortfolioValuation, "positions" | "basis">,
  source: string,
  { note = false, now = Date.now() }: { note?: boolean; now?: number } = {},
) {
  const observations = valuationObservations(valuation.positions);
  if (observations.length === 0) return undefined;
  return rowsFreshness(observations, {
    source,
    observedKey: "valuationAsOf",
    citeOldest: true,
    // A book across markets names each one's session and open: an HKEX book holding one US fund is not dated by the US day alone.
    datesEachVenue: true,
    ...(note ? { note: `priced at ${valuationBasisText(valuation.basis, holdsFutures(valuation), marketsStillTrading(valuation))}` } : {}),
  }, undefined, now);
}

/** Whether a valued book holds a future, whose price at the close is its settlement. */
export function holdsFutures(valuation: Pick<PortfolioValuation, "positions">): boolean {
  return valuation.positions.some((entry) => entry.position && entry.futures);
}

/**
 * `Priced at the latest print, extended hours included`: the line under a
 * portfolio's title. At the close, a book with markets still trading names
 * them, and the markets at their close: `Priced at the regular
 * close: BIST at its close; US still trading, at the latest print`.
 */
export function valuationBasisLine(
  basis: PortfolioValuationBasis,
  futures: boolean,
  markets: { closed: string[]; trading: string[] } | null = null,
): string {
  return `Priced at ${valuationBasisText(basis, futures, markets)}`;
}

/** What a book is priced at, after "Priced at", with the markets still trading at the close (`marketsStillTrading`). */
export function valuationBasisText(
  basis: PortfolioValuationBasis,
  futures: boolean,
  markets: { closed: string[]; trading: string[] } | null = null,
): string {
  const label = valuationBasisLabel(basis, { futures });
  if (basis !== "regular-close" || !markets?.trading.length) return label;
  const closed = markets.closed.length ? `${joinWords(markets.closed)} at ${markets.closed.length === 1 ? "its" : "their"} close; ` : "";
  return `${label}: ${closed}${joinWords(markets.trading)} still trading, at the latest print`;
}

/** `US`, `US and BIST`, `US, LSE and BIST`. */
export function joinWords(words: readonly string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * The markets of a book's holdings, US listings as one, split into those
 * whose regular session is over, which the close values, and those still in
 * it, whose rows are at the latest print until their close; futures, at the
 * settle, and options, at their mark, are neither. In the order the rows
 * first name them.
 */
export function marketsStillTrading(valuation: Pick<PortfolioValuation, "positions">): { closed: string[]; trading: string[] } {
  const states = new Map<string, boolean>();
  for (const { quote, metrics, position, futures } of valuation.positions) {
    if (!position || !quote || futures || metrics?.valuesAtMark) continue;
    const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
    if (!exchange) continue;
    const market = isUsListingExchange(exchange) ? "US" : exchange;
    const trading = getCompletedRegularSessionDisplay(quote) == null && quote.marketState === "REGULAR";
    states.set(market, (states.get(market) ?? false) || trading);
  }
  const markets = [...states];
  return { closed: markets.filter(([, trading]) => !trading).map(([market]) => market), trading: markets.filter(([, trading]) => trading).map(([market]) => market) };
}

/** What a row's price is when it is not a print or a close: a future's settlement, or a venue's nominal price. */
export type PortfolioValuationPriceKind = "settle" | "nominal";

/** `quotePriceKind: "nominal"` for a quote at its venue's nominal price (Quote.nominalPrice); nothing for any other. */
export function quotePriceKindField(quote: Quote | null | undefined): { quotePriceKind?: "nominal" | "settle" } {
  // A future's settlement is no trade either: `quoteAsOf` is its settlement time.
  return quote?.nominalPrice ? { quotePriceKind: "nominal" } : quote?.futuresPriceKind === "settlement" ? { quotePriceKind: "settle" } : {};
}

/**
 * An As of cell: when the price a row's value uses is from (`valuationAsOf`),
 * on the reader's clock as its header says; a close dated only by its day says so, a
 * future's settlement names its session, and a nominal price the session it
 * is the venue's price for (`Fri 6 Nov nominal`).
 */
export function valuationTimeText(value: unknown, now = Date.now(), kind?: PortfolioValuationPriceKind): string {
  const time = parseReportTime(value);
  if (!time) return "—";
  return time.dateOnly ? `${formatUtcDayTime(time, now)} ${kind ?? "close"}` : formatReaderDayTime(time, now);
}
