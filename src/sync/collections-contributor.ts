import { saveConfigImmediately } from "../state/config-save-scheduler";
import type { AppConfig } from "../types/config";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { SyncContributor } from "./types";
import { isRecord, recordOrNull } from "../utils/guards";
import { withoutMissingWatchlists } from "../portfolio/mutations";
import { replayingAlias, mergeSuffixedListings, moveTargetWeights, saveListingMove } from "../portfolio/suffixed-listings";
import { moveWatchlistGroupSymbols } from "../portfolio/watchlist-groups";
import { knownBrokerHoldings } from "../brokers/broker-portfolio-sync";
import {
  localOnlyScope,
  publicConfig,
  publicMarketData,
  publicTickers,
} from "./local-only";
import {
  collectAccountsByPortfolio,
  collectAnalyticsByPortfolio,
  hydrateProfileAnalytics,
  loadHoldingExchangeRates,
} from "./analytics-payload";
import { idEntries } from "./broker-instances";
import { CORE_CONFIG_CONTRIBUTOR_ID, log } from "./config-contributor";
import { PORTFOLIOS_CARRY_OTHER_CASH, sanitizePortfolio, sanitizeWatchlist, WATCHLISTS_CARRY_GROUPS } from "./sanitize";
import {
  lastSyncedTickersById,
  latestBrokerPortfolioSyncs,
  mergePulledTicker,
  sameAsStored,
  withoutUnpulledHoldings,
  type PulledTickersMerge,
} from "./ticker-merge";
import { checkListingOverlap } from "../portfolio/listing-overlap";
import { isSyncableTicker, sanitizeTickerMetadata } from "./ticker-payload";

export function collectCoreCollectionsPayload(
  config: AppConfig,
  tickers: Map<string, TickerRecord>,
  financials: Map<string, TickerFinancials>,
  exchangeRates: Map<string, number>,
  brokerAccounts: Record<string, BrokerAccount[]>,
  /** The financials whose quotes may be uploaded: without those a source that keeps its market data local supplied. */
  quoted: Map<string, TickerFinancials> = financials,
) {
  const records = [...tickers.values()]
    .map((ticker) => sanitizeTickerMetadata(ticker.metadata, quoted.get(ticker.metadata.ticker)))
    .filter(isSyncableTicker);

  // Only the USD anchor goes on the wire, as before: readers of the snapshot
  // use any rate found here instead of fetching a current one, and a rate
  // loaded for this push would age with it.
  return {
    baseCurrency: config.baseCurrency,
    exchangeRates: { USD: 1 },
    portfolios: config.portfolios.map(sanitizePortfolio),
    // The portfolios carry their cash in other currencies, as the config payload's do.
    [PORTFOLIOS_CARRY_OTHER_CASH]: true,
    watchlists: config.watchlists.map(sanitizeWatchlist),
    // The lists carry their groups, as the config payload's do: a reader can tell a list without them from an older build's.
    [WATCHLISTS_CARRY_GROUPS]: true,
    analyticsByPortfolio: collectAnalyticsByPortfolio(config, tickers, financials, exchangeRates, brokerAccounts),
    accountsByPortfolio: collectAccountsByPortfolio(config, brokerAccounts),
    tickers: records,
  };
}

export const coreCollectionsSyncContributor: SyncContributor = {
  id: "core.collections",
  schemaVersion: 1,
  collect: async ({ state, isLocalMarketData }) => {
    // Connections the user keeps on this device stay here, with their portfolios, account values and
    // positions; so do the quotes and bars of a source that keeps its market data local.
    const scope = localOnlyScope(state.config);
    const config = publicConfig(state.config, scope);
    const tickers = publicTickers(state.tickers, scope);
    return collectCoreCollectionsPayload(
      config,
      tickers,
      state.financials,
      await loadHoldingExchangeRates(config, tickers, state.financials),
      state.brokerAccounts,
      publicMarketData(state.financials, isLocalMarketData),
    );
  },
  apply: async (payload, { snapshot, baselinePayload, baselineState, getState, isCurrent, dispatch, tickerRepository }) => {
    if (!isRecord(payload)) return;
    const scope = localOnlyScope(getState().config);
    hydrateProfileAnalytics(payload);
    if (!isCurrent()) return;
    // The config contributor applies first, so this is the config this pull left.
    const state = getState();
    const pulledConfig = recordOrNull(snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID]?.payload);
    const pulledPortfolios = Array.isArray(payload.portfolios) ? payload.portfolios : pulledConfig?.portfolios;
    // A copy without its ticker list says nothing of what any portfolio holds:
    // a later sync stamp there must not take this device's broker positions.
    const pulledTickers = Array.isArray(payload.tickers) ? payload.tickers : null;
    const merge: PulledTickersMerge = {
      lastSyncedTickers: lastSyncedTickersById(baselinePayload),
      brokerPortfolios: pulledTickers
        ? latestBrokerPortfolioSyncs(baselineState.config, state.config, pulledPortfolios)
        : new Map(),
      // A broker portfolio the pull still lists may only exist on another device: it stays.
      known: knownBrokerHoldings(state.config, {
        portfolios: [pulledPortfolios, pulledConfig?.portfolios].flatMap(idEntries),
        brokerInstances: idEntries(pulledConfig?.brokerInstances),
      }),
      localOnly: scope,
    };
    // A migrated alias can be absent on either device. Reconcile its
    // receipted purchases and their edits before interpreting a missing
    // row as a sale. Keep deletion history for unrelated holdings.
    if (merge.lastSyncedTickers && pulledTickers) {
      const incoming = new Map<string, Record<string, unknown>>();
      for (const row of pulledTickers) {
        if (isRecord(row) && typeof row.ticker === "string") incoming.set(row.ticker, row);
      }
      for (const [key, row] of incoming) {
        if (!isRecord(row.mergedLots)) continue;
        const target = hydrateTickerMetadata({ ...row, ticker: key });
        for (const alias of Object.keys(row.mergedLots)) {
          const local = state.tickers.get(alias)?.metadata;
          if (!incoming.has(alias) && local && replayingAlias(local, target)) merge.lastSyncedTickers.delete(alias);
        }
      }
      for (const { metadata } of state.tickers.values()) {
        for (const alias of Object.keys(metadata.mergedLots ?? {})) {
          const row = incoming.get(alias);
          if (row && !state.tickers.get(alias)?.metadata.positions.length
            && replayingAlias(hydrateTickerMetadata({ ...row, ticker: alias }), metadata)) merge.lastSyncedTickers.delete(alias);
        }
      }
    }
    // Tickers here and pulled ones drop the ids of any watchlist that is gone
    // (removed elsewhere, or deleted by an older build that left its id on the
    // tickers), so this device never pushes them back.
    const watchlistIds = new Set(state.config.watchlists.map((watchlist) => watchlist.id));

    // Merged and handed to the app in one go, with no wait in between, so a
    // broker sync committing meanwhile is not overwritten with an older row.
    const nextTickers = new Map(state.tickers);
    const changed: TickerRecord[] = [];
    const pulledSymbols = new Set<string>();
    for (const rawTicker of pulledTickers ?? []) {
      if (!isRecord(rawTicker) || typeof rawTicker.ticker !== "string") continue;
      pulledSymbols.add(rawTicker.ticker);
      const current = state.tickers.get(rawTicker.ticker);
      const record = withoutMissingWatchlists(mergePulledTicker(current, rawTicker, merge), watchlistIds);
      if (current ? sameAsStored(record.metadata, hydrateTickerMetadata({ ...current.metadata })) : !isSyncableTicker(record.metadata)) continue;
      nextTickers.set(record.metadata.ticker, record);
      changed.push(record);
    }
    for (const ticker of state.tickers.values()) {
      if (pulledSymbols.has(ticker.metadata.ticker)) continue;
      const kept = withoutUnpulledHoldings(ticker, merge) ?? ticker;
      const next = withoutMissingWatchlists(kept, watchlistIds);
      if (next === ticker) continue;
      nextTickers.set(next.metadata.ticker, next);
      changed.push(next);
    }
    const suffixed = mergePulledSuffixedListings(nextTickers, changed, state.config);
    if (changed.length) checkListingOverlap(state.tickers, [...nextTickers.values()], "after");
    if (changed.length === 0 && !suffixed.config) return;
    if (suffixed.config) dispatch({ type: "SET_CONFIG", config: suffixed.config });
    if (changed.length > 0) dispatch({ type: "SET_TICKERS", tickers: nextTickers });
    await saveListingMove(changed, suffixed.destinations, suffixed.config, {
      config: async () => {
        if (isCurrent()) await saveConfigImmediately(getState().config);
      },
      tickers: async (rows) => {
        // An edit or a broker sync can replace a row before its turn.
        for (const record of rows) {
          if (!isCurrent()) return;
          if (getState().tickers.get(record.metadata.ticker) !== record) continue;
          await tickerRepository.saveTicker(record);
        }
      },
    });
  },
};

/**
 * An older build still files lots under a vendor's suffixed key (GARAN.IS) and pushes them: pulled,
 * they merge into the listing's row here as at launch (`mergeSuffixedListings`), each lot once, so they never count in both rows or go back out under the old key.
 */
function mergePulledSuffixedListings(
  tickers: Map<string, TickerRecord>,
  changed: TickerRecord[],
  config: AppConfig,
): { config: AppConfig | null; destinations: Set<string> } {
  const merged = mergeSuffixedListings([...tickers.values()], config);
  if (!merged) return { config: null, destinations: new Set() };
  if (merged.conflicts.length) throw new Error(merged.conflicts[0]);
  // Persist destinations and their receipts before clearing any source, even
  // when the server sent the old key first. A retry can then finish the move.
  const moved = new Set(merged.saves.map((row) => row.metadata.ticker));
  const other = changed.filter((row) => !moved.has(row.metadata.ticker));
  changed.length = 0;
  for (const row of merged.saves) {
    tickers.set(row.metadata.ticker, row);
    changed.push(row);
  }
  changed.push(...other);
  for (const kept of merged.keptCustom) log.info("sync.suffixed-listing.custom-kept", kept);
  const next = moveWatchlistGroupSymbols(moveTargetWeights(config, merged.moved), merged.moved);
  return { config: next === config ? null : next, destinations: new Set(merged.moved.values()) };
}
