import { collectionListingKey } from "../../../../tickers/collection-names";
import { useCallback, useEffect, useRef } from "react";
import { displayExchange } from "../../../../portfolio/display-ticker";
import { tickerSelectionFromSearchResult } from "../../../../tickers/selection";
import type { AppState } from "../../../../state/app/context";
import type { AppTickerRepositoryPort } from "../../../../core/app-service-ports";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { HostPinTickerOptions } from "../../../../plugins/registry/host-actions";
import type { InstrumentSearchResult } from "../../../../types/instrument";
import type { TickerRecord } from "../../../../types/ticker";
import { stockNameSource, savedStockDisplay } from "../../../../tickers/search/listing-index";
import { publicTickerKey } from "../../../../utils/exchanges";
import { instrumentFromTicker, type InstrumentRef } from "../../../../market-data/request-types";
import { getSearchResultSymbol } from "../../../../tickers/search/result";
import { otherListingTickerKey } from "../../../../tickers/search/upsert";
import {
  isOtherVenueItem,
  matchesExplicitVenue,
  OTHER_VENUES_CATEGORY,
  parseExplicitVenueQuery,
  rankTickerSearchItems,
  upsertTickerFromSearchResult,
  type TickerSearchCandidate,
  type TickerSearchInstrumentClass,
} from "../../../../tickers/search";
import { getLanguage, t, tf } from "../../../../i18n";
import type { ResultItem, TickerPick } from "../../list/model";
import { delistingLabel, parseListingDelisting, parseListingWithdrawal, withdrawalLabel } from "../../../../market-data/quotes/delisting";
import {
  buildTickerSearchCacheKey,
  createQuickLookTickerCandidates,
  twinHoldings,
  formatInstrumentBadge,
} from "./results";

interface UseCommandBarTickerSearchActionsOptions {
  /** Ticker search's Enter: the focused pane, or its linked group, takes the ticker. */
  changePaneTicker?: (symbol: string, options?: HostPinTickerOptions) => void;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  dispatch: (action: any) => void;
  focusTicker: (symbol: string, options?: HostPinTickerOptions) => void;
  pluginRegistry: Pick<PluginRegistry, "events" | "notify">;
  tickerRepository: AppTickerRepositoryPort;
  tickers: AppState["tickers"];
}

export function useCommandBarTickerSearchActions({
  changePaneTicker,
  closeAll,
  dispatch,
  focusTicker,
  pluginRegistry,
  tickerRepository,
  tickers,
}: UseCommandBarTickerSearchActionsOptions) {
  const tickerSearchCacheRef = useRef<Map<string, TickerSearchCandidate[]>>(new Map());
  // Read when a row is built; a ticker saved meanwhile must not rebuild every row.
  const tickersRef = useRef(tickers);
  tickersRef.current = tickers;

  const resolveSearchTicker = useCallback(async (result: InstrumentSearchResult, tickerSymbol?: string) => {
    const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, result, { tickerSymbol });
    dispatch({ type: "UPDATE_TICKER", ticker });
    if (created) {
      pluginRegistry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
    }
    return ticker;
  }, [dispatch, pluginRegistry.events, tickerRepository]);

  const pickTicker = useCallback((symbol: string, selection: HostPinTickerOptions, how: TickerPick) => {
    if (how === "pane" && changePaneTicker) changePaneTicker(symbol, selection);
    else focusTicker(symbol, how === "new" ? { forceNewPane: true, ...selection } : selection);
    closeAll({ revertThemePreview: false });
  }, [changePaneTicker, closeAll, focusTicker]);

  const openTickerResearch = useCallback((result: InstrumentSearchResult, how: TickerPick, hint?: string) => {
    (async () => {
      const ticker = await resolveSearchTicker(result);
      pickTicker(ticker.metadata.ticker, { ...tickerSelectionFromSearchResult(result), savedRow: true }, how);
      if (hint) pluginRegistry.notify({ body: hint, type: "info" });
    })();
  }, [pickTicker, pluginRegistry, resolveSearchTicker]);

  const mapTickerSearchCandidateToResultItem = useCallback((candidate: TickerSearchCandidate, { showCurrency = false, holdings }: {
    showCurrency?: boolean;
    /** The shares it holds, where another saved row of the listing is listed beside it (`twinHoldings`). */
    holdings?: string;
  } = {}): ResultItem => {
    const detail = formatTickerSearchDetail(candidate);
    // The class lives in the badge, so the trailing text carries only the venue rather than saying "Equity" twice on one row.
    const badge = formatInstrumentBadge(candidate);
    const right = candidate.exchangeLabel === "SMART"
      ? candidate.primaryExchangeLabel || candidate.result?.brokerContract?.primaryExchange || candidate.right
      : candidate.exchangeLabel || candidate.primaryExchangeLabel || candidate.right;
    // The candidate's detail leads with the name; the rest repeats the badge or venue.
    const leadingName = candidate.detail.split(" | ")[0]?.trim();
    const company = leadingName && leadingName.toUpperCase() !== candidate.label.toUpperCase() ? leadingName : undefined;
    const currency = showCurrency ? candidate.result?.currency ?? candidate.ticker?.metadata.currency : undefined;
    const name = [currency, holdings, company].filter(Boolean).join(" · ") || undefined;
    // A listing that no longer trades says so under its row, with its last session, or when and why its exchange withdrew it.
    const delisting = parseListingDelisting(candidate.result?.delisting);
    const withdrawal = delisting ? undefined : parseListingWithdrawal(candidate.result?.withdrawal);
    const ended = delisting ? delistingLabel(delisting) : withdrawal ? withdrawalLabel(withdrawal) : null;
    const lines = ended ? [{ segments: [{ text: ended, emphasis: "muted" as const }] }] : undefined;

    const otherVenue = isOtherVenueItem(candidate);
    const result = candidate.result;
    const saved = candidate.saved && !candidate.contractKey && !otherVenue && !ended ? candidate.ticker?.metadata : undefined;
    const base = {
      id: candidate.id,
      contractKey: candidate.contractKey,
      ...tickerSelectionFromSearchResult(candidate.result),
      savedStock: saved ? savedStockDisplay(saved, result) : undefined,
      savedDisplayKey: saved && !holdings && !saved.broker_contracts?.length
        ? collectionListingKey(saved.ticker, saved.exchange) ?? undefined : undefined,
      label: candidate.label,
      instrumentType: candidate.instrumentType,
      stockNameSource: result && !candidate.saved && !candidate.contractKey && !ended && !otherVenue
        && result.symbol === candidate.label ? stockNameSource(result) : undefined,
      nameCollisionHint: candidate.nameCollisionHint,
      // The names search found the saved listing by ("micro" for MSFT): it is an exact match as its search row is.
      searchAliases: candidate.searchAliases,
      detail,
      badge,
      name,
      right,
      ...(lines ? { lines, stoppedTrading: true } : {}),
      category: otherVenue ? OTHER_VENUES_CATEGORY : candidate.category,
      ...(otherVenue ? { otherVenue: true as const, defaultSelectable: false } : {}),
      prefetchInstrument: rowPrefetchInstrument(candidate, tickersRef.current),
    };

    const pick: (how: TickerPick) => void = candidate.kind === "ticker" && candidate.ticker
      ? (how) => {
        pickTicker(candidate.ticker!.metadata.ticker, { ...tickerSelectionFromSearchResult(candidate.result), savedRow: true }, how);
        if (candidate.nameCollisionHint) pluginRegistry.notify({ body: candidate.nameCollisionHint, type: "info" });
      }
      : (how) => openTickerResearch(candidate.result!, how, candidate.nameCollisionHint);

    return {
      ...base,
      kind: candidate.kind === "ticker" && candidate.ticker ? "ticker" : "search",
      resolveTicker: candidate.kind === "ticker" && candidate.ticker
        ? async () => candidate.ticker!
        : () => resolveSearchTicker(candidate.result!, publicTickerKey(
          candidate.symbol,
          candidate.result!.exchange === "SMART" ? candidate.result!.primaryExchange
            : candidate.result!.exchange || candidate.result!.primaryExchange,
        )),
      pickTicker: pick,
      secondaryAction: () => pick("new"),
      action: () => pick("des"),
    };
  }, [openTickerResearch, pickTicker, pluginRegistry, resolveSearchTicker]);

  const buildTickerSearchResultItems = useCallback((candidates: TickerSearchCandidate[], query: string): ResultItem[] => {
    const showCurrency = /^\d+$/.test(query.trim())
      && new Set(candidates.map((row) => row.exchangeLabel || row.primaryExchangeLabel)).size > 1;
    if (candidates.length > 0) {
      const holdings = twinHoldings(candidates);
      return candidates.map((candidate) => mapTickerSearchCandidateToResultItem(candidate, { showCurrency, holdings: holdings.get(candidate.id) }));
    }
    const explicitVenue = parseExplicitVenueQuery(query);
    const detail = explicitVenue ? t("Change the exchange or choose a listing on another venue") : t("Try a symbol, company name, exchange, or asset type");
    return [{
      id: "no-results",
      label: explicitVenue ? tf("No listing on {venue}", { venue: explicitVenue.venueLabel }) : tf('No matches for "{query}"', { query }),
      detail,
      lines: explicitVenue && getLanguage() === "zh-CN" ? [{ segments: [{ text: detail, emphasis: "muted" }] }] : undefined,
      category: "Search",
      kind: "info",
      ...(explicitVenue ? { translate: false, disabled: true, defaultSelectable: false } : {}),
      action: () => {},
    }];
  }, [mapTickerSearchCandidateToResultItem]);

  const readTickerSearchCache = useCallback((
    query: string,
    brokerId?: string | null,
    brokerInstanceId?: string | null,
  ): TickerSearchCandidate[] | null => {
    const key = buildTickerSearchCacheKey(query, brokerId, brokerInstanceId);
    return tickerSearchCacheRef.current.get(key) ?? null;
  }, []);

  const writeTickerSearchCache = useCallback((
    query: string,
    candidates: TickerSearchCandidate[],
    brokerId?: string | null,
    brokerInstanceId?: string | null,
  ) => {
    const key = buildTickerSearchCacheKey(query, brokerId, brokerInstanceId);
    tickerSearchCacheRef.current.set(key, candidates);
    while (tickerSearchCacheRef.current.size > 24) {
      const oldestKey = tickerSearchCacheRef.current.keys().next().value;
      if (!oldestKey) break;
      tickerSearchCacheRef.current.delete(oldestKey);
    }
  }, []);

  useEffect(() => {
    tickerSearchCacheRef.current.clear();
  }, [tickers]);

  const localTickerSearchResultItems = useCallback((query?: string, options?: {
    category?: string;
    limit?: number;
  }): ResultItem[] => {
    const explicitVenue = query ? parseExplicitVenueQuery(query) : null;
    const items = query
      ? rankTickerSearchItems(createQuickLookTickerCandidates(tickers.values(), query), query)
      : createQuickLookTickerCandidates(tickers.values());
    const listed = items.slice(0, options?.limit);
    const holdings = twinHoldings(listed);
    return listed
      .map((candidate) => {
        const offVenue = explicitVenue != null && !matchesExplicitVenue(candidate, explicitVenue);
        const mapped = mapTickerSearchCandidateToResultItem(
          offVenue ? { ...candidate, category: OTHER_VENUES_CATEGORY, otherVenue: true } : candidate,
          { holdings: holdings.get(candidate.id) },
        );
        return offVenue ? mapped : { ...mapped, category: options?.category ?? candidate.category };
      });
  }, [mapTickerSearchCandidateToResultItem, tickers]);

  return {
    buildTickerSearchResultItems,
    localTickerSearchResultItems,
    mapTickerSearchCandidateToResultItem,
    readTickerSearchCache,
    writeTickerSearchCache,
  };
}

/**
 * The instrument the pane reads once this row opens: a search listing is pinned by its venue, a saved
 * ticker without one goes by its record.
 */
function rowPrefetchInstrument(
  candidate: TickerSearchCandidate,
  tickers: ReadonlyMap<string, TickerRecord>,
): InstrumentRef | undefined {
  const { result, ticker } = candidate;
  if (result) {
    if (result.brokerContract) return undefined;
    // Opened, a listing whose symbol is saved for another venue is saved under its own key.
    const symbol = getSearchResultSymbol(result);
    return {
      symbol: ticker?.metadata.ticker ?? otherListingTickerKey(result, symbol, tickers.get(symbol)) ?? symbol,
      exchange: result.exchange || displayExchange(ticker),
      instrument: null,
    };
  }
  if (!ticker || ticker.metadata.broker_contracts?.length) return undefined;
  return instrumentFromTicker(ticker, ticker.metadata.ticker) ?? undefined;
}

function formatTickerSearchDetail(candidate: TickerSearchCandidate): string {
  const metadata = [
    formatInstrumentClass(candidate.instrumentClass),
    candidate.exchangeLabel,
    candidate.primaryExchangeLabel && candidate.primaryExchangeLabel !== candidate.exchangeLabel
      ? candidate.primaryExchangeLabel
      : null,
  ].filter((value): value is string => !!value);
  return metadata.length > 0
    ? `${candidate.detail} | ${metadata.join(" | ")}`
    : candidate.detail;
}

const INSTRUMENT_CLASS_LABELS: Record<TickerSearchInstrumentClass, string> = {
  equity: "Equity",
  fund: "Fund",
  derivative: "Derivative",
  other: "Other",
};

function formatInstrumentClass(instrumentClass: TickerSearchInstrumentClass): string {
  return INSTRUMENT_CLASS_LABELS[instrumentClass];
}
