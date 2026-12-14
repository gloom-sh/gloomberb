import type { HeadlessPaneDefinition, HeadlessPaneContext } from "../../../../types/headless";
import type { TimeRange } from "../../../../time-series/range";
import { MISSING_VALUE, formatNumber, formatSignificant } from "../../../../utils/format";
import { resolveCurrencyUnit } from "../../../../utils/currency-units";
import { logFailure } from "../../../../utils/log-failure";
import { mixedSessionCloseNote } from "../../../../market-data/market/session-close-note";
import { resolveHeadlessInstrument, loadHeadlessSymbols } from "../../shared/headless-market-data";
import { buildCorrelationMatrix, buildCorrelationSeries, buildGeoCorrelationSeries, correlationRollNotes, pairKey, type CorrelationSeries } from "./matrix/model";
import { geoSeriesToken, loadGeoCorrelationHistory } from "./geo";
import { buildRelationshipAnalysis, DEFAULT_RELATIONSHIP_SECOND_SYMBOL } from "./relationship/model";
import { paneSchemas } from "./headless-schema";
import { CORRELATION_PRICE_RETURN_NOTE, CORRELATION_RETURN_BASIS, GEO_CORRELATION_CHANGE_BASIS, contradictoryBarsNote, correlationBarFreshness, loadCorrelationHistory, thinCorrelationNote } from "./history";
import { newestReportTime } from "../../../../utils/utc-time";
import { DAILY_CLOSES } from "../../shared/report-freshness";

/** Daily closes with the exchange the symbol trades on, which the session note needs. */
async function loadListedHistory(ctx: HeadlessPaneContext, key: string, range: TimeRange, alwaysQuote = false) {
  const { symbol, exchange } = await resolveHeadlessInstrument(ctx, key);
  const context = ctx.refresh ? { cacheMode: "refresh" as const } : undefined;
  const readQuote = async () => ctx.marketData.getQuote(symbol, exchange ?? "", context);
  const quoteOnFailure = logFailure("correlation", "Listing quote failed", null);
  const pendingQuote = alwaysQuote ? readQuote().catch(quoteOnFailure) : null;
  const points = await loadCorrelationHistory(ctx.marketData, symbol, exchange ?? "", range, context);
  const quote = await (pendingQuote ?? (points.at(-1)?.partial ? readQuote().catch(quoteOnFailure) : null));
  return { exchange: exchange || quote?.listingExchangeName || quote?.exchangeName || "", listingSymbol: symbol, points, quote, bars: points.length };
}

/**
 * The notes a pair's daily returns need, as `correlation` gives them: when its two closes are taken,
 * where they differ (an HKEX close against a coin's UTC day), once per distinct note.
 */
function sessionCloseNotes(pairs: ReadonlyArray<{ left: string; right: string; lastSharedDate: string | null }>, histories: ReadonlyMap<string, { listingSymbol: string; exchange: string }>): string[] {
  const notes = pairs.flatMap(({ left, right, lastSharedDate }) => {
    const leg = (key: string) => { const history = histories.get(key); return history ? { symbol: history.listingSymbol, exchange: history.exchange, label: key } : null; };
    const [a, b] = [leg(left), leg(right)];
    const note = a && b && lastSharedDate ? mixedSessionCloseNote(a, b, lastSharedDate) : null;
    return note ? [note] : [];
  });
  return [...new Set(notes)];
}

/** A ticker's daily closes, or a map series' daily values read straight from the Cloud client. */
async function loadCorrelationInput(ctx: HeadlessPaneContext, key: string, range: TimeRange, onHistory: (history: Awaited<ReturnType<typeof loadListedHistory>>) => void): Promise<CorrelationSeries> {
  const geo = geoSeriesToken(key);
  if (!geo) {
    const history = await loadListedHistory(ctx, key, range);
    onHistory(history);
    return buildCorrelationSeries(key, history.points);
  }
  const request = <T,>(path: string, init?: RequestInit) => ctx.apiClient.geo<T>(path, { ...init, signal: init?.signal ?? ctx.signal });
  return buildGeoCorrelationSeries(key, await loadGeoCorrelationHistory(request, geo, range, ctx.signal));
}

export const correlationHeadless: HeadlessPaneDefinition<"rows"> = {
  ...paneSchemas["correlation-pane"],
  shape: "rows",
  freshness: DAILY_CLOSES,
  describe: ({ symbols, options }) => `Correlation Matrix | Daily returns | ${options.rangePreset ?? "1Y"} | ${symbols.join(", ")}`,
  columns: [
    { key: "pair", header: "Pair", format: (_value, row) => `${row.left}/${row.right}` },
    { key: "correlation", header: "Correlation", align: "right", format: (value) => value == null ? MISSING_VALUE : formatNumber(Number(value), 3) },
    { key: "sampleSize", header: "Shared obs", align: "right" },
  ],
  async load({ symbols, options }, ctx) {
    const range = (options.rangePreset ?? "1Y") as TimeRange;
    const histories = new Map<string, Awaited<ReturnType<typeof loadListedHistory>>>();
    const loaded = await loadHeadlessSymbols(symbols, ctx, (symbol) => loadCorrelationInput(ctx, symbol, range, (history) => histories.set(symbol, history)));
    const bySymbol = new Map(loaded.entries.map(({ symbol, data }) => [symbol, data]));
    const matrix = buildCorrelationMatrix(symbols, bySymbol);
    const pairs = symbols.flatMap((left, index) => symbols.slice(index + 1).map((right) => {
      const result = matrix.results.get(pairKey(left, right));
      return { left, right, correlation: result?.correlation ?? null, sampleSize: result?.sampleSize ?? 0, lastSharedDate: result?.lastSharedDate ?? null };
    }));
    const rows = pairs.map(({ lastSharedDate: _date, ...row }) => row);
    const unavailableSymbols = symbols.filter((symbol) => bySymbol.get(symbol)?.status !== "ready");
    if (!unavailableSymbols.length && rows.every((row) => row.correlation == null)) unavailableSymbols.push(...symbols);
    const unavailablePairs = rows.filter((row) => row.correlation == null).map((row) => ({
      left: row.left, right: row.right, sampleSize: row.sampleSize,
      reason: row.sampleSize < 5 ? "Insufficient shared return observations" : "Zero return variance",
    }));
    // Dated by the newest return a pair uses, not the newest bar read: SPY through Friday and a coin's Saturday give a
    // pair through Friday. Only the listings of the pairs through that day say what its bars are.
    const asOf = newestReportTime(pairs.map(({ lastSharedDate }) => lastSharedDate));
    const legs = [...new Set(pairs.flatMap((row) => row.lastSharedDate && row.lastSharedDate === asOf ? [row.left, row.right] : []))]
      .flatMap((symbol) => { const history = histories.get(symbol); return history ? [{ symbol, ...history }] : []; });
    const rollNotes = correlationRollNotes(symbols, bySymbol);
    const errors = [
      ...loaded.errors,
      // Bars whose prices contradict each other are gaps, as history leaves them blank, and say so as `correlation` does.
      ...symbols.flatMap((symbol) => {
        const note = contradictoryBarsNote(symbol, bySymbol.get(symbol)?.integrity?.length ?? 0, histories.get(symbol)?.bars ?? 0);
        return note ? [note] : [];
      }),
      // A thin pair says which side is short of daily bars; a pair with enough returns and no value has no variance.
      ...rows.flatMap((row) => {
        const closes = (symbol: string) => ({ label: symbol, closes: bySymbol.get(symbol)?.prices.length ?? 0 });
        const thin = thinCorrelationNote(closes(row.left), closes(row.right), row.sampleSize, range);
        if (thin) return [`${row.left}/${row.right}: ${thin}.`];
        return row.correlation == null ? [`${row.left}/${row.right}: Zero return variance (${row.sampleSize} shared observations).`] : [];
      }),
    ];
    return {
      freshness: { asOf, ...correlationBarFreshness(legs, asOf) },
      rows, unavailableSymbols,
      ...(rows.every((row) => row.correlation == null) && errors.length > 0 ? { failed: true } : {}),
      notes: [CORRELATION_PRICE_RETURN_NOTE, ...sessionCloseNotes(pairs, histories), ...rollNotes],
      errors,
      metadata: {
        range,
        unavailablePairs,
        returnAlignment: CORRELATION_RETURN_BASIS,
        ...(symbols.some((symbol) => geoSeriesToken(symbol)) ? { mapSeriesChange: GEO_CORRELATION_CHANGE_BASIS } : {}),
        availability: symbols.map((symbol) => ({
          symbol, status: bySymbol.get(symbol)?.status ?? "error", observationCount: bySymbol.get(symbol)?.observationCount ?? 0,
          ...(bySymbol.get(symbol)?.integrity ? { integrity: bySymbol.get(symbol)!.integrity } : {}),
          firstDate: bySymbol.get(symbol)?.prices.at(0)?.dateKey ?? null,
          lastDate: bySymbol.get(symbol)?.prices.at(-1)?.dateKey ?? null,
        })),
      },
    };
  },
};

export const relationshipHeadless: HeadlessPaneDefinition<"series"> = {
  ...paneSchemas["relationship-graph-pane"],
  shape: "series",
  freshness: DAILY_CLOSES,
  describe: ({ symbols, options }) => `Relationship Graph | ${symbols[0]}/${symbols[1] ?? DEFAULT_RELATIONSHIP_SECOND_SYMBOL} | ${options.range ?? "1Y"}`,
  async load(args, ctx) {
    const symbols = [args.symbols[0]!, args.symbols[1] ?? DEFAULT_RELATIONSHIP_SECOND_SYMBOL];
    const range = (args.options.range ?? "1Y") as TimeRange;
    const correlationWindow = Number(args.options.correlationWindow ?? 120);
    const loaded = await loadHeadlessSymbols(symbols, ctx, (symbol) => loadListedHistory(ctx, symbol, range, true));
    const listings = new Map(loaded.entries.map(({ symbol, data }) => [symbol, data]));
    const histories = new Map(loaded.entries.map(({ symbol, data }) => [symbol, data.points]));
    const analysis = buildRelationshipAnalysis(histories.get(symbols[0]!) ?? [], histories.get(symbols[1]!) ?? [], correlationWindow,
      [symbols[0]!, symbols[1]!]);
    const [left, right] = symbols.map((symbol) => ({ symbol, ...listings.get(symbol) }));
    const sessionNote = listings.size === 2 ? mixedSessionCloseNote(left!, right!, analysis.aligned.at(-1)?.dateKey) : null;
    const leftCurrency = resolveCurrencyUnit(left?.quote?.currency).currency;
    const rightCurrency = resolveCurrencyUnit(right?.quote?.currency).currency;
    const ratioCurrency = leftCurrency && rightCurrency && leftCurrency !== rightCurrency
      ? `${leftCurrency}/${rightCurrency}` : null;
    const currencyNote = ratioCurrency
      ? `${symbols[0]}/${symbols[1]} price ratio mixes ${leftCurrency} and ${rightCurrency} (unconverted local closes); regression returns are in each listing's own currency.`
      : null;
    const notices = [sessionNote, currencyNote].filter((note): note is string => !!note);
    const unavailableSymbols = symbols.filter((symbol) => (histories.get(symbol) ?? []).filter((point) => (
      Number.isFinite(point.close) && point.close > 0 && Number.isFinite(new Date(point.date).getTime())
    )).length < 2);
    if (!unavailableSymbols.length && !analysis.returns.length) unavailableSymbols.push(...symbols);
    const correlations = new Map(analysis.correlationPoints.map(({ date, close }) => [date.getTime(), close]));
    const regression = `${symbols[0]} on ${symbols[1]}`;
    // Every exported row names the pair it is of and its daily bars.
    const pair = { symbol: `${symbols[0]}/${symbols[1]}`, interval: "1d" };
    return {
      symbols,
      series: [
        // The latest ratio reads as Statistics reads it, to four significant digits (1.123, 0.8904), not every float digit.
        { id: "ratio", label: ratioCurrency ? `${symbols[0]}/${symbols[1]} (${ratioCurrency})` : `${symbols[0]}/${symbols[1]}`, ...pair,
          unit: ratioCurrency ? `${ratioCurrency} ratio` : "ratio",
          points: analysis.ratioPoints.map(({ date, close }) => ({ date: date.toISOString(), value: close })) },
        { id: "correlation", label: `Rolling correlation (${correlationWindow})`, ...pair, unit: "correlation", textDecimals: 3, points: analysis.returns.slice(correlationWindow - 1).map(({ date }) => ({ date: date.toISOString(), value: correlations.get(date.getTime()) ?? null })) },
      ],
      stats: [
        { key: "latestRatio", label: ratioCurrency ? `Latest ratio (${ratioCurrency})` : "Latest ratio", value: analysis.latestRatio,
          formatted: analysis.latestRatio != null
            ? `${formatSignificant(analysis.latestRatio)}${ratioCurrency ? ` ${ratioCurrency}` : ""}`
            : MISSING_VALUE },
        { key: "latestCorrelation", label: `Rolling correlation (${correlationWindow})`, value: analysis.latestCorrelation, formatted: formatNumber(analysis.latestCorrelation ?? undefined, 3) },
        ...(["beta", "alpha", "rSquared"] as const).map((key) => ({
          // The first ticker's daily returns are regressed on the second's, so a beta says which way round it reads.
          key, label: { beta: `${regression}: beta (${range} daily)`, alpha: `${regression}: alpha`, rSquared: "R squared" }[key],
          value: analysis.stats?.[key] ?? null,
          // Alpha is the regression intercept on daily percent returns.
          formatted: key === "alpha" && analysis.stats ? `${formatNumber(analysis.stats.alpha, 3)}%` : formatNumber(analysis.stats?.[key], 3),
        })),
        { key: "returnCount", label: "Shared returns", value: analysis.stats?.sampleSize ?? analysis.returns.length },
      ],
      freshness: correlationBarFreshness(symbols.flatMap((symbol) => { const listing = listings.get(symbol); return listing ? [{ symbol, ...listing }] : []; }),
        analysis.aligned.at(-1)?.dateKey) ?? {},
      unavailableSymbols: [...new Set(unavailableSymbols)],
      errors: [...loaded.errors, ...(analysis.correlationUnavailableReason ? [analysis.correlationUnavailableReason] : [])],
      ...(analysis.rollNotes.length ? { notes: analysis.rollNotes } : {}),
      metadata: {
        left: symbols[0], right: symbols[1], range, correlationWindow,
        ...(leftCurrency ? { leftCurrency } : {}),
        ...(rightCurrency ? { rightCurrency } : {}),
        returnAlignment: CORRELATION_RETURN_BASIS,
        ...(notices.length ? { notices } : {}),
        firstDate: analysis.aligned.at(0)?.dateKey ?? null,
        lastDate: analysis.aligned.at(-1)?.dateKey ?? null,
        ...(analysis.integrity ? { integrity: analysis.integrity } : {}),
        latestRatio: analysis.latestRatio, latestCorrelation: analysis.latestCorrelation,
        regression: analysis.stats && { dependent: symbols[0], independent: symbols[1], ...analysis.stats }, alignedPriceCount: analysis.aligned.length, returnCount: analysis.returns.length,
      },
    };
  },
};
