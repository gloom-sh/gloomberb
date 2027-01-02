import type { CloudDisclosureItem } from "../../../../api-client/disclosures";
import { barsPerYear } from "../../../../market-data/bars-per-year";
import { barSessionDay, isIntradayDailyBar, periodBaseDay, periodBaseIndex, PERIOD_BASE_MAX_GAP_DAYS } from "../../../../market-data/market/period-return";
import { priceBasisBreaks } from "../../../../market-data/market/split-price-basis";
import { realizedVolatilityCadenceIssue, realizedVolatilityResult, withoutPendingTailPlaceholders } from "../../../../market-data/realized-volatility";
import { isYieldIndexSymbol } from "../../../../tickers/index-roots";
import type { PricePoint } from "../../../../types/financials";
import type { TickerInstrumentKind } from "../../../../types/instrument";
import { isRoundTheClockCoin } from "../../../../utils/crypto-pair";
import { canonicalTickerKey, parseListingKey } from "../../../../utils/exchanges";
import { isCurrencyPairListing } from "../../../../utils/fx-market-hours";
import { maxDrawdown } from "../../../../utils/max-drawdown";
import { pricePointCloseCopied, pricePointIntegrity } from "../../../../utils/price-history-integrity";

export function diagnosticListing(key: string, savedExchange: string, kind: TickerInstrumentKind) {
  const { symbol, exchange = "" } = parseListingKey(key, savedExchange);
  // A direct command can arrive before the quote identifies a pair or index.
  const coin = kind === "crypto" || isRoundTheClockCoin(symbol, exchange);
  const currencyPair = kind === "currency" || isCurrencyPairListing(symbol, exchange);
  return {
    symbol, exchange, coin, currencyPair,
    company: kind === "equity" && !coin && !currencyPair && !symbol.startsWith("^"),
  };
}

export type DiagnosticListing = ReturnType<typeof diagnosticListing>;

/** The feed may answer with the venue's MIC. A bare symbol alone cannot establish the listing. */
export function listingReleases(items: CloudDisclosureItem[], listing: DiagnosticListing) {
  const key = canonicalTickerKey(listing.symbol, listing.exchange);
  return items.filter((item) => !item.routine && canonicalTickerKey(item.listingKey) === key)
    .toSorted((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)).slice(0, 3);
}

/** Compare completed daily observations only. A bad close breaks the series rather than turning
 * two sessions into one return. Price levels and moves in a yield are different units. */
export function diagnosticPrices(history: readonly PricePoint[], listing: DiagnosticListing, now = Date.now()) {
  if (isYieldIndexSymbol(listing.symbol)) return { issue: "Price returns are unavailable for a yield index." } as const;
  const venue = listing.exchange || (listing.coin ? "CCC" : undefined);
  const ordered = withoutPendingTailPlaceholders(history);
  if (realizedVolatilityCadenceIssue(ordered)) return { issue: "Daily closes are unavailable." } as const;
  while (ordered.length) {
    const last = ordered.at(-1)!;
    const time = new Date(last.date).getTime();
    if (!last.partial && time <= now && !isIntradayDailyBar(barSessionDay(time, venue), venue, now)) break;
    ordered.pop();
  }
  const bad = ordered.findLastIndex((point, index) => {
    const next = ordered[index + 1];
    if (next && new Date(next.date).getTime() - new Date(point.date).getTime() > PERIOD_BASE_MAX_GAP_DAYS * 86_400_000) return true;
    return point.partial || pricePointCloseCopied(point) || !Number.isFinite(point.close) || point.close <= 0 || !!pricePointIntegrity(point);
  });
  const points = ordered.slice(bad + 1);
  const closes = points.map((point) => ({ date: barSessionDay(new Date(point.date).getTime(), venue), close: point.close }));
  if (closes.some(({ date }, i) => i > 0 && date <= closes[i - 1]!.date)) return { issue: "Daily closes are unavailable." } as const;
  const worst = maxDrawdown(closes);
  if (!worst) return { issue: "At least two comparable daily closes are needed." } as const;
  if (priceBasisBreaks(closes, [], { includeUnrecorded: true }).length) {
    return { issue: "A large price jump makes the closes hard to compare. Check for a split or a change of units." } as const;
  }
  const dates = closes.map((point) => point.date);
  const latest = closes.at(-1)!;
  const change = (base: number) => latest.close / base - 1;
  const periodReturn = (period: "1W" | "1M" | "3M") => {
    const base = periodBaseIndex(dates, periodBaseDay(latest.date, period));
    return base < 0 ? null : change(closes[base]!.close);
  };
  const high = closes.reduce((peak, point) => point.close >= peak.close ? point : peak);
  const average = closes.length >= 50 ? closes.slice(-50).reduce((sum, point) => sum + point.close, 0) / 50 : null;
  const day = change(closes.at(-2)!.close);
  // 62 closes give 60 earlier moves and the latest one. Compare magnitudes, ignoring ties.
  const prior = closes.slice(-62, -1);
  const largerMoves = prior.length === 61 ? prior.filter(({ close }, index) =>
    index > 0 && Math.abs(close / prior[index - 1]!.close - 1) > Math.abs(day) + Number.EPSILON,
  ).length : null;
  const volatility = (bars: PricePoint[]) => realizedVolatilityResult(bars, 20, "close-to-close", listing).value;
  return {
    issue: null, closes, high, worst, offHigh: change(high.close),
    day, largerMoves, week: periodReturn("1W"), month: periodReturn("1M"), quarter: periodReturn("3M"),
    vsAverage: average === null ? null : change(average),
    volatility: volatility(points), previousVolatility: volatility(points.slice(0, -20)),
    annualization: barsPerYear(points.map((point) => point.date), listing),
    shortened: bad >= 0,
  };
}
