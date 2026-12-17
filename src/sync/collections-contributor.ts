import { saveConfigImmediately } from "../state/config-save-scheduler";
import type { AppConfig } from "../types/config";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { ManualLotConflict, type SyncContributor } from "./types";
import { stableStringify } from "../utils/hash";
import { isFiniteNumber, isRecord, recordOrNull } from "../utils/guards";
import { withoutMissingWatchlists } from "../portfolio/mutations";
import { mergeSuffixedListings, moveTargetWeights } from "../portfolio/suffixed-listings";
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
  brokerSyncStamps,
  acceptedManualBaseline,
  checkManualLots,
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

// A pull dispatches all rows together before saving them one at a time.
// A failed write must be retried even when memory already matches the cloud.
const pendingSaves = new WeakSet<TickerRecord>();

/** When a deletion removed the row itself, the known holding still needs a
 * three-way comparison against the incoming manual lots. */
function deletedHolding(previous: Record<string, unknown> | undefined): TickerRecord | undefined {
  if (!Array.isArray(previous?.positions) || !previous.positions.some((lot) => lot.broker === "manual")) return;
  return { metadata: hydrateTickerMetadata({ ...previous, positions: [], portfolios: [], watchlists: [] }) };
}

/** Resolve ambiguous aliases per portfolio, preserving imported positions
 * and unrelated purchases. A choice applies only to the two reviewed rows. */
function reviewAliases(
  previous: ReadonlyMap<string, TickerRecord>, projected: Map<string, TickerRecord>,
  choice: PulledTickersMerge["manualLotChoice"], changed?: TickerRecord[],
): void {
  checkListingOverlap(previous, [...projected.values()], "before", choice && ((a, b) => {
    const [left, right] = previous.has(a.ticker) ? [a.ticker, b.ticker] : [b.ticker, a.ticker];
    const manual = (key: string) => projected.get(key)!.metadata.positions.filter((lot) => lot.broker === "manual");
    for (const id of new Set(manual(left).map((lot) => lot.portfolio))) {
      const here = manual(left).filter((lot) => lot.portfolio === id);
      const there = manual(right).filter((lot) => lot.portfolio === id);
      if (!there.length) continue;
      const identity = (symbol: string) => {
        const { exchange, currency, isin } = projected.get(symbol)!.metadata;
        return [symbol, exchange, currency, isin];
      };
      const key = stableStringify(["aliases", identity(left), identity(right), id, here, there]);
      const side = choice(key, id);
      if (!side) throw new ManualLotConflict(key, left, id, here, there, [left, right]);
      const [keep, drop] = side === "local" ? [left, right] : [right, left];
      const row = projected.get(drop)!;
      const positions = row.metadata.positions.filter((lot) => lot.broker !== "manual" || lot.portfolio !== id);
      const portfolios = positions.some((lot) => lot.portfolio === id)
        ? row.metadata.portfolios : row.metadata.portfolios.filter((value) => value !== id);
      // The selected alias may migrate back into this row. Its old
      // receipts must not consume the purchases the user just selected.
      const mergedLots = row.metadata.mergedLots && { ...row.metadata.mergedLots };
      if (mergedLots?.[keep]) {
        mergedLots[keep] = mergedLots[keep].filter((receipt) => !receipt.startsWith("[" + JSON.stringify(id) + ","));
      }
      const updated = { metadata: { ...row.metadata, positions, portfolios, mergedLots } };
      projected.set(drop, updated);
      if (changed) {
        const index = changed.indexOf(row);
        if (index < 0) changed.push(updated);
        else changed[index] = updated;
      }
    }
  }));
}

const collectionRows: SyncContributor = {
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
  preflight: (payload, { state, baselineState, baselinePayload, manualLotChoice }) => {
    if (!isRecord(payload) || !Array.isArray(payload.tickers)) return;
    const merge = {
      lastSyncedTickers: lastSyncedTickersById(baselinePayload),
      brokerPortfolios: latestBrokerPortfolioSyncs(baselineState.config, state.config, payload.portfolios),
      localOnly: localOnlyScope(state.config),
      manualLotChoice,
    };
    const projected = new Map(state.tickers);
    const known = knownBrokerHoldings(state.config);
    const present = new Map<string, Record<string, unknown>>();
    for (const row of payload.tickers) {
      if (!isRecord(row) || typeof row.ticker !== "string") continue;
      present.set(row.ticker, row);
      const local = state.tickers.get(row.ticker) ?? deletedHolding(merge.lastSyncedTickers?.get(row.ticker));
      if (local) checkManualLots(local, row, merge);
      if (/^(?:(?:SH|SZ|HK)\.?)?\d/i.test(row.ticker)) projected.set(row.ticker, mergePulledTicker(local, row, { ...merge, known }));
    }
    for (const [key, ticker] of state.tickers) {
      if (present.has(key)) continue;
      const kept = withoutUnpulledHoldings(ticker, { ...merge, known }, present);
      if (kept) projected.set(key, kept);
    }
    reviewAliases(state.tickers, projected, manualLotChoice);
  },
  apply: async (payload, { snapshot, baselinePayload, baselineState, getState, isCurrent, dispatch, tickerRepository, manualLotChoice }) => {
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
      manualLotChoice,
      lastSyncedTickers: pulledTickers ? lastSyncedTickersById(baselinePayload) : null,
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
    // Tickers here and pulled ones drop the ids of any watchlist that is gone
    // (removed elsewhere, or deleted by an older build that left its id on the
    // tickers), so this device never pushes them back.
    const watchlistIds = new Set(state.config.watchlists.map((watchlist) => watchlist.id));

    // Merged and handed to the app in one go, with no wait in between, so a
    // broker sync committing meanwhile is not overwritten with an older row.
    const nextTickers = new Map(state.tickers);
    const changed: TickerRecord[] = [];
    const pulledSymbols = new Map<string, Record<string, unknown>>();
    for (const rawTicker of pulledTickers ?? []) {
      if (!isRecord(rawTicker) || typeof rawTicker.ticker !== "string") continue;
      pulledSymbols.set(rawTicker.ticker, rawTicker);
      const current = state.tickers.get(rawTicker.ticker);
      const here = current ?? deletedHolding(merge.lastSyncedTickers?.get(rawTicker.ticker));
      const record = withoutMissingWatchlists(mergePulledTicker(here, rawTicker, merge), watchlistIds);
      if (current ? !pendingSaves.has(current) && sameAsStored(record.metadata, hydrateTickerMetadata({ ...current.metadata }))
        : !isSyncableTicker(record.metadata)) continue;
      nextTickers.set(record.metadata.ticker, record);
      changed.push(record);
    }
    for (const ticker of state.tickers.values()) {
      if (pulledSymbols.has(ticker.metadata.ticker)) continue;
      const kept = withoutUnpulledHoldings(ticker, merge, pulledSymbols) ?? ticker;
      const next = withoutMissingWatchlists(kept, watchlistIds);
      if (next === ticker && !pendingSaves.has(ticker)) continue;
      nextTickers.set(next.metadata.ticker, next);
      changed.push(next);
    }
    if (changed.length) reviewAliases(state.tickers, nextTickers, manualLotChoice, changed);
    const suffixed = mergePulledSuffixedListings(nextTickers, changed, state.config);
    if (changed.length === 0 && !suffixed.config) return;
    for (const record of changed) pendingSaves.add(record);
    if (suffixed.config) dispatch({ type: "SET_CONFIG", config: suffixed.config });
    if (changed.length > 0) dispatch({ type: "SET_TICKERS", tickers: nextTickers });
    // The moved targets first, so a stop before the rows strands none on an emptied key.
    if (suffixed.config) await saveConfigImmediately(suffixed.config);
    // Written one at a time, so an edit or a broker sync can replace a row before its turn.
    for (const record of changed) {
      if (!isCurrent()) return;
      if (getState().tickers.get(record.metadata.ticker) !== record) continue;
      await tickerRepository.saveTicker(record);
    }
  },
};

export const coreCollectionsSyncContributor: SyncContributor = {
  ...collectionRows,
  baselineAfterPull: (payload, previous, state) => {
    const incoming = lastSyncedTickersById(payload);
    if (!incoming) return previous;
    const rows = lastSyncedTickersById(previous) ?? new Map<string, Record<string, unknown>>();
    const privateIds = localOnlyScope(state.config)?.portfolioIds;
    let changed = false;
    for (const key of new Set([...rows.keys(), ...incoming.keys()])) {
      const before = rows.get(key);
      const remote = incoming.get(key);
      if (remote && !Array.isArray(remote.positions)) continue;
      const positions = acceptedManualBaseline(state.tickers.get(key), before, remote, privateIds);
      if (!positions) continue;
      // Preserve the comparison point for tags, listing identity, broker
      // holdings and other edits. Never copy the local portfolio into history.
      rows.set(key, { ...(before ?? remote), positions });
      changed = true;
    }
    return changed ? { ...recordOrNull(previous), tickers: [...rows.values()] } : previous;
  },
  apply: async (payload, context) => {
    await collectionRows.apply!(payload, context);
    if (!context.isCurrent() || !isRecord(payload)) return;
    for (const record of context.getState().tickers.values()) pendingSaves.delete(record);
    if (!context.snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID] || !Array.isArray(payload.tickers)) return;
    const { config } = context.getState();
    const pulled = Array.isArray(payload.portfolios) ? payload.portfolios
      : recordOrNull(context.snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID]?.payload)?.portfolios;
    if (!Array.isArray(pulled)) return;
    const scope = localOnlyScope(config);
    const sides = latestBrokerPortfolioSyncs(context.baselineState.config, config, pulled);
    const stamps = brokerSyncStamps(pulled);
    const portfolios = config.portfolios.map((portfolio) => {
      const stamp = stamps.get(portfolio.id);
      if (scope?.portfolioIds.has(portfolio.id) || sides.get(portfolio.id) !== "pulled"
        || !isFiniteNumber(stamp) || stamp === portfolio.lastSyncedAt) return portfolio;
      return { ...portfolio, lastSyncedAt: stamp };
    });
    if (portfolios.every((p, index) => p === config.portfolios[index])) return;
    const next = { ...config, portfolios };
    context.dispatch({ type: "SET_CONFIG", config: next });
    await saveConfigImmediately(next);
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
): { config: AppConfig | null } {
  const merged = mergeSuffixedListings([...tickers.values()]);
  if (!merged) return { config: null };
  for (const row of merged.saves) {
    tickers.set(row.metadata.ticker, row);
    const at = changed.findIndex((record) => record.metadata.ticker === row.metadata.ticker);
    if (at >= 0) changed[at] = row;
    else changed.push(row);
  }
  for (const kept of merged.keptCustom) log.info("sync.suffixed-listing.custom-kept", kept);
  const next = moveWatchlistGroupSymbols(moveTargetWeights(config, merged.moved), merged.moved);
  return { config: next === config ? null : next };
}
