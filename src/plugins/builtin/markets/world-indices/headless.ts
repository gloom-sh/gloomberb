import type { DataProvider } from "../../../../types/data-provider";
import type {
  HeadlessBundleResult,
  HeadlessPaneDefinition,
  HeadlessPaneLoadArgs,
} from "../../../../types/plugin";
import { MISSING_VALUE, formatNumber, formatPercentRaw } from "../../../../utils/format";
import { getQuoteSessionFields, marketStateLabel, type ExtendedSession, type QuoteSessionState } from "../../../../market-data/market/status";
import { extendedPriceColumn } from "../../shared/extended-print";
import type { Quote } from "../../../../types/financials";
import { DOLLAR_INDEX_SYMBOL } from "../../../../market-data/market/dollar-index-sessions";
import { quoteCalendarVenue } from "../../../../market-data/quotes/freshness";
import { indexLevelMarketState } from "../../../../market-data/market/index-level";
import { venueSessionNow, type VenueSessionPhase } from "../../../../market-data/market/venue-session";
import { loadWorldIndexQuotes, feedGapReason, type WorldIndexQuoteResult } from "./client";
import {
  getIndicesByRegion,
  REGION_LABELS,
  REGION_ORDER,
  WORLD_INDICES,
  type IndexEntry,
} from "./indices";
import { quoteFreshnessFields } from "../../shared/report-freshness";
import { worldIndexRowQuote } from "./model";
import { dollarIndexQuoteStatus } from "./dollar-index";
import { numCol, textCol } from "../../shared/headless-columns";
import { formatReaderTime } from "../../../../utils/utc-time";

/** A row for an index the feed does not carry has no figures to print; its last column says why. */
const isGap = (row: Record<string, unknown>) => row.unavailable === true;
const gapNum = (format: (value: number) => string) => (value: unknown, row: Record<string, unknown>) =>
  isGap(row) ? "" : value == null ? MISSING_VALUE : format(Number(value));

const COLUMNS = [
  textCol("shortName", "Index", undefined, { shrink: false }),
  textCol("name", "Name"),
  numCol("price", "Last", gapNum((n) => formatNumber(n, 2))),
  numCol("change", "Change", gapNum((n) => `${n >= 0 ? "+" : ""}${formatNumber(n, 2)}`)),
  numCol("changePercent", "Change %", gapNum(formatPercentRaw)),
  textCol("marketState", "Session", (value, row) => {
    if (isGap(row)) return "";
    const dollarIndex = row.symbol === DOLLAR_INDEX_SYMBOL && row.price != null;
    const state = typeof value === "string" && value ? value as QuoteSessionState : null;
    const session = state ? marketStateLabel(state) : dollarIndex ? "UNKNOWN" : MISSING_VALUE;
    if (row.stale !== true) return session;
    // A stale row says where its market stands, as the dollar index's does (OPEN · STALE), where anything says.
    return state || dollarIndex ? `${session} · STALE` : "STALE";
  }, { shrink: false }),
  textCol("lastUpdated", "Updated", (value, row) => {
    const time = value == null ? Number.NaN : Number(value);
    return Number.isFinite(time) ? `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC` : isGap(row) ? feedGapReason() : MISSING_VALUE;
  }, { shrink: false, textFormat: (value, row) => {
    // The text on the reader's clock; an export keeps UTC.
    const time = value == null ? Number.NaN : Number(value);
    return Number.isFinite(time) ? formatReaderTime(time) : isGap(row) ? feedGapReason() : MISSING_VALUE;
  } }),
];

/** A pre-market or after-hours print and its move from the regular close, for a row that has one. */
const extendedColumn = (session: ExtendedSession) => extendedPriceColumn(
  session,
  (value, row) => `${formatNumber(value, 2)} ${formatPercentRaw(typeof row.extendedChangePercent === "number" ? row.extendedChangePercent : undefined)}`,
  { empty: (row) => isGap(row) ? "" : MISSING_VALUE },
);

/** The table's columns, with an extended column after Change % only where a row has such a print. */
function sectionColumns(rows: readonly Record<string, unknown>[]) {
  const sessions = (["PRE", "POST"] as const).filter((session) => rows.some((row) => row.extendedSession === session));
  return sessions.length === 0 ? COLUMNS : [...COLUMNS.slice(0, 5), ...sessions.map(extendedColumn), ...COLUMNS.slice(5)];
}

/** Each phase of a venue's day as the Session column reads it. */
const PHASE_STATES: Record<VenueSessionPhase, QuoteSessionState> = {
  open: "REGULAR",
  lunch: "LUNCH",
  "pre-market": "PRE",
  "after-hours": "POST",
  closed: "CLOSED",
  holiday: "CLOSED",
};

/**
 * Where a stale index's market stands now, by the calendar of the venue it follows (quoteCalendarVenue): the Nikkei's
 * JPX open while its delayed feed has not printed today's first level. Null where no calendar says.
 */
function staleRowSession(quote: Quote | null | undefined, now = Date.now()): QuoteSessionState | null {
  if (!quote) return null;
  const session = venueSessionNow(quoteCalendarVenue(quote), now);
  if (!session) return null;
  const state = PHASE_STATES[session.phase];
  if (state === "LUNCH") return state;
  return indexLevelMarketState({
    marketState: state,
    instrumentType: quote.instrumentType ?? "INDEX",
    preMarketPrice: quote.preMarketPrice,
    postMarketPrice: quote.postMarketPrice,
  }) ?? state;
}

function projectWorldIndicesHeadless(
  entries: readonly IndexEntry[],
  loaded: WorldIndexQuoteResult,
): HeadlessBundleResult {
  const grouped = getIndicesByRegion(entries);
  const now = Date.now();
  const isGapEntry = (entry: IndexEntry) => loaded.gaps.has(entry.symbol) && !loaded.quotes.get(entry.symbol);
  return {
    sections: REGION_ORDER.flatMap((region) => {
      const regionEntries = grouped.get(region) ?? [];
      if (regionEntries.length === 0) return [];
      const rows = regionEntries.map((entry) => {
        const quote = loaded.quotes.get(entry.symbol);
        const dollarIndex = dollarIndexQuoteStatus(entry.symbol, quote, now);
        const freshness = quoteFreshnessFields(quote, now);
        // The source's generic session calendar disagrees with the cash index's publication windows.
        if (dollarIndex) delete freshness.sessionCalendar;
        // Last and Change are the regular session, as `ticker` reads them.
        const { price, change, changePercent, ...extended } = getQuoteSessionFields(
          dollarIndex && quote ? { ...quote, marketState: undefined } : quote,
        );
        return {
          ...freshness,
          ...entry,
          price,
          unit: "index points",
          currency: quote?.currency ?? null,
          change,
          changePercent,
          ...extended,
          // A stale quote's own session is its last print's; where its market stands now is its venue calendar's.
          marketState: freshness.stale ? staleRowSession(quote, now) : freshness.marketState ?? quote?.marketState ?? null,
          ...dollarIndex,
          // Dated as the pane's TIME column dates the row: the headline price's time, a closed session's at its close.
          lastUpdated: worldIndexRowQuote(entry.symbol, quote)?.lastUpdated ?? null,
          ...(isGapEntry(entry) ? { unavailable: true } : {}),
        };
      });
      // Each row is its own index, in points, as of its own price's time, as `fn QQ` dates a row.
      return [{ title: REGION_LABELS[region], columns: sectionColumns(rows), rows, rowSymbolKey: "symbol", rowUnitKey: "unit", rowAsOfKey: "lastUpdated" }];
    }),
    errors: loaded.errors,
    // A symbol the feed lacks is a gap in the data, not a failure: its row says so, and the report is not whole.
    ...(entries.some(isGapEntry) ? { unavailableSymbols: entries.filter(isGapEntry).map((entry) => entry.symbol) } : {}),
    metadata: {
      requested: entries.length,
      available: [...loaded.quotes.values()].filter(Boolean).length,
    },
  };
}

interface WorldIndicesHeadlessDependencies {
  load(
    args: HeadlessPaneLoadArgs,
    entries: readonly IndexEntry[],
    provider: DataProvider,
  ): Promise<WorldIndexQuoteResult>;
}

const defaultDependencies: WorldIndicesHeadlessDependencies = {
  load: (_args, entries, provider) => loadWorldIndexQuotes(entries, provider),
};

function createWorldIndicesHeadless(
  dependencies: WorldIndicesHeadlessDependencies = defaultDependencies,
): HeadlessPaneDefinition<"bundle"> {
  return {
    shape: "bundle",
    argument: { kind: "none" },
    options: [],
    describe: "World Equity Indices",
    async load(args, ctx) {
      const loaded = await dependencies.load(args, WORLD_INDICES, ctx.marketData);
      return projectWorldIndicesHeadless(WORLD_INDICES, loaded);
    },
  };
}

export const worldIndicesHeadless = createWorldIndicesHeadless();
