import { saveConfigImmediately } from "../state/config-save-scheduler";
import type { AppConfig } from "../types/config";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { hydrateTickerMetadata, normalizeStoredPositions } from "../tickers/metadata";
import type { SyncContributor } from "./types";
import type { UnreadRows } from "./unread-rows";
import { isRecord, recordOrNull } from "../utils/guards";
import { logFailure } from "../utils/log-failure";
import { withoutMissingWatchlists } from "../portfolio/mutations";
import { isMigratableSuffixedAlias, lotFingerprint, mergeSuffixedListings, moveTargetWeights } from "../portfolio/suffixed-listings";
import { moveWatchlistSymbols } from "../portfolio/watchlist-groups";
import { tickerHasListingSuffix } from "../sources/listing-symbols";
import { parsePublicTickerKey } from "../utils/exchanges";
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
import { withPulledSyncTimes } from "./broker-sync-times";
import { CORE_CONFIG_CONTRIBUTOR_ID, log } from "./config-contributor";
import { hasPendingTickerWrites, settleTickerWrites } from "../data/ticker-writes";
import { buildManualLotAdoptionCheckpoint, pendingCollectionsMemo, withStoppedPullSettled } from "./manual-lot-conflicts";
import {
  collectWatchlistFormulas,
  collectWatchlistOrders,
  PORTFOLIOS_CARRY_OTHER_CASH,
  sanitizePortfolio,
  sanitizeWatchlist,
  WATCHLIST_FORMULAS,
  WATCHLIST_ORDERS,
  WATCHLISTS_CARRY_GROUPS,
} from "./sanitize";
import {
  applyPreservedReceipts,
  baselineNativeLotsFromPayload,
  collectionsBaselineDigest,
  commitCollectionsBaseline,
  lastSyncedTickersById,
  latestBrokerPortfolioSyncs,
  mergePulledTicker,
  readCollectionsMemo,
  sameAsStored,
  serializeCollectionsMemo,
  withoutUnpulledHoldings,
  type MergedLots,
  type PulledTickersMerge,
} from "./ticker-merge";
import { isSyncableTicker, sanitizeTickerMetadata } from "./ticker-payload";

export function collectCoreCollectionsPayload(
  config: AppConfig,
  tickers: Map<string, TickerRecord>,
  financials: Map<string, TickerFinancials>,
  exchangeRates: Map<string, number>,
  brokerAccounts: Record<string, BrokerAccount[]>,
  /** The financials whose quotes may be uploaded: without those a source that keeps its market data local supplied. */
  quoted: Map<string, TickerFinancials> = financials,
  /** The cloud's copy, for its account values. */
  pulled?: unknown,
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
    [WATCHLIST_ORDERS]: collectWatchlistOrders(config.watchlists),
    [WATCHLIST_FORMULAS]: collectWatchlistFormulas(config.watchlists),
    analyticsByPortfolio: collectAnalyticsByPortfolio(config, tickers, financials, exchangeRates, brokerAccounts),
    accountsByPortfolio: collectAccountsByPortfolio(config, brokerAccounts, pulled),
    tickers: records,
  };
}

const rowsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const sortedBy = <T,>(list: readonly T[], key: (entry: T) => string): T[] => [...list].sort((left, right) => {
  const [a, b] = [key(left), key(right)];
  return a < b ? -1 : a > b ? 1 : 0;
});

/**
 * A sent row as two copies of it are compared: as a device that pulls it reads it, without its quote, which moves with the
 * market and goes along with the next write. The lists and portfolios a symbol is in stand in the order each device filed
 * it, which says nothing; the order of its lots within a portfolio does.
 */
function comparedRow(row: Record<string, unknown>) {
  const { quote: _quote, ...metadata } = sanitizeTickerMetadata(hydrateTickerMetadata({ ...row, positions: normalizeStoredPositions(row.positions) }));
  return {
    ...metadata,
    portfolios: sortedBy(metadata.portfolios, String),
    watchlists: sortedBy(metadata.watchlists, String),
    positions: sortedBy(metadata.positions, ({ portfolio }) => portfolio),
  };
}

/** Rows as compared, without what a broker sync reported. One held at a broker alone stays only where the other copy, `beside`, has it too. */
function withoutBrokerHoldings(rows: Array<ReturnType<typeof comparedRow>>, portfolios: unknown, beside: unknown) {
  const synced = new Set(rowsOf(portfolios).filter(({ brokerId }) => brokerId).map(({ id }) => id));
  const listed = new Set(rowsOf(beside).map(({ ticker }) => ticker));
  return rows.flatMap((row) => {
    const positions = row.positions.filter(({ broker, portfolio }) => broker === "manual" || !synced.has(portfolio));
    const filed = row.portfolios.filter((id) => !synced.has(id) || positions.some(({ portfolio }) => portfolio === id));
    return positions.length + filed.length + row.watchlists.length > 0 || listed.has(row.ticker) ? [{ ...row, positions, portfolios: filed }] : [];
  });
}

export const coreCollectionsSyncContributor: SyncContributor = {
  id: "core.collections",
  schemaVersion: 1,
  // Each store reads its tickers back in an order of its own; a list's rows have theirs in `WATCHLIST_ORDERS`.
  compared: (payload) => (isRecord(payload) && Array.isArray(payload.tickers)
    ? { ...payload, tickers: sortedBy(payload.tickers.filter(isRecord).map(comparedRow), ({ ticker }) => ticker) } : payload),
  // The lists and portfolios are the config's, where an edit of one shows. Account values come and go with who reads them,
  // and a portfolio's return and beta move with its prices: only having them, or none, is news. What a broker holds
  // changes with its next sync, which shows in the time of that sync: under one time, two copies of it can only have been
  // saved differently.
  edits: (payload, beside) => {
    if (!isRecord(payload)) return payload;
    const {
      watchlists: _watchlists, portfolios, [WATCHLIST_ORDERS]: _orders, [WATCHLIST_FORMULAS]: _formulas,
      accountsByPortfolio: _accounts, analyticsByPortfolio, tickers, ...edits
    } = payload;
    // Objects all through: a copy's keys can come back in another order than they were sent in.
    const isThere = (figures: unknown) => Object.fromEntries(Object.entries(recordOrNull(figures) ?? {})
      .map(([key, figure]) => [key, typeof figure === "number" ? true : figure]));
    return {
      ...edits,
      analyticsByPortfolio: Object.fromEntries(Object.entries(recordOrNull(analyticsByPortfolio) ?? {}).map(([id, figures]) => [id, isThere(figures)])),
      ...(Array.isArray(tickers) ? { tickers: withoutBrokerHoldings(tickers, portfolios, recordOrNull(beside)?.tickers) } : {}),
    };
  },
  collect: async ({ state, isLocalMarketData, attempt, baselinePayload }) => {
    // Connections the user keeps on this device stay here, with their portfolios, account values and
    // positions; so do the quotes and bars of a source that keeps its market data local.
    const scope = localOnlyScope(state.config);
    const config = publicConfig(state.config, scope);
    const unread = attempt?.unread?.size ? attempt.unread : undefined;
    // An emptied cloud gets what this device last knew of them.
    const kept = unread ? rowsAsPulled(attempt?.pulledPayload, unread) ?? rowsAsPulled(baselinePayload, unread) ?? new Map() : undefined;
    const tickers = kept ? withRowsAsPulled(publicTickers(state.tickers, scope), kept, unread!) : publicTickers(state.tickers, scope);
    const payload = collectCoreCollectionsPayload(
      config,
      tickers,
      state.financials,
      await loadHoldingExchangeRates(config, tickers, state.financials),
      state.brokerAccounts,
      publicMarketData(state.financials, isLocalMarketData),
      attempt?.pulledPayload,
    );
    return kept?.size ? { ...payload, tickers: payload.tickers.map((row) => kept.get(row.ticker)?.row ?? row) } : payload;
  },
  apply: async (payload, { attempt, snapshot, baselinePayload, retryBaseline, baselineState, getState, isCurrent, dispatch, tickerRepository, memo, manualLotPlan }) => {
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
    // Rows this device could not read are left out on both sides: nothing pulled is written over them.
    const unread = attempt?.unread;
    const pulledTickers = Array.isArray(payload.tickers)
      ? payload.tickers.filter((row) => !unread?.size || !isRecord(row) || !unread.has(String(row.ticker))) : null;
    const detachedPortfolioIds = manualLotPlan?.detachedPortfolios.size
      ? new Set(manualLotPlan.detachedPortfolios.keys())
      : undefined;
    const merge: PulledTickersMerge = {
      lastSyncedTickers: lastSyncedTickersById(baselinePayload),
      lastPulledTickers: lastSyncedTickersById(retryBaseline),
      brokerPortfolios: pulledTickers
        ? latestBrokerPortfolioSyncs(baselineState.config, state.config, pulledPortfolios)
        : new Map(),
      // A broker portfolio the pull still lists may only exist on another device: it stays.
      known: knownBrokerHoldings(state.config, {
        portfolios: [pulledPortfolios, pulledConfig?.portfolios].flatMap(idEntries),
        brokerInstances: idEntries(pulledConfig?.brokerInstances),
      }),
      localOnly: scope,
      ...(manualLotPlan?.overrides.size ? { manualLotOverrides: manualLotPlan.overrides } : {}),
      ...(detachedPortfolioIds ? { detachedPortfolioIds } : {}),
    };
    if (!merge.lastSyncedTickers && Array.isArray(pulledPortfolios)) {
      const pulledIds = new Set(idEntries(pulledPortfolios).map(({ id }) => id));
      merge.onlyHere = new Set(state.config.portfolios.flatMap(({ id }) => (pulledIds.has(id) ? [] : [id])));
    }
    // Tickers here and pulled ones drop the ids of any watchlist that is gone
    // (removed elsewhere, or deleted by an older build that left its id on the
    // tickers), so this device never pushes them back.
    const watchlistIds = new Set(state.config.watchlists.map((watchlist) => watchlist.id));

    // Pre-merge suffixed alias rows so listing merges know which live alias lots are actually
    // supplied in this pull (distinguishing pre-migration snapshots from legacy edits on the listing).
    const premergedAliases = new Map<string, TickerRecord>();
    const pulledAliasLots = new Map<string, Map<string, number>>();
    for (const rawTicker of pulledTickers ?? []) {
      if (!isRecord(rawTicker) || typeof rawTicker.ticker !== "string") continue;
      if (!tickerHasListingSuffix(parsePublicTickerKey(rawTicker.ticker).symbol)) continue;
      const current = state.tickers.get(rawTicker.ticker);
      const record = withoutMissingWatchlists(mergePulledTicker(current, rawTicker, merge), watchlistIds);
      premergedAliases.set(rawTicker.ticker, record);
      if (!isMigratableSuffixedAlias(record.metadata) || record.metadata.positions.length === 0) continue;
      const counts = new Map<string, number>();
      for (const lot of record.metadata.positions) {
        const fingerprint = lotFingerprint(lot);
        counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
      }
      pulledAliasLots.set(record.metadata.ticker, counts);
    }
    const rawMemo = memo?.get() ?? null;
    const currentBaselineDigest = collectionsBaselineDigest(baselinePayload);
    const priorBaselineNativeLots = baselineNativeLotsFromPayload(baselinePayload);
    const {
      nativeLots: priorNativeLots,
      unpushedAliasLots: priorUnpushedAliasLots,
    } = readCollectionsMemo(rawMemo, currentBaselineDigest);
    const hasBaseline = merge.lastSyncedTickers !== null;
    const preservedReceipts = new Map<string, MergedLots>();
    const nextNativeLots = new Map<string, Map<string, number>>();
    const listingMerge: PulledTickersMerge = {
      ...merge,
      ...(pulledAliasLots.size > 0 ? { pulledAliasLots, preservedReceipts } : {}),
      ...(priorNativeLots.size > 0 ? { priorNativeLots } : {}),
      ...(hasBaseline && priorBaselineNativeLots.size > 0 ? { priorBaselineNativeLots } : {}),
      ...(!hasBaseline && priorUnpushedAliasLots.size > 0 ? { priorUnpushedAliasLots } : {}),
      nextNativeLots,
    };

    // Merged and handed to the app in one go, with no wait in between, so a
    // broker sync committing meanwhile is not overwritten with an older row.
    const nextTickers = new Map(state.tickers);
    const changed: TickerRecord[] = [];
    const pulledSymbols = new Set<string>();
    for (const rawTicker of pulledTickers ?? []) {
      if (!isRecord(rawTicker) || typeof rawTicker.ticker !== "string") continue;
      pulledSymbols.add(rawTicker.ticker);
      const current = state.tickers.get(rawTicker.ticker);
      const record = premergedAliases.get(rawTicker.ticker)
        ?? withoutMissingWatchlists(mergePulledTicker(current, rawTicker, listingMerge), watchlistIds);
      if (current ? sameAsStored(record.metadata, hydrateTickerMetadata({ ...current.metadata })) : !isSyncableTicker(record.metadata)) continue;
      nextTickers.set(record.metadata.ticker, record);
      changed.push(record);
    }
    for (const ticker of state.tickers.values()) {
      if (pulledSymbols.has(ticker.metadata.ticker) || unread?.has(ticker.metadata.ticker)) continue;
      const kept = withoutUnpulledHoldings(ticker, merge) ?? ticker;
      const next = withoutMissingWatchlists(kept, watchlistIds);
      if (next === ticker) continue;
      nextTickers.set(next.metadata.ticker, next);
      changed.push(next);
    }
    const suffixed = mergePulledSuffixedListings(nextTickers, changed, state.config, unread);
    restorePreservedReceipts(nextTickers, changed, preservedReceipts);
    // Capture the adoption checkpoint immutably from the exact post-merge rows handed to state,
    // BEFORE dispatching or awaiting persistence, so a late edit during save or a rejected push
    // can never be confused with the pulled state.
    const nextAdoption = manualLotPlan ? buildManualLotAdoptionCheckpoint(manualLotPlan, nextTickers) : null;
    let batch: string | undefined;
    let committedMemo: Record<string, unknown> | undefined;
    // The rows a stopped pull reached are part of the memo written next: nothing reads their record after it.
    const stopped = recordOrNull(recordOrNull(rawMemo)?.pendingAdoption)?.batch;
    const discardStopped = () => { if (typeof stopped === "string") manualLotPlan?.progress?.discard?.(stopped); };
    if (memo) {
      const nextMemo = serializeCollectionsMemo(
        priorNativeLots,
        priorBaselineNativeLots,
        priorUnpushedAliasLots,
        state.tickers,
        nextTickers,
        nextNativeLots,
        merge.lastSyncedTickers,
        currentBaselineDigest,
        nextAdoption,
      );
      const hasNext = Object.keys(nextMemo).length > 0;
      const hadPrior = isRecord(rawMemo) && Object.keys(rawMemo).length > 0;
      if (hasNext ? !sameAsStored(nextMemo, rawMemo) : hadPrior) {
        if (manualLotPlan && nextAdoption && changed.length) {
          batch = crypto.randomUUID();
          try {
            memo.set(pendingCollectionsMemo(nextMemo, manualLotPlan, state.tickers, changed, batch));
            if (!isCurrent()) return;
            if (manualLotPlan.progress) await manualLotPlan.progress.save(batch, 0);
            while (hasPendingTickerWrites(tickerRepository)) await settleTickerWrites(tickerRepository);
            if (!isCurrent()) return;
          } catch (error) {
            // No row was touched, such as when a lot was bought meanwhile: left on record, the next sync would have to
            // take the edited row for one this pull may have reached.
            memo.set(rawMemo ?? {});
            throw error;
          }
          committedMemo = nextMemo;
        } else {
          memo.set(nextMemo);
        }
      }
    }
    if (!isCurrent()) return;
    discardStopped();
    if (suffixed.config) dispatch({ type: "SET_CONFIG", config: suffixed.config });
    if (changed.length > 0) dispatch({ type: "SET_TICKERS", tickers: nextTickers });
    let saved = 0;
    try {
      // The moved targets first, so a stop before the rows strands none on an emptied key.
      if (suffixed.config) await saveConfigImmediately(suffixed.config);
      for (const record of changed) {
        // An edit may have started its save before publishing a replacement row.
        while (hasPendingTickerWrites(tickerRepository)) await settleTickerWrites(tickerRepository);
        if (!isCurrent()) return;
        if (getState().tickers.get(record.metadata.ticker) === record) await tickerRepository.saveTicker(record);
        saved++;
        if (batch && manualLotPlan?.progress && isCurrent()) {
          await manualLotPlan.progress.save(batch, saved);
        }
      }
      if (committedMemo && isCurrent()) {
        memo?.set(committedMemo);
        if (batch) manualLotPlan?.progress?.discard?.(batch);
      }
      if (attempt) attempt.retryBaseline = () => payload;
    } catch (error) {
      // Keep acknowledged rows and any intervening edits. Leaving unsaved rows in
      // the view would let a retry skip their writes and confirm a false baseline.
      if (saved < changed.length && isCurrent()) {
        const restored = new Map(getState().tickers);
        for (const record of changed.slice(saved)) {
          const key = record.metadata.ticker;
          if (restored.get(key) !== record) continue;
          const previous = state.tickers.get(key);
          if (previous) restored.set(key, previous);
          else restored.delete(key);
        }
        dispatch({ type: "SET_TICKERS", tickers: restored });
      }
      const settled = batch && manualLotPlan && isCurrent() ? withStoppedPullSettled(memo?.get(), {
        accountId: manualLotPlan.accountId, baselineDigest: () => currentBaselineDigest, saved,
      }) : null;
      try {
        if (settled) memo?.set(settled.memo);
        if (settled && batch) manualLotPlan?.progress?.discard?.(batch);
      } catch {
        // Intentional ignore: storage refused it, and has it written with the next history.
      }
      throw error;
    }
    if (!pulledTickers || !isCurrent()) return;
    // The holdings are saved, so the broker syncs they come from count from here on.
    const config = withPulledSyncTimes(getState().config, pulledConfig?.portfolios, scope);
    if (config === getState().config) return;
    dispatch({ type: "SET_CONFIG", config });
    // Left out of the file, the next pull after a launch takes the same holdings once more.
    await saveConfigImmediately(config).catch(logFailure("sync.core-contributors", "Saving the time of a broker sync failed"));
  },
  commitBaseline: (payload, { previousBaselinePayload, storedBaselinePayload, memo, attempt, matchedRevision }) => (
    commitCollectionsBaseline(payload, previousBaselinePayload, memo, { unread: attempt?.unread, stored: storedBaselinePayload, matchedRevision })
  ),
};

type RowsAsPulled = Map<string, { row: Record<string, unknown>; before: ReadonlySet<string> }>;

/** The rows of `payload` this device could not read, each with the ones after it; null without a list of rows. */
function rowsAsPulled(payload: unknown, unread: UnreadRows): RowsAsPulled | null {
  const rows = recordOrNull(payload)?.tickers;
  if (!Array.isArray(rows)) return null;
  const named = rows.filter((row): row is Record<string, unknown> => isRecord(row) && typeof row.ticker === "string");
  return new Map(named.flatMap((row, at) => (unread.has(String(row.ticker))
    ? [[String(row.ticker), { row, before: new Set(named.slice(at + 1).map((next) => String(next.ticker))) }] as const] : [])));
}

/** This device's rows with the ones it could not read as the cloud has them, in their place there. */
function withRowsAsPulled(own: ReadonlyMap<string, TickerRecord>, kept: RowsAsPulled, unread: UnreadRows): Map<string, TickerRecord> {
  const rows = [...own].filter(([ticker]) => !unread.has(ticker));
  for (const [ticker, { row, before }] of kept) {
    const at = rows.findIndex(([next]) => before.has(next));
    rows.splice(at < 0 ? rows.length : at, 0, [ticker, { metadata: hydrateTickerMetadata(row) }]);
  }
  return new Map(rows);
}

/**
 * An older build still files lots under a vendor's suffixed key (GARAN.IS) and pushes them: pulled,
 * they merge into the listing's row here as at launch (`mergeSuffixedListings`), each lot once, so they never count in both rows or go back out under the old key.
 */
function mergePulledSuffixedListings(
  tickers: Map<string, TickerRecord>,
  changed: TickerRecord[],
  config: AppConfig,
  unread?: UnreadRows,
): { config: AppConfig | null } {
  const merged = mergeSuffixedListings([...tickers.values()]);
  if (!merged || merged.saves.some((row) => unread?.has(row.metadata.ticker))) return { config: null };
  // Keep the migration's listing-before-emptied-alias order even if the
  // incoming snapshot put the alias first.
  const moved = new Set(merged.saves.map((row) => row.metadata.ticker));
  const others = changed.filter((row) => !moved.has(row.metadata.ticker));
  changed.length = 0;
  changed.push(...others, ...merged.saves);
  for (const row of merged.saves) tickers.set(row.metadata.ticker, row);
  for (const kept of merged.keptCustom) log.info("sync.suffixed-listing.custom-kept", kept);
  const next = moveWatchlistSymbols(moveTargetWeights(config, merged.moved), merged.moved);
  return { config: next === config ? null : next };
}

function restorePreservedReceipts(
  tickers: Map<string, TickerRecord>,
  changed: TickerRecord[],
  preservedReceipts: ReadonlyMap<string, MergedLots>,
) {
  for (const [tickerKey, preserved] of preservedReceipts) {
    const existing = tickers.get(tickerKey);
    if (!existing) continue;
    const nextMergedLots = applyPreservedReceipts(existing.metadata.mergedLots, preserved);
    if (!nextMergedLots) continue;
    const updated: TickerRecord = {
      ...existing,
      metadata: { ...existing.metadata, mergedLots: nextMergedLots },
    };
    tickers.set(tickerKey, updated);
    const at = changed.findIndex((record) => record.metadata.ticker === tickerKey);
    if (at >= 0) changed[at] = updated;
    else changed.push(updated);
  }
}
