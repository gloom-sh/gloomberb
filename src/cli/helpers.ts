import {
  formatCompact,
  formatCurrency,
  formatCurrencyCode,
  formatFixed,
  formatLevelPercent,
  formatNumber,
  formatPercentRaw,
  formatTradeSize,
} from "../utils/format";
import { getLanguage } from "../i18n";
import { formatMarketChangeWithCurrency, formatMarketPriceRange, formatMarketPriceWithCurrency, type MarketFormatOptions } from "../market-data/market/format";
import { changeBasisLabel, changeBasisNote, printPredatesChangeBasis, quoteChangeBasis } from "../market-data/market/change-basis";
import type { FuturesContractTermsPayload } from "../api-client/futures-curve";
import type { ActiveQuoteDisplay } from "../market-data/market/status";
import type { Quote } from "../types/financials";
import { cliStyles, colorBySign } from "../utils/cli-output";
import type { AppConfig } from "../types/config";
import type { Watchlist, TickerRecord } from "../types/ticker";
import { isFiniteNumber } from "../utils/guards";
import { formatReaderTime } from "../utils/utc-time";
import { findNamedCollection } from "../portfolio/collection-name";
import { watchlistFormulas } from "../portfolio/watchlist-formulas";
import { formatBasisPoints } from "../utils/basis-points";

/** A signed amount with its sign ($), or with `code` its code (+12.50 CAD) as a report for another base currency writes it. */
export function formatSignedCurrency(value: number, currency: string, code = false): string {
  const text = (code ? formatCurrencyCode : formatCurrency)(value, currency);
  return value > 0 ? `+${text}` : text;
}

/**
 * The Change line of `ticker` and of `quote`'s futures block: the regular
 * session's move and its percent, colored by sign, and what the move is
 * measured from, "-HK$0.10 (-1.05%) vs Fri 16 Oct close" (a future's from
 * its terms, "vs Fri 16 Oct settle"), with the venue's holidays since that
 * close on the line under it ("HKEX closed Mon 19 Oct, holiday").
 */
export function quoteChangeText(
  quote: Quote,
  session: Pick<ActiveQuoteDisplay, "price" | "change" | "changePercent">,
  options: MarketFormatOptions,
  terms?: Pick<FuturesContractTermsPayload, "settlement" | "spec"> | null,
  now = Date.now(),
): string {
  // A listing that no longer trades: its last close moves no more.
  if (quote.delisting) return "—";
  const basis = quoteChangeBasis(quote, { terms });
  // A print older than what its move is from (a coin's before 00:00 UTC) has no move as of now, as `quote` says.
  if (printPredatesChangeBasis(quote, basis, now)) return "—";
  if (options.yieldIndex && !isFiniteNumber(session.change)) return "—";
  const move = colorBySign(
    options.yieldIndex ? formatBasisPoints(session.change!, 1)
      : `${formatMarketChangeWithCurrency(session.change, quote.currency ?? "USD", options, session.price)} (${formatPercentRaw(session.changePercent)})`,
    session.change,
  );
  if (!basis) return move;
  const note = changeBasisNote(basis, now);
  return `${move} ${cliStyles.muted(changeBasisLabel(basis, now))}${note ? `\n${cliStyles.muted(note)}` : ""}`;
}

// Text-table cell formats. They leave missing values blank; CSV and JSON keep the raw numbers.

/** A percent rounded to two decimals, as CLI tables print it; null for non-finite values. */
export function roundedPercent(value: number | null | undefined): number | null {
  if (!isFiniteNumber(value)) return null;
  const rounded = Number(value.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** A change already in percent: 1.23 becomes +1.23%, colored by sign. */
export function formatChangePercentCell(value: unknown): string {
  return isFiniteNumber(value) ? colorBySign(formatPercentRaw(value), value) : "";
}

/** A fraction as a percent: 0.0797 becomes 7.97%. */
export function formatFractionPercentCell(value: unknown): string {
  return isFiniteNumber(value) ? formatLevelPercent(value) : "";
}

/** A count with thousands separators. */
export function formatCountCell(value: unknown): string {
  return isFiniteNumber(value) ? formatNumber(value, 0) : "";
}

/** A large amount in compact form: 4.96T, 128.9B. */
export function formatCompactCell(value: unknown): string {
  return isFiniteNumber(value) ? formatCompact(value, { locale: getLanguage() }) : "";
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** A byte count in the largest unit that keeps it at or above 1: 40590994 becomes 38.7 MB. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value === 0 ? 0 : value} B` : `${formatFixed(value, 1)} ${BYTE_UNITS[unit]}`;
}

/** A check or health status word, colored by outcome. */
export function formatStatusCell(value: unknown): string {
  const status = String(value ?? "");
  if (status === "ok" || status === "pass") return cliStyles.success(status);
  if (status === "warn" || status === "warning") return cliStyles.warning(status);
  if (status === "error" || status === "fail") return cliStyles.danger(status);
  return status;
}

/** Appended to a change message when `--dry-run` kept it from being saved. */
export function dryRunNote(dryRun: boolean): string {
  return dryRun ? cliStyles.muted(" (dry run, nothing saved)") : "";
}

/** Low and high of a range, both to one number of decimals (formatMarketPriceRange): £35.1000 - £35.4871 for pence
 * shown in pounds, not £35.10 - £35.4871, and a coin's at its price's decimals. */
export function formatPriceRange(
  low: number | undefined,
  high: number | undefined,
  currency: string,
  options: MarketFormatOptions,
  separator = " - ",
): string {
  if (low == null || high == null) {
    const format = (value: number | undefined) => value == null ? "—" : formatMarketPriceWithCurrency(value, currency, options);
    return `${format(low)}${separator}${format(high)}`;
  }
  return formatMarketPriceRange(low, high, options, currency).join(separator);
}

/** A timestamp in CLI text: UTC with the zone named, the same on every machine. */
export function formatTimestamp(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "—";
  return formatReaderTime(new Date(timestamp)) || "—";
}

export function formatBidAsk(
  bid: number | undefined,
  ask: number | undefined,
  bidSize: number | undefined,
  askSize: number | undefined,
  currency: string,
  options: MarketFormatOptions = {},
): string {
  if (bid == null && ask == null) return "—";
  // A zero size is the vendor's placeholder outside the session, not a quoted size.
  const side = (price: number | undefined, size: number | undefined) => price != null
    ? `${formatMarketPriceWithCurrency(price, currency, options)}${size ? ` x ${formatTradeSize(size)}` : ""}`
    : "—";
  return `${side(bid, bidSize)} / ${side(ask, askSize)}`;
}

export function formatWatchlistNames(config: AppConfig, watchlistIds: string[]): string[] {
  return watchlistIds
    .map((id) => config.watchlists.find((watchlist) => watchlist.id === id)?.name)
    .filter((name): name is string => !!name);
}

export function formatPortfolioNames(config: AppConfig, portfolioIds: string[]): string[] {
  return portfolioIds
    .map((id) => config.portfolios.find((portfolio) => portfolio.id === id)?.name)
    .filter((name): name is string => !!name);
}

export function countCollectionTickers(
  tickers: TickerRecord[],
  field: "portfolios" | "watchlists",
  id: string,
): number {
  return tickers.filter((ticker) => ticker.metadata[field].includes(id)).length;
}

/** A watchlist's rows: its tickers, and its ratios and spreads. */
export function countWatchlistRows(tickers: TickerRecord[], watchlist: Watchlist): number {
  return countCollectionTickers(tickers, "watchlists", watchlist.id) + Object.keys(watchlistFormulas(watchlist)).length;
}

export function findWatchlist(config: AppConfig, rawName: string): Watchlist | null {
  return findNamedCollection(config.watchlists, rawName);
}
