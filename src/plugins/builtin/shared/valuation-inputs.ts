import { apiClient } from "../../../api-client";
import { unavailableText } from "../../../components/ui/status";
import { getSharedMarketDataCoordinator, MarketDataCoordinator, resolveEntryValue } from "../../../market-data/coordinator";
import type { FxHistoryClient } from "../../../market-data/fx-closes";
import { withBalanceSheetRate } from "../../../market-data/quotes/balance-sheet-rate";
import type { InstrumentRef } from "../../../market-data/request-types";
import type { DataProvider } from "../../../types/data-provider";
import type { TickerFinancials } from "../../../types/financials";
import { abortable, abortError } from "../../../utils/async-deadline";
import { errorMessage } from "../../../utils/errors";
import { loadExchangeResults, RESULTS_ANNOUNCEMENT_LIMIT, type ExchangeResults } from "../../../utils/exchange-results";
import { latestReportedPeriod } from "../../../utils/latest-financial-period";

export interface ValuationInputs {
  financials: TickerFinancials | null;
  /** An HKEX company's results announcements: what dates the EV's balance sheet and where a missing figure is published. */
  exchangeResults: ExchangeResults | null;
  stale: boolean;
  error: string | null;
  fetchedAt: number;
}

const CANCELLED = "Valuation load was cancelled";

/**
 * The ticker's fundamentals (TTM free cash flow, enterprise value) and statements, with the close a balance sheet in
 * another currency converts at, and an HKEX company's results announcements; each of those two within a few seconds.
 * A pane reads through the app's own market data and Gloom Cloud client, a report through the ones its context hands it.
 */
export async function loadValuationInputs(
  request: { instrument: InstrumentRef; signal?: AbortSignal; forceRefresh?: boolean },
  { marketData, apiClient: client = apiClient }: {
    marketData?: DataProvider;
    apiClient?: FxHistoryClient & Pick<typeof apiClient, "getCloudExchangeAnnouncements">;
  } = {},
): Promise<ValuationInputs> {
  if (request.signal?.aborted) throw abortError(CANCELLED);
  const now = Date.now();
  const { symbol, exchange } = request.instrument;
  const coordinator = marketData ? new MarketDataCoordinator(marketData) : getSharedMarketDataCoordinator();
  try {
    if (!coordinator) throw new Error("Market data coordinator unavailable");
    const entry = await abortable(coordinator.loadSnapshot(request.instrument, { forceRefresh: request.forceRefresh }), request.signal, CANCELLED);
    const loaded = resolveEntryValue(entry);
    const [financials, exchangeResults] = await abortable(Promise.all([
      loaded ? withBalanceSheetRate(loaded, client) : loaded,
      loadExchangeResults(
        (listing) => client.getCloudExchangeAnnouncements({ ...listing, limit: RESULTS_ANNOUNCEMENT_LIMIT, kind: "results" }),
        { symbol, exchange }, loaded ? latestReportedPeriod(loaded) : null,
      ),
    ]), request.signal, CANCELLED);
    return { financials, exchangeResults, stale: !!entry.error || !!financials?.fundamentals?.stale || (entry.staleAt != null && entry.staleAt <= now),
      error: entry.error?.message ?? (financials ? null : unavailableText("Fundamentals")), fetchedAt: entry.fetchedAt ?? now };
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError(CANCELLED);
    return { financials: null, exchangeResults: null, stale: false, error: errorMessage(error), fetchedAt: now };
  }
}
