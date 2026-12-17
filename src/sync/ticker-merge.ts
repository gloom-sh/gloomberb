import { canonicalExchange } from "../utils/exchanges";
import { stableStringify } from "../utils/hash";
import type { AppConfig } from "../types/config";
import type { TickerPosition, TickerRecord } from "../types/ticker";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { isFiniteNumber, isRecord } from "../utils/guards";
import { getBrokerInstance } from "../utils/broker-instances";
import {
  clearLeftoverBrokerHoldings,
  type KnownBrokerHoldings,
} from "../brokers/broker-portfolio-sync";
import { ManualLotConflict, type ManualLotSide } from "./types";
import type { LocalOnlyScope } from "./local-only";
import { mergeLocalBrokerPositionIdentity } from "./broker-identity";
import { sanitizePosition } from "./sanitize";
import { isSyncableTicker, sanitizeTickerMetadata } from "./ticker-payload";

export function lastSyncedTickersById(baselinePayload: unknown): Map<string, Record<string, unknown>> | null {
  if (!isRecord(baselinePayload) || !Array.isArray(baselinePayload.tickers)) return null;
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of baselinePayload.tickers) {
    if (isRecord(entry) && typeof entry.ticker === "string") byId.set(entry.ticker, entry);
  }
  return byId;
}

/** Compared as stored. */
export function sameAsStored(left: unknown, right: unknown): boolean {
  const stored = (value: unknown) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
  return stableStringify(stored(left)) === stableStringify(stored(right));
}

/** A ticker's own fields. */
function tickerOwnFields(metadata: Record<string, unknown>): Record<string, unknown> {
  const { quote: _quote, positions: _positions, portfolios: _portfolios, ...rest } = metadata;
  return rest;
}

/** One portfolio's part of a ticker: whether it lists the ticker, and the positions it holds in it. */
function holdingIn(positions: readonly TickerPosition[], links: readonly unknown[], portfolioId: string) {
  return {
    linked: links.includes(portfolioId),
    positions: positions.filter((position) => position.portfolio === portfolioId).map(sanitizePosition),
  };
}

/** Without a shared baseline, keep both devices' manual lots, matching identical copies one for one. */
function mergeUntrackedManualPositions(local: TickerPosition[], pulled: TickerPosition[]): TickerPosition[] {
  const unmatched = new Map<string, number>();
  for (const position of local) {
    const key = JSON.stringify(sanitizePosition(position));
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const merged = [...local];
  for (const position of pulled) {
    const key = JSON.stringify(sanitizePosition(position));
    const count = unmatched.get(key) ?? 0;
    if (count > 0) unmatched.set(key, count - 1);
    else merged.push(position);
  }
  return merged;
}

export interface PulledTickersMerge {
  manualLotChoice?: (key: string) => ManualLotSide | undefined;
  lastSyncedTickers: Map<string, Record<string, unknown>> | null;
  /** Broker portfolios, including accounts linked only on another device, each with the side holding its latest broker sync. */
  brokerPortfolios: ReadonlyMap<string, "local" | "pulled">;
  known: KnownBrokerHoldings;
  /** Connections kept on this device: their portfolios' holdings here outlast any pull. */
  localOnly: LocalOnlyScope | null;
}

export function brokerSyncStamps(pulledPortfolios: unknown): Map<string, number> {
  const pulledSyncedAt = new Map<string, number>();
  for (const portfolio of Array.isArray(pulledPortfolios) ? pulledPortfolios : []) {
    if (isRecord(portfolio) && typeof portfolio.id === "string" && isFiniteNumber(portfolio.lastSyncedAt)) {
      pulledSyncedAt.set(portfolio.id, portfolio.lastSyncedAt);
    }
  }
  return pulledSyncedAt;
}

/** Which side holds the latest sync of each broker portfolio. */
export function latestBrokerPortfolioSyncs(
  atPullStart: AppConfig,
  live: AppConfig,
  pulledPortfolios: unknown,
): Map<string, "local" | "pulled"> {
  const pulledSyncedAt = brokerSyncStamps(pulledPortfolios);
  const sides = new Map<string, "local" | "pulled">();
  for (const portfolio of live.portfolios) {
    // A receiving device has the stable portfolio id and broker id, but
    // sanitizePortfolio intentionally strips the local connection.
    if (!portfolio.brokerId && !getBrokerInstance(live.brokerInstances, portfolio.brokerInstanceId)) continue;
    const localSyncedAt = atPullStart.portfolios.find((entry) => entry.id === portfolio.id)?.lastSyncedAt;
    const pulled = pulledSyncedAt.get(portfolio.id);
    if (!isFiniteNumber(localSyncedAt) && !isFiniteNumber(portfolio.lastSyncedAt) && pulled === undefined) continue;
    // Later than this device's copy, and than a sync here that ended while the pull was out.
    const pulledIsLater = pulled !== undefined
      && (!isFiniteNumber(localSyncedAt) || pulled > localSyncedAt)
      && pulled >= (isFiniteNumber(portfolio.lastSyncedAt) ? portfolio.lastSyncedAt : 0);
    sides.set(portfolio.id, pulledIsLater ? "pulled" : "local");
  }
  return sides;
}

/** Older snapshots omitted the unit of a bond price. Restore it only for the
 * same listing and matching purchase terms, independently of live broker marks. */
function sameBasisListing(local: TickerRecord["metadata"], remote: Record<string, unknown>): boolean {
  return !(remote.exchange && local.exchange && canonicalExchange(String(remote.exchange)) !== canonicalExchange(local.exchange))
    && !(remote.isin && local.isin && remote.isin !== local.isin)
    && !(remote.currency && local.currency && remote.currency !== local.currency)
    && !(remote.assetCategory && local.assetCategory && remote.assetCategory !== local.assetCategory);
}

function withLocalPriceBasis(local: TickerRecord["metadata"], remote: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(remote.positions) || !local.positions.some((lot) => lot.priceBasis) || !sameBasisListing(local, remote)) return remote;
  return { ...remote, positions: restorePriceBasis(local.positions, remote.positions) };
}

function restorePriceBasis(source: TickerPosition[], target: TickerPosition[]): TickerPosition[] {
  const key = (lot: TickerPosition) => JSON.stringify([
    lot.portfolio, lot.broker, lot.side, lot.shares, lot.avgCost, lot.currency, lot.dateAcquired,
    lot.multiplier, lot.costFxRate, lot.costFxCurrency,
  ]);
  const basis = new Map<string, TickerPosition["priceBasis"]>();
  for (const lot of source) {
    const id = key(lot);
    basis.set(id, basis.has(id) && basis.get(id) !== lot.priceBasis ? undefined : lot.priceBasis);
  }
  return target.map((lot) => {
    const priceBasis = basis.get(key(lot));
    return lot.priceBasis === undefined && priceBasis ? { ...lot, priceBasis } : lot;
  });
}

/** Only advance groups that actually adopted the cloud purchase terms. An
 * unsent edit in another portfolio, or a lot moved to a different listing
 * key during migration, must not become the next comparison point. */
export function acceptedManualBaseline(
  current: TickerRecord | undefined, previous: Record<string, unknown> | undefined,
  remote: Record<string, unknown> | undefined, privateIds?: ReadonlySet<string>,
): TickerPosition[] | null {
  const prior: TickerPosition[] = Array.isArray(previous?.positions) ? previous.positions : [];
  const received = remote && current ? withLocalPriceBasis(current.metadata, remote) : remote;
  const incoming: TickerPosition[] = Array.isArray(received?.positions) ? received.positions : [];
  const manual = (lots: TickerPosition[]) => lots.filter((lot) => lot.broker === "manual");
  const here = manual(current?.metadata.positions ?? []);
  const base = manual(prior);
  const there = manual(incoming);
  const changed = new Set<string>();
  for (const id of new Set([...base, ...there].map((lot) => lot.portfolio))) {
    if (privateIds?.has(id)) continue;
    const pulled = holdingIn(there, [], id);
    if (!sameAsStored(holdingIn(base, [], id), pulled) && sameAsStored(holdingIn(here, [], id), pulled)) changed.add(id);
  }
  if (!changed.size) return null;
  return [
    ...prior.filter((lot) => lot.broker !== "manual" || !changed.has(lot.portfolio)),
    ...there.filter((lot) => changed.has(lot.portfolio)),
  ];
}

/** A known snapshot with no row means the holding started empty. Without
 * history, a watchlist alone still provides no evidence of a sale. */
function manualLotSide(
  local: TickerRecord["metadata"],
  pulled: Record<string, unknown>,
  baseline: Record<string, unknown> | undefined,
  portfolioId: string,
  merge: Pick<PulledTickersMerge, "lastSyncedTickers" | "manualLotChoice">,
): ManualLotSide | undefined {
  if (!Array.isArray(pulled.positions)) return;
  const manual = (lots: TickerPosition[]) => holdingIn(
    lots.filter((lot) => lot.broker === "manual"), [], portfolioId,
  ).positions;
  const here = manual(local.positions);
  const there = manual(pulled.positions);
  if (sameAsStored(here, there)) return;
  const base = manual(Array.isArray(baseline?.positions) ? baseline.positions : []);
  if (sameAsStored(here, base)) return "pulled";
  if (sameAsStored(there, base)) return "local";

  // Counts cannot distinguish an edit from a sale followed by a purchase.
  const key = stableStringify([local.ticker, portfolioId, local.exchange, pulled.exchange, local.isin, pulled.isin,
    local.currency, pulled.currency, !!merge.lastSyncedTickers, base, here, there]);
  const choice = merge.manualLotChoice?.(key);
  if (choice) return choice;
  throw new ManualLotConflict(key, local.ticker, portfolioId, here, there);
}

export function checkManualLots(
  current: TickerRecord,
  pulled: Record<string, unknown>,
  merge: Pick<PulledTickersMerge, "lastSyncedTickers" | "manualLotChoice" | "localOnly" | "brokerPortfolios">,
): void {
  const local = current.metadata;
  const previous = merge.lastSyncedTickers?.get(local.ticker);
  const baseline = previous && withLocalPriceBasis(local, previous);
  const remote = withLocalPriceBasis(local, pulled);
  const ids = new Set([...local.positions, ...Array.isArray(remote.positions) ? remote.positions : []]
    .filter((lot) => lot.broker === "manual").map((lot) => lot.portfolio));
  for (const id of ids) {
    if (merge.localOnly?.portfolioIds.has(id)) continue;
    if (!merge.lastSyncedTickers && merge.brokerPortfolios.has(id)) continue;
    manualLotSide(local, remote, baseline, id, merge);
  }
}

/**
 * A pulled ticker merged with this device's, portfolio by portfolio: this device's part in a portfolio
 * stays when it changed it since it last synced, a live broker portfolio goes to the side with its latest sync, and the rest comes from the pull.
 */
export function mergePulledTicker(
  current: TickerRecord | undefined,
  pulled: Record<string, unknown>,
  merge: PulledTickersMerge,
): TickerRecord {
  const local = current?.metadata;
  const previous = merge.lastSyncedTickers?.get(String(pulled.ticker));
  const baseline = local && previous ? withLocalPriceBasis(local, previous) : previous;
  if (local) pulled = withLocalPriceBasis(local, pulled);
  // Without a baseline, different manual lots cannot safely replace each other.
  const comparable = !!local && !!merge.lastSyncedTickers;
  // No copy last synced means this device never uploaded the ticker: filed
  // locally it is unsynced work, unfiled it is not something sync tracks.
  const ownFieldsEdited = comparable && (baseline
    ? !sameAsStored(tickerOwnFields(sanitizeTickerMetadata(local)), tickerOwnFields(baseline))
    : isSyncableTicker(sanitizeTickerMetadata(local)));

  const localPositions = local?.positions ?? [];
  const localLinks = local?.portfolios ?? [];
  const pulledPositions = Array.isArray(pulled.positions)
    ? mergeLocalBrokerPositionIdentity(localPositions, pulled.positions as TickerPosition[])
    : localPositions;
  const pulledLinks = Array.isArray(pulled.portfolios)
    ? pulled.portfolios.filter((portfolioId): portfolioId is string => typeof portfolioId === "string")
    : localLinks;
  const baselinePositions = Array.isArray(baseline?.positions) ? baseline.positions as TickerPosition[] : [];
  const baselineLinks = Array.isArray(baseline?.portfolios) ? baseline.portfolios : [];

  const portfolioIds = [...new Set([
    ...localLinks, ...localPositions.map((position) => position.portfolio),
    ...pulledLinks, ...pulledPositions.map((position) => position.portfolio),
  ])];
  const positions: TickerPosition[] = [];
  const portfolios: string[] = [];
  for (const portfolioId of portfolioIds) {
    // Unstamped imports still merge independently of a manual-lot decision.
    const imports = (lots: TickerPosition[]) => lots.filter((lot) => lot.portfolio === portfolioId && lot.broker !== "manual");
    const stamped = merge.brokerPortfolios.get(portfolioId);
    let brokerSide = stamped;
    if (!stamped && (imports(localPositions).length || imports(pulledPositions).length)) {
      const edited = comparable && !sameAsStored(
        imports(localPositions).map(sanitizePosition), imports(baselinePositions).map(sanitizePosition),
      );
      brokerSide = edited ? "local" : "pulled";
    }
    const localOnly = merge.localOnly?.portfolioIds.has(portfolioId);
    // A first broker pull with no history already unions manual purchases.
    const manualSide = local && !localOnly && (comparable || !stamped)
      ? manualLotSide(local, pulled, baseline, portfolioId, merge) : undefined;
    const takePulled = localOnly ? false : brokerSide
      ? brokerSide === "pulled"
      : manualSide ? manualSide === "pulled"
      : !comparable || sameAsStored(
        holdingIn(localPositions, localLinks, portfolioId),
        holdingIn(baselinePositions, baselineLinks, portfolioId),
      );
    const [sidePositions, sideLinks] = takePulled ? [pulledPositions, pulledLinks] : [localPositions, localLinks];
    if (brokerSide && !merge.localOnly?.portfolioIds.has(portfolioId)) {
      // A broker's timestamp governs imported holdings, never hand-entered
      // lots. Those use the same edit comparison as a manual portfolio.
      const manualIn = (entries: readonly TickerPosition[]) => entries.filter((position) => (
        position.portfolio === portfolioId && position.broker === "manual"
      ));
      const localManual = manualIn(localPositions);
      const manualEdited = comparable && !sameAsStored(
        localManual.map(sanitizePosition), manualIn(baselinePositions).map(sanitizePosition),
      );
      const pulledManual = manualIn(pulledPositions);
      const manual = manualSide === "local" ? localManual : manualSide === "pulled" ? pulledManual
        : !comparable ? mergeUntrackedManualPositions(localManual, pulledManual)
        : manualEdited ? localManual : pulledManual;
      // Equal broker stamps prefer local imports. A missing price unit
      // can still be filled from the same purchase on a newer client.
      const imported = !takePulled && local && sameBasisListing(local, pulled)
        && pulledPositions.some((lot) => lot.priceBasis)
        ? restorePriceBasis(imports(pulledPositions), imports(sidePositions)) : imports(sidePositions);
      positions.push(...imported, ...manual);
      const links = manualSide === "local" ? localLinks : manualSide === "pulled" ? pulledLinks : sideLinks;
      if (imported.length || manual.length || links.includes(portfolioId)) portfolios.push(portfolioId);
    } else {
      positions.push(...sidePositions.filter((position) => position.portfolio === portfolioId));
      if (sideLinks.includes(portfolioId)) portfolios.push(portfolioId);
    }
  }

  // Either copy can predate saved currencies. Keep the known unit only for the same listing.
  const localVenue = canonicalExchange(local?.exchange);
  const remoteVenue = pulled.exchange ?? local?.exchange;
  const sameVenue = local && !!localVenue && typeof remoteVenue === "string" && canonicalExchange(remoteVenue) === localVenue;
  const pulledCurrency = typeof pulled.currency === "string" ? pulled.currency.trim() : "";
  const currency = ownFieldsEdited
    ? local.currency || (sameVenue ? pulledCurrency : "")
    : pulledCurrency || (sameVenue ? local.currency : "");
  const record: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ...(ownFieldsEdited ? local : { ...local, ...pulled }),
      currency,
      positions,
      portfolios,
      // With no shared row, independent watchlist additions can coexist with a purchase.
      ...(!baseline && local && Array.isArray(pulled.watchlists)
        ? { watchlists: [...new Set([...local.watchlists, ...pulled.watchlists])] } : {}),
      broker_contracts: local?.broker_contracts ?? [],
    }),
  };
  return clearLeftoverBrokerHoldings(record, merge.known) ?? record;
}

/**
 * A ticker the pull did not carry: without what removed broker profiles left, and without positions in
 * a broker portfolio whose later sync elsewhere no longer reports the ticker.
 */
export function withoutUnpulledHoldings(
  ticker: TickerRecord, merge: PulledTickersMerge, present: ReadonlyMap<string, Record<string, unknown>>,
): TickerRecord | null {
  const sold = (portfolioId: string) => merge.brokerPortfolios.get(portfolioId) === "pulled";
  const { metadata } = ticker;
  // A complete snapshot omits a ticker when its final holding was removed.
  // Only previously shared manual lots establish a deletion. A local first
  // purchase, a private account and a payload without history are untouched.
  const baseline = merge.lastSyncedTickers?.get(metadata.ticker);
  const removed = new Set<string>();
  if (baseline && Array.isArray(baseline.positions)) {
    const empty = { ...baseline, positions: [], portfolios: [] };
    const previous = withLocalPriceBasis(metadata, baseline);
    for (const id of new Set((baseline.positions as TickerPosition[]).filter((lot) => lot.broker === "manual").map((lot) => lot.portfolio))) {
      if (merge.localOnly?.portfolioIds.has(id)) continue;
      // Older devices still use the key on the migration receipt. Leave the
      // destination intact for the replay and overlap checks below.
      const legacy = Object.keys(metadata.mergedLots ?? {}).some((key) => {
        const lots = present.get(key)?.positions;
        return Array.isArray(lots) && lots.some((lot) => lot.portfolio === id && lot.broker === "manual");
      });
      if (legacy) continue;
      if (manualLotSide(metadata, empty, previous, id, merge) !== "local") removed.add(id);
    }
  }
  const positions = metadata.positions.filter((position) => position.broker === "manual"
    ? !removed.has(position.portfolio) : !sold(position.portfolio));
  const held = new Set(positions.map((position) => position.portfolio));
  const portfolios = metadata.portfolios.filter((id) => held.has(id) || (!sold(id) && !removed.has(id)));
  const kept = positions.length === metadata.positions.length && portfolios.length === metadata.portfolios.length
    ? ticker
    : { ...ticker, metadata: { ...metadata, positions, portfolios } };
  const cleaned = clearLeftoverBrokerHoldings(kept, merge.known) ?? kept;
  return cleaned === ticker ? null : cleaned;
}
