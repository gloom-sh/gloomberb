import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { compatibleVenues, portfolioVenue } from "../utils/portfolio-venue";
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

// A source describes a saved rate. Older devices can omit it without editing a holding.
function holdingTerms(position: TickerPosition) {
  return sanitizePosition({ ...position, costFxSource: undefined, costFxDate: undefined });
}

/** Older snapshots can strip the origins of an entire group of identical lots.
 * Restore them one for one only if the group is intact. After a sale we cannot
 * tell which purchase survived. For newer snapshots, an explicit origin
 * that still matches the baseline must not undo a local provenance edit. */
function restoreLotSources(
  local: readonly TickerPosition[], received: TickerPosition[], baseline: readonly TickerPosition[],
): TickerPosition[] {
  type Group = { originals: TickerPosition[]; previous: TickerPosition[]; incoming: TickerPosition[]; index: number };
  const groups = new Map<string, Group>();
  const key = (lot: TickerPosition) => JSON.stringify(holdingTerms(lot));
  for (const lot of local) {
    if (lot.broker !== "manual" || !lot.costFxRate) continue;
    const id = key(lot);
    const group: Group = groups.get(id) ?? { originals: [], previous: [], incoming: [], index: 0 };
    group.originals.push(lot);
    groups.set(id, group);
  }
  for (const lot of baseline) groups.get(key(lot))?.previous.push(lot);
  for (const lot of received) groups.get(key(lot))?.incoming.push(lot);
  const origin = (lot: TickerPosition) => [lot.costFxSource, lot.costFxDate];
  for (const [id, { previous, incoming, originals }] of groups) {
    if (incoming.length !== originals.length) groups.delete(id);
    else if (incoming.some((lot) => lot.costFxSource)
      && !sameAsStored(previous.map(origin), incoming.map(origin))) {
      if (originals.some((lot) => lot.costFxSource)
        && !sameAsStored(originals.map(origin), incoming.map(origin))
        && (!sameAsStored(previous.map(origin), originals.map(origin))
          || incoming.some((lot) => !lot.costFxSource))) {
        throw new Error("Review conflicting purchase FX origins before syncing.");
      }
      groups.delete(id);
    }
  }
  return received.map((lot) => {
    const group = groups.get(key(lot));
    if (!group) return lot;
    const original = group.originals[group.index++]!;
    return original.costFxSource
      ? { ...lot, costFxSource: original.costFxSource, costFxDate: original.costFxDate } : lot;
  });
}

/** One portfolio's part of a ticker: whether it lists the ticker, and the positions it holds in it. */
function holdingIn(positions: readonly TickerPosition[], links: readonly unknown[], portfolioId: string) {
  return {
    linked: links.includes(portfolioId),
    positions: positions.filter((position) => position.portfolio === portfolioId).map(holdingTerms),
  };
}

/** Without a shared baseline, keep both devices' manual lots, matching identical copies one for one. */
function mergeUntrackedManualPositions(local: TickerPosition[], pulled: TickerPosition[]): TickerPosition[] {
  const unmatched = new Map<string, number>();
  for (const position of local) {
    const key = JSON.stringify(holdingTerms(position));
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const merged = [...local];
  for (const position of pulled) {
    const key = JSON.stringify(holdingTerms(position));
    const count = unmatched.get(key) ?? 0;
    if (count > 0) unmatched.set(key, count - 1);
    else merged.push(position);
  }
  return merged;
}

export interface PulledTickersMerge {
  lastSyncedTickers: Map<string, Record<string, unknown>> | null;
  /** This device's live broker portfolios, each with the side holding its latest broker sync. */
  brokerPortfolios: ReadonlyMap<string, "local" | "pulled">;
  known: KnownBrokerHoldings;
  /** Connections kept on this device: their portfolios' holdings here outlast any pull. */
  localOnly: LocalOnlyScope | null;
}

/** Which side holds the latest sync of each live broker portfolio. */
export function latestBrokerPortfolioSyncs(
  atPullStart: AppConfig,
  live: AppConfig,
  pulledPortfolios: unknown,
): Map<string, "local" | "pulled"> {
  const pulledSyncedAt = new Map<string, number>();
  for (const portfolio of Array.isArray(pulledPortfolios) ? pulledPortfolios : []) {
    if (isRecord(portfolio) && typeof portfolio.id === "string" && isFiniteNumber(portfolio.lastSyncedAt)) {
      pulledSyncedAt.set(portfolio.id, portfolio.lastSyncedAt);
    }
  }
  const sides = new Map<string, "local" | "pulled">();
  for (const portfolio of live.portfolios) {
    if (!getBrokerInstance(live.brokerInstances, portfolio.brokerInstanceId)) continue;
    const localSyncedAt = atPullStart.portfolios.find((entry) => entry.id === portfolio.id)?.lastSyncedAt;
    // Never synced here: its positions merge like a manual portfolio's.
    if (!isFiniteNumber(localSyncedAt)) continue;
    const pulled = pulledSyncedAt.get(portfolio.id);
    // Later than this device's copy, and than a sync here that ended while the pull was out.
    const pulledIsLater = pulled !== undefined
      && pulled > localSyncedAt
      && pulled >= (isFiniteNumber(portfolio.lastSyncedAt) ? portfolio.lastSyncedAt : 0);
    sides.set(portfolio.id, pulledIsLater ? "pulled" : "local");
  }
  return sides;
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
  const baseline = merge.lastSyncedTickers?.get(String(pulled.ticker));
  // Nothing to compare with (no copy here, or this device never synced): the pull is taken.
  const comparable = !!local && !!merge.lastSyncedTickers;
  // No copy last synced means this device never uploaded the ticker: filed
  // locally it is unsynced work, unfiled it is not something sync tracks.
  const ownFieldsEdited = comparable && (baseline
    ? !sameAsStored(tickerOwnFields(sanitizeTickerMetadata(local)), tickerOwnFields(baseline))
    : isSyncableTicker(sanitizeTickerMetadata(local)));

  const localPositions = local?.positions ?? [];
  const localLinks = local?.portfolios ?? [];
  const qualified = canonicalExchange(parsePublicTickerKey(String(pulled.ticker)).exchange ?? "");
  const localVenue = portfolioVenue(local?.exchange) || qualified;
  const remoteVenue = portfolioVenue(typeof pulled.exchange === "string" ? pulled.exchange : "") || qualified;
  const sameVenue = local && compatibleVenues(localVenue, remoteVenue)
    && compatibleVenues(qualified, localVenue) && compatibleVenues(qualified, remoteVenue);
  const agrees = (a: string | undefined, b: unknown) => !a?.trim() || typeof b !== "string" || !b.trim()
    || a.trim().toUpperCase() === b.trim().toUpperCase();
  const sameListing = sameVenue && agrees(local.isin, pulled.isin) && agrees(local.currency, pulled.currency);
  const received = Array.isArray(pulled.positions)
    ? mergeLocalBrokerPositionIdentity(localPositions, pulled.positions as TickerPosition[])
    : localPositions;
  const baselinePositions = Array.isArray(baseline?.positions) ? baseline.positions as TickerPosition[] : [];
  const pulledPositions = sameListing && received !== localPositions
    ? restoreLotSources(localPositions, received, baselinePositions) : received;
  const pulledLinks = Array.isArray(pulled.portfolios)
    ? pulled.portfolios.filter((portfolioId): portfolioId is string => typeof portfolioId === "string")
    : localLinks;
  const baselineLinks = Array.isArray(baseline?.portfolios) ? baseline.portfolios : [];

  const portfolioIds = [...new Set([
    ...localLinks, ...localPositions.map((position) => position.portfolio),
    ...pulledLinks, ...pulledPositions.map((position) => position.portfolio),
  ])];
  const positions: TickerPosition[] = [];
  const portfolios: string[] = [];
  for (const portfolioId of portfolioIds) {
    const brokerSide = merge.brokerPortfolios.get(portfolioId);
    const takePulled = merge.localOnly?.portfolioIds.has(portfolioId) ? false : brokerSide
      ? brokerSide === "pulled"
      : !comparable || sameAsStored(
        holdingIn(localPositions, localLinks, portfolioId),
        holdingIn(baselinePositions, baselineLinks, portfolioId),
      );
    if (local && comparable && !brokerSide && !merge.localOnly?.portfolioIds.has(portfolioId)
      && !takePulled && localVenue && !sameListing
      && typeof remoteVenue === "string" && canonicalExchange(remoteVenue)
      && localPositions.some((lot) => lot.portfolio === portfolioId && lot.broker === "manual")) {
      throw new Error(`Review ${local.ticker} before syncing. Its listing changed while a local holding was edited.`);
    }
    const [sidePositions, sideLinks] = takePulled ? [pulledPositions, pulledLinks] : [localPositions, localLinks];
    if (brokerSide && !merge.localOnly?.portfolioIds.has(portfolioId)) {
      // A broker's timestamp governs imported holdings, never hand-entered
      // lots. Those use the same edit comparison as a manual portfolio.
      const manualIn = (entries: readonly TickerPosition[]) => entries.filter((position) => (
        position.portfolio === portfolioId && position.broker === "manual"
      ));
      const localManual = manualIn(localPositions);
      const manualEdited = comparable && !sameAsStored(
        localManual.map(holdingTerms), manualIn(baselinePositions).map(holdingTerms),
      );
      const pulledManual = manualIn(pulledPositions);
      // First-pull matching keeps the local copies. Restore their missing
      // origins too, using the same intact-group check as the incoming side.
      const manual = !comparable ? mergeUntrackedManualPositions(
        sameListing ? restoreLotSources(pulledManual, localManual, []) : localManual, pulledManual,
      )
        : manualEdited ? localManual : pulledManual;
      positions.push(...sidePositions.filter((position) => position.portfolio === portfolioId && position.broker !== "manual"), ...manual);
      if (sideLinks.includes(portfolioId) || manual.length > 0) portfolios.push(portfolioId);
    } else {
      positions.push(...sidePositions.filter((position) => position.portfolio === portfolioId));
      if (sideLinks.includes(portfolioId)) portfolios.push(portfolioId);
    }
  }

  // Either copy can predate saved currencies. Keep the known unit only for the same listing.
  const pulledCurrency = typeof pulled.currency === "string" ? pulled.currency.trim() : "";
  const currency = ownFieldsEdited
    ? local.currency || (sameListing ? pulledCurrency : "")
    : pulledCurrency || (sameListing ? local.currency : "");
  // An unrelated local tag edit must not undo a remote rename or an explicit reset.
  const custom = { ...(ownFieldsEdited || !isRecord(pulled.custom) ? local?.custom : pulled.custom) };
  if (local && baseline && sameListing && isRecord(baseline.custom) && isRecord(pulled.custom)
    && sameAsStored(local.custom.collectionDisplayName, baseline.custom.collectionDisplayName)) {
    if ("collectionDisplayName" in pulled.custom) custom.collectionDisplayName = pulled.custom.collectionDisplayName;
    else delete custom.collectionDisplayName;
  }
  const record: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ...(ownFieldsEdited ? local : { ...local, ...pulled }),
      custom,
      currency,
      positions,
      portfolios,
      broker_contracts: local?.broker_contracts ?? [],
    }),
  };
  return clearLeftoverBrokerHoldings(record, merge.known) ?? record;
}

/**
 * A ticker the pull did not carry: without what removed broker profiles left, and without positions in
 * a broker portfolio whose later sync elsewhere no longer reports the ticker.
 */
export function withoutUnpulledHoldings(ticker: TickerRecord, merge: PulledTickersMerge): TickerRecord | null {
  const sold = (portfolioId: string) => merge.brokerPortfolios.get(portfolioId) === "pulled";
  const { metadata } = ticker;
  const positions = metadata.positions.filter((position) => position.broker === "manual" || !sold(position.portfolio));
  const held = new Set(positions.map((position) => position.portfolio));
  const portfolios = metadata.portfolios.filter((portfolioId) => held.has(portfolioId) || !sold(portfolioId));
  const kept = positions.length === metadata.positions.length && portfolios.length === metadata.portfolios.length
    ? ticker
    : { ...ticker, metadata: { ...metadata, positions, portfolios } };
  const cleaned = clearLeftoverBrokerHoldings(kept, merge.known) ?? kept;
  return cleaned === ticker ? null : cleaned;
}
