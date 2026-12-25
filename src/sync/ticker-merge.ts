import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { compatibleVenues, portfolioVenue } from "../utils/portfolio-venue";
import { fnv1aHashString, stableStringify } from "../utils/hash";
import { lotFingerprint, mergedLotPortfolio } from "../portfolio/suffixed-listings";
import type { AppConfig } from "../types/config";
import type { TickerPosition, TickerRecord } from "../types/ticker";
import { hydrateTickerMetadata, normalizeStoredPositions } from "../tickers/metadata";
import { isFiniteNumber, isRecord, recordOrNull } from "../utils/guards";
import { getBrokerInstance } from "../utils/broker-instances";
import {
  clearLeftoverBrokerHoldings,
  type KnownBrokerHoldings,
} from "../brokers/broker-portfolio-sync";
import { isLocalOnlyPortfolio, type LocalOnlyScope } from "./local-only";
import { mergeLocalBrokerPositionIdentity } from "./broker-identity";
import { mergeMemberships } from "./collection-merge";
import { sanitizePosition } from "./sanitize";
import { isSyncableTicker, sanitizeTickerMetadata } from "./ticker-payload";
import type { ManualLotAdoptionCheckpoint, ManualLotPortfolioOverride } from "./manual-lot-conflicts";
import type { UnreadRows } from "./unread-rows";

export function lastSyncedTickersById(baselinePayload: unknown): Map<string, Record<string, unknown>> | null {
  if (!isRecord(baselinePayload) || !Array.isArray(baselinePayload.tickers)) return null;
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of baselinePayload.tickers) {
    if (isRecord(entry) && typeof entry.ticker === "string") byId.set(entry.ticker, entry);
  }
  return byId;
}

export function asStoredJson(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/** Compared as stored. */
export function sameAsStored(left: unknown, right: unknown): boolean {
  return stableStringify(asStoredJson(left)) === stableStringify(asStoredJson(right));
}

/** A ticker's own fields (excluding per-portfolio holdings and their migration receipts, and the lists it is in). */
function tickerOwnFields(metadata: Record<string, unknown>): Record<string, unknown> {
  const { quote: _quote, positions: _positions, portfolios: _portfolios, mergedLots: _mergedLots, watchlists: _watchlists, ...rest } = metadata;
  return rest;
}

export type MergedLots = Record<string, string[]>;
type ReceiptSide = "local-only" | "local" | "pulled" | "both";
type PulledAliasLots = ReadonlyMap<string, ReadonlyMap<string, number>>;
type NativeLotsByTicker = Map<string, Map<string, number>>;
type UnpushedAliasLotsByTicker = Map<string, Map<string, Map<string, number>>>;

/** Device-local committed native provenance stored inside the saved baseline row (never sent over the wire). */
const BASELINE_NATIVE_LOTS_KEY = "__baselineNativeLots";

function readNativeLotsMap(raw: unknown): NativeLotsByTicker {
  const result: NativeLotsByTicker = new Map();
  if (!isRecord(raw)) return result;
  for (const [ticker, rawLots] of Object.entries(raw)) {
    if (!isRecord(rawLots)) continue;
    const counts = new Map<string, number>();
    for (const [lot, count] of Object.entries(rawLots)) {
      if (typeof count === "number" && Number.isInteger(count) && count >= 0) counts.set(lot, count);
    }
    if (counts.size > 0) result.set(ticker, counts);
  }
  return result;
}

/** Read committed native canonical lot provenance stored atomically inside the saved baseline payload. */
export function baselineNativeLotsFromPayload(baselinePayload: unknown): NativeLotsByTicker {
  if (!isRecord(baselinePayload)) return new Map();
  return readNativeLotsMap(baselinePayload[BASELINE_NATIVE_LOTS_KEY]);
}

/** Stable digest of a saved `core.collections` baseline's tickers and committed native provenance as stored in JSON. */
export function collectionsBaselineDigest(baselinePayload: unknown): string | null {
  if (!isRecord(baselinePayload) || !Array.isArray(baselinePayload.tickers)) return null;
  const serialized = stableStringify(asStoredJson({
    tickers: baselinePayload.tickers,
    native: baselinePayload[BASELINE_NATIVE_LOTS_KEY] ?? null,
  }));
  return `${fnv1aHashString(serialized)}:${serialized.length}`;
}

/**
 * Read pending device-local sync provenance from `core.collections` memo. When `expectedBaselineDigest`
 * is provided and the memo carries a different `baselineDigest` (for example after a fault between
 * writing the new baseline and clearing the old pending memo), stale pending state is discarded.
 */
export function readCollectionsMemo(
  raw: unknown,
  expectedBaselineDigest?: string | null,
): {
  nativeLots: NativeLotsByTicker;
  unpushedAliasLots: UnpushedAliasLotsByTicker;
  adoption: unknown;
} {
  const unpushedAliasLots: UnpushedAliasLotsByTicker = new Map();
  if (!isRecord(raw)) return { nativeLots: new Map(), unpushedAliasLots, adoption: null };
  if (expectedBaselineDigest !== undefined && "baselineDigest" in raw) {
    const storedDigest = typeof raw.baselineDigest === "string" ? raw.baselineDigest : null;
    if (storedDigest !== expectedBaselineDigest) {
      return { nativeLots: new Map(), unpushedAliasLots, adoption: null };
    }
  }
  const nativeLots = readNativeLotsMap(raw.nativeLots);
  if (isRecord(raw.unpushedAliasLots)) {
    for (const [ticker, rawAliases] of Object.entries(raw.unpushedAliasLots)) {
      if (!isRecord(rawAliases)) continue;
      const byAlias = new Map<string, Map<string, number>>();
      for (const [alias, rawLots] of Object.entries(rawAliases)) {
        if (!isRecord(rawLots)) continue;
        const counts = new Map<string, number>();
        for (const [lot, count] of Object.entries(rawLots)) {
          if (typeof count === "number" && Number.isInteger(count) && count > 0) counts.set(lot, count);
        }
        if (counts.size > 0) byAlias.set(alias, counts);
      }
      if (byAlias.size > 0) unpushedAliasLots.set(ticker, byAlias);
    }
  }
  return { nativeLots, unpushedAliasLots, adoption: raw.adoption ?? null };
}

/**
 * Compute the minimal pending device-local provenance memo to persist after a pull:
 * - `nativeLots`: native canonical counts for the current local workspace state that cannot
 *   already be inferred from `positions - mergedLots` (or that override a stale saved baseline);
 * - `unpushedAliasLots`: only before the first saved baseline, counts of alias receipts newly
 *   added during an unpushed pull so retrying the same snapshot keeps newly migrated alias lots
 *   stable without inflating native counts;
 * - `baselineDigest`: digest of the currently saved baseline so a stale pending memo left behind
 *   after a fault between writing a new baseline and clearing the memo is never misapplied.
 */
export function serializeCollectionsMemo(
  priorNative: ReadonlyMap<string, ReadonlyMap<string, number>>,
  priorBaselineNative: ReadonlyMap<string, ReadonlyMap<string, number>>,
  priorUnpushed: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, number>>>,
  beforeTickers: ReadonlyMap<string, TickerRecord>,
  afterTickers: ReadonlyMap<string, TickerRecord>,
  updatedNative: ReadonlyMap<string, ReadonlyMap<string, number>>,
  baselineTickers: ReadonlyMap<string, Record<string, unknown>> | null,
  baselineDigest: string | null = null,
  adoption: ManualLotAdoptionCheckpoint | null = null,
): Record<string, unknown> {
  const hasBaseline = baselineTickers !== null;
  const nativeLots: Record<string, Record<string, number>> = {};
  const unpushedAliasLots: Record<string, Record<string, Record<string, number>>> = {};
  for (const ticker of [...afterTickers.keys()].sort()) {
    const record = afterTickers.get(ticker)!;
    const finalMergedLots = readMergedLots(record.metadata.mergedLots);
    const wasUpdated = updatedNative.has(ticker);
    const candidate = wasUpdated ? updatedNative.get(ticker) : priorNative.get(ticker);
    const baselineRaw = baselineTickers?.get(ticker);
    const baselineNative = new Map<string, number>();
    if (baselineRaw && Array.isArray(baselineRaw.positions)) {
      const baseLots = countLotFingerprints(normalizeStoredPositions(baselineRaw.positions));
      const baseReceipts = countAllReceipts(readMergedLots(baselineRaw.mergedLots));
      for (const [lot, count] of baseLots) {
        const native = Math.max(0, count - (baseReceipts.get(lot) ?? 0));
        if (native > 0) baselineNative.set(lot, native);
      }
      const committed = priorBaselineNative.get(ticker);
      if (committed) {
        for (const [lot, count] of committed) {
          const capped = Math.min(baseLots.get(lot) ?? 0, count);
          if (capped > (baselineNative.get(lot) ?? 0)) baselineNative.set(lot, capped);
        }
      }
    }
    const nativeKeys = new Set<string>([
      ...(candidate?.keys() ?? []),
      ...(wasUpdated ? baselineNative.keys() : []),
    ]);
    if (nativeKeys.size > 0) {
      const finalLots = countLotFingerprints(normalizeStoredPositions(record.metadata.positions));
      const finalReceipts = countAllReceipts(finalMergedLots);
      const kept: Record<string, number> = {};
      for (const lot of [...nativeKeys].sort()) {
        const finalCount = finalLots.get(lot) ?? 0;
        const clamped = Math.min(finalCount, candidate?.get(lot) ?? 0);
        const inferred = Math.max(0, finalCount - (finalReceipts.get(lot) ?? 0));
        const baseNat = baselineNative.get(lot) ?? 0;
        // Persist either a masked positive native count (`clamped > inferred`) or an explicit lower
        // count overriding a stale saved baseline (`clamped < baseNat`, e.g., when a pull sold a
        // baseline native copy and consolidated a new alias copy of the same fingerprint).
        if (clamped > inferred || (clamped < baseNat && finalCount > 0)) kept[lot] = clamped;
      }
      if (Object.keys(kept).length > 0) nativeLots[ticker] = kept;
    }
    if (!hasBaseline && Object.keys(finalMergedLots).length > 0) {
      const prevByAlias = countAliasReceipts(readMergedLots(beforeTickers.get(ticker)?.metadata.mergedLots));
      const finalByAlias = countAliasReceipts(finalMergedLots);
      const keptByAlias: Record<string, Record<string, number>> = {};
      for (const alias of [...finalByAlias.keys()].sort()) {
        const finalCounts = finalByAlias.get(alias)!;
        const prevCounts = prevByAlias.get(alias);
        const priorCounts = priorUnpushed.get(ticker)?.get(alias);
        const keptLots: Record<string, number> = {};
        for (const lot of [...finalCounts.keys()].sort()) {
          const finalCount = finalCounts.get(lot)!;
          const grew = Math.max(0, finalCount - (prevCounts?.get(lot) ?? 0));
          const nextNew = Math.min(finalCount, (priorCounts?.get(lot) ?? 0) + grew);
          if (nextNew > 0) keptLots[lot] = nextNew;
        }
        if (Object.keys(keptLots).length > 0) keptByAlias[alias] = keptLots;
      }
      if (Object.keys(keptByAlias).length > 0) unpushedAliasLots[ticker] = keptByAlias;
    }
  }
  const hasNative = Object.keys(nativeLots).length > 0;
  const hasUnpushed = Object.keys(unpushedAliasLots).length > 0;
  const hasAdoption = !!adoption && Object.keys(adoption.scopes).length > 0;
  if (!hasNative && !hasUnpushed && !hasAdoption) return {};
  return {
    baselineDigest,
    ...(hasNative ? { nativeLots } : {}),
    ...(hasUnpushed ? { unpushedAliasLots } : {}),
    ...(hasAdoption ? { adoption } : {}),
  };
}

/**
 * Commit native canonical lot provenance atomically into the accepted `core.collections` baseline
 * payload and clear pending pre-commit provenance from the memo. Storing accepted provenance inside
 * the baseline row ensures a fault after writing the baseline never drops accepted native provenance.
 */
export function commitCollectionsBaseline(
  acceptedPayload: unknown,
  previousBaselinePayload: unknown,
  rawMemo: unknown,
  { unread, stored, matchedRevision }: { unread?: UnreadRows; stored?: unknown; matchedRevision?: number | null } = {},
): { baselinePayload?: unknown; memo?: Record<string, unknown> } | undefined {
  if (!isRecord(acceptedPayload)) return undefined;
  // A row this device could not read went out as the cloud had it, which it has yet to take: once read, it is behind,
  // not edited.
  const heldBack = unread?.size && Array.isArray(acceptedPayload.tickers) ? unread : undefined;
  // One that another tab saved, and this one has yet to read, was synced there: that is on record in storage alone.
  const heldBaseline = lastSyncedTickersById(stored) ? stored : previousBaselinePayload;
  if (heldBack) {
    const isUnread = (row: unknown) => isRecord(row) && typeof row.ticker === "string" && heldBack.has(row.ticker);
    const before = recordOrNull(heldBaseline)?.tickers;
    acceptedPayload = {
      ...acceptedPayload,
      tickers: [...(acceptedPayload.tickers as unknown[]).filter((row) => !isUnread(row)), ...(Array.isArray(before) ? before.filter(isUnread) : [])],
    };
  }
  const acceptedTickers = lastSyncedTickersById(acceptedPayload);
  if (!acceptedTickers) return undefined;
  const prevBaselineDigest = collectionsBaselineDigest(previousBaselinePayload);
  const { nativeLots: priorNative } = readCollectionsMemo(rawMemo, prevBaselineDigest);
  const priorBaselineNative = baselineNativeLotsFromPayload(previousBaselinePayload);
  const prevBaselineTickers = lastSyncedTickersById(previousBaselinePayload);
  const heldBaselineNative = heldBack && baselineNativeLotsFromPayload(heldBaseline);
  const committedNative: Record<string, Record<string, number>> = {};

  for (const ticker of [...acceptedTickers.keys()].sort()) {
    const acceptedRaw = acceptedTickers.get(ticker)!;
    if (!Array.isArray(acceptedRaw.positions)) continue;
    const acceptedLots = countLotFingerprints(normalizeStoredPositions(acceptedRaw.positions));
    const acceptedReceipts = countAllReceipts(readMergedLots(acceptedRaw.mergedLots));
    const isHeld = heldBack?.has(ticker) === true;
    const prevRaw = isHeld ? acceptedRaw : prevBaselineTickers?.get(ticker);
    const prevLots = prevRaw && Array.isArray(prevRaw.positions)
      ? countLotFingerprints(normalizeStoredPositions(prevRaw.positions))
      : new Map<string, number>();
    const prevReceipts = prevRaw ? countAllReceipts(readMergedLots(prevRaw.mergedLots)) : new Map<string, number>();
    const pendingMap = priorNative.get(ticker);
    const prevCommittedMap = (isHeld ? heldBaselineNative : priorBaselineNative)?.get(ticker);

    const kept: Record<string, number> = {};
    for (const lot of [...acceptedLots.keys()].sort()) {
      const acceptedCount = acceptedLots.get(lot)!;
      const acceptedReceiptCount = acceptedReceipts.get(lot) ?? 0;
      const acceptedInferred = Math.max(0, acceptedCount - acceptedReceiptCount);
      const prevCount = prevLots.get(lot) ?? 0;
      const prevReceiptCount = prevReceipts.get(lot) ?? 0;
      const prevInferred = Math.max(0, prevCount - prevReceiptCount);
      const prevNative = Math.max(
        prevInferred,
        Math.min(prevCount, prevCommittedMap?.get(lot) ?? 0),
      );
      const prevLive = Math.min(prevReceiptCount, Math.max(0, prevCount - prevNative));
      const prevSold = prevReceiptCount - prevLive;
      const inferredFromPrevSold = Math.max(0, acceptedCount - Math.max(0, acceptedReceiptCount - prevSold));
      const pending = pendingMap?.get(lot);
      const candidate = pending !== undefined
        ? Math.max(pending, inferredFromPrevSold)
        : inferredFromPrevSold;
      const clamped = Math.min(acceptedCount, candidate);
      if (clamped > acceptedInferred) kept[lot] = clamped;
    }
    if (Object.keys(kept).length > 0) committedNative[ticker] = kept;
  }

  const hasCommitted = Object.keys(committedNative).length > 0;
  const hadMemo = isRecord(rawMemo) && Object.keys(rawMemo).length > 0;
  if (!hasCommitted && !hadMemo && !heldBack) return undefined;
  const baselinePayload = hasCommitted ? { ...acceptedPayload as object, [BASELINE_NATIVE_LOTS_KEY]: committedNative } : acceptedPayload;
  return {
    ...(hasCommitted || heldBack ? { baselinePayload } : {}),
    ...(hadMemo ? { memo: memoOnNewBaseline(rawMemo, prevBaselineDigest, baselinePayload, (ticker, scope) => {
      if (heldBack?.has(ticker)) return scope;
      // The copy matched here is no answer to a push made on it, which may land yet.
      const sent = matchedRevision === undefined ? [] : waitingPushes(scope.sent, matchedRevision);
      return sent.length > 0 ? { sent } : null;
    }) } : {}),
  };
}

/** A history without the rows that are not kept with it: this device then never synced them, and their cloud copy opens anew. */
export function withoutSyncedRows(baselinePayload: unknown, rawMemo: unknown, gone: UnreadRows): { baselinePayload: unknown; memo: unknown } {
  if (!isRecord(baselinePayload) || !Array.isArray(baselinePayload.tickers)) return { baselinePayload, memo: rawMemo };
  const without = (byTicker: unknown) => Object.fromEntries(Object.entries(recordOrNull(byTicker) ?? {}).filter(([ticker]) => !gone.has(ticker)));
  const next = {
    ...baselinePayload,
    tickers: baselinePayload.tickers.filter((row) => !isRecord(row) || typeof row.ticker !== "string" || !gone.has(row.ticker)),
    ...(BASELINE_NATIVE_LOTS_KEY in baselinePayload ? { [BASELINE_NATIVE_LOTS_KEY]: without(baselinePayload[BASELINE_NATIVE_LOTS_KEY]) } : {}),
  };
  const [before, baselineDigest] = [collectionsBaselineDigest(baselinePayload), collectionsBaselineDigest(next)];
  if (!isRecord(rawMemo) || rawMemo.baselineDigest !== before) return { baselinePayload: next, memo: rawMemo };
  const moved = (adoption: unknown) => isRecord(adoption) ? { ...adoption, baselineDigest, scopes: without(adoption.scopes) } : adoption;
  const pending = recordOrNull(rawMemo.pendingAdoption);
  return {
    baselinePayload: next,
    memo: {
      ...rawMemo, baselineDigest, adoption: moved(rawMemo.adoption),
      ...(pending ? { pendingAdoption: { ...pending, adoption: moved(pending.adoption) } } : {}),
    },
  };
}

/** The pushes in a stored record that a copy of `revision` leaves unanswered; without one, all that can be read. */
export function waitingPushes<T extends { onRevision: number | null; lots: unknown }>(raw: unknown, revision?: number | null): T[] {
  return (Array.isArray(raw) ? raw : []).filter((push): push is T => (
    isRecord(push) && Array.isArray(push.lots) && (push.onRevision === null || typeof push.onRevision === "number")
    && (revision === undefined || (revision !== null && push.onRevision !== null && revision <= push.onRevision))
  ));
}

/** What a collections memo still says once `baselinePayload` is the saved one: the scopes `keep` leaves of its record. */
function memoOnNewBaseline(
  rawMemo: unknown,
  previousDigest: string | null,
  baselinePayload: unknown,
  keep: (ticker: string, scope: Record<string, unknown>) => Record<string, unknown> | null,
): Record<string, unknown> {
  const { adoption } = readCollectionsMemo(rawMemo, previousDigest);
  if (!isRecord(adoption) || !isRecord(adoption.scopes)) return {};
  const scopes = Object.fromEntries(Object.entries(adoption.scopes).flatMap(([ticker, byPortfolio]) => {
    const kept = Object.entries(recordOrNull(byPortfolio) ?? {}).flatMap(([portfolioId, scope]) => {
      const left = isRecord(scope) ? keep(ticker, scope) : null;
      return left ? [[portfolioId, left] as const] : [];
    });
    return kept.length > 0 ? [[ticker, Object.fromEntries(kept)] as const] : [];
  }));
  if (Object.keys(scopes).length === 0) return {};
  const baselineDigest = collectionsBaselineDigest(baselinePayload);
  return { baselineDigest, adoption: { ...adoption, baselineDigest, scopes } };
}

export function readMergedLots(raw: unknown): MergedLots {
  if (!isRecord(raw)) return {};
  const result: MergedLots = {};
  for (const [alias, lots] of Object.entries(raw)) {
    if (Array.isArray(lots) && lots.length > 0 && lots.every((lot): lot is string => typeof lot === "string")) {
      result[alias] = lots;
    }
  }
  return result;
}

function mergedLotPortfolios(mergedLots: MergedLots): string[] {
  const ids: string[] = [];
  for (const lots of Object.values(mergedLots)) {
    for (const lot of lots) {
      const portfolio = mergedLotPortfolio(lot);
      if (portfolio !== null) ids.push(portfolio);
    }
  }
  return ids;
}

function countLotFingerprints(positions: readonly TickerPosition[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const position of positions) {
    const fingerprint = lotFingerprint(position);
    counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
  }
  return counts;
}

function countAllReceipts(mergedLots: MergedLots): Map<string, number> {
  const counts = new Map<string, number>();
  for (const lots of Object.values(mergedLots)) {
    for (const lot of lots) counts.set(lot, (counts.get(lot) ?? 0) + 1);
  }
  return counts;
}

type ParsedLotFingerprint = [
  portfolio: string,
  shares: number,
  avgCost: number | null,
  currency: string | null,
  dateAcquired: string | null,
  costFxRate: number | null,
  costFxCurrency: string | null,
  broker: string,
  side: string | null,
  multiplier: number | null,
];

function parseLotFingerprint(fingerprint: string): ParsedLotFingerprint | null {
  try {
    const parsed: unknown = JSON.parse(fingerprint);
    if (!Array.isArray(parsed) || parsed.length !== 10) return null;
    if (typeof parsed[0] !== "string" || typeof parsed[1] !== "number" || typeof parsed[7] !== "string") return null;
    return parsed as ParsedLotFingerprint;
  } catch {
    return null;
  }
}

/**
 * Whether an unmatched lot on the pulled canonical listing looks like an in-place edit of a missing
 * migrated lot: same portfolio, broker, currency, side and multiplier, with exactly one mutable
 * purchase term (shares, avgCost, dateAcquired, or costFx) changed.
 */
function isEditedLotMatch(candidate: ParsedLotFingerprint, missing: ParsedLotFingerprint): boolean {
  if (candidate[0] !== missing[0] || candidate[3] !== missing[3]
    || candidate[7] !== missing[7] || candidate[8] !== missing[8] || candidate[9] !== missing[9]) {
    return false;
  }
  let diffs = 0;
  if (candidate[1] !== missing[1]) diffs += 1;
  if (candidate[2] !== missing[2]) diffs += 1;
  if (candidate[4] !== missing[4]) diffs += 1;
  if (candidate[5] !== missing[5] || candidate[6] !== missing[6]) diffs += 1;
  return diffs === 1;
}

function countExtraSelectedLots(
  source: MergedLots,
  sourceLots: ReadonlyMap<string, number>,
  selectedLots: ReadonlyMap<string, number>,
  knownNative: ReadonlyMap<string, number>,
  pulled: MergedLots,
  receiptSides: ReadonlyMap<string, ReceiptSide>,
): ParsedLotFingerprint[] {
  const sourceTotals = countAllReceipts(source);
  const sourceByAlias = countAliasReceipts(source);
  const pulledTotals = countAllReceipts(pulled);
  const pulledByAlias = countAliasReceipts(pulled);
  const extras: ParsedLotFingerprint[] = [];
  for (const lot of [...selectedLots.keys()].sort()) {
    const portfolio = mergedLotPortfolio(lot);
    if (portfolio === null || (receiptSides.get(portfolio) ?? "pulled") !== "pulled") continue;
    const selectedCount = selectedLots.get(lot) ?? 0;
    const sourceCount = sourceLots.get(lot) ?? 0;
    const sourceReceiptCount = sourceTotals.get(lot) ?? 0;
    const pulledReceiptCount = pulledTotals.get(lot) ?? 0;
    const sourceNative = Math.max(0, sourceCount - sourceReceiptCount);
    const effectiveNative = Math.max(sourceNative, Math.min(sourceCount, knownNative.get(lot) ?? 0));
    const sourceLiveReceipts = Math.min(sourceReceiptCount, Math.max(0, sourceCount - effectiveNative));
    let pulledCoveredFromSource = 0;
    for (const [alias, counts] of sourceByAlias) {
      const inSource = counts.get(lot) ?? 0;
      if (inSource <= 0) continue;
      pulledCoveredFromSource += Math.min(inSource, pulledByAlias.get(alias)?.get(lot) ?? 0);
    }
    const alreadyInSource = Math.min(sourceLiveReceipts, pulledCoveredFromSource);
    // Exclude copies already accounted for by explicit pulled receipts so a newly migrated lot
    // from another alias is never mistaken for an in-place edit of a missing lot.
    const explained = sourceCount + Math.max(0, pulledReceiptCount - alreadyInSource);
    const extra = selectedCount - explained;
    if (extra <= 0) continue;
    const parsed = parseLotFingerprint(lot);
    if (!parsed) continue;
    for (let i = 0; i < extra; i += 1) extras.push(parsed);
  }
  return extras;
}

/**
 * Maximum-cardinality one-to-one matching between at-risk missing migrated lots (`left`) and
 * unexplained extra selected lots (`right`), independent of row order.
 */
function maxEditedLotMatching(
  left: readonly ParsedLotFingerprint[],
  right: readonly ParsedLotFingerprint[],
): boolean[] {
  if (left.length === 0 || right.length === 0) return left.map(() => false);
  const adj: number[][] = left.map((missing) => {
    const edges: number[] = [];
    for (let r = 0; r < right.length; r += 1) {
      if (isEditedLotMatch(right[r]!, missing)) edges.push(r);
    }
    return edges;
  });
  const matchRight = new Int32Array(right.length).fill(-1);
  const matchLeft = new Int32Array(left.length).fill(-1);
  const augment = (u: number, visited: Uint8Array): boolean => {
    for (const v of adj[u]!) {
      if (visited[v]) continue;
      visited[v] = 1;
      const prev = matchRight[v]!;
      if (prev === -1 || augment(prev, visited)) {
        matchRight[v] = u;
        matchLeft[u] = v;
        return true;
      }
    }
    return false;
  };
  for (let u = 0; u < left.length; u += 1) {
    if (adj[u]!.length === 0) continue;
    augment(u, new Uint8Array(right.length));
  }
  return Array.from(matchLeft, (assigned) => assigned !== -1);
}

function countAliasReceipts(mergedLots: MergedLots): Map<string, Map<string, number>> {
  const byAlias = new Map<string, Map<string, number>>();
  for (const [alias, lots] of Object.entries(mergedLots)) {
    const counts = new Map<string, number>();
    for (const lot of lots) counts.set(lot, (counts.get(lot) ?? 0) + 1);
    byAlias.set(alias, counts);
  }
  return byAlias;
}

function emitBudgetedReceipts(
  source: MergedLots,
  budgetsByAlias: ReadonlyMap<string, Map<string, number>>,
): MergedLots {
  const result: MergedLots = {};
  for (const [alias, lots] of Object.entries(source)) {
    const budgets = budgetsByAlias.get(alias);
    if (!budgets) continue;
    const kept: string[] = [];
    for (const lot of lots) {
      const remaining = budgets.get(lot) ?? 0;
      if (remaining <= 0) continue;
      budgets.set(lot, remaining - 1);
      kept.push(lot);
    }
    if (kept.length > 0) result[alias] = kept;
  }
  return result;
}

/**
 * Restore historical migration receipts whose copies were absent from an alias row during this pull,
 * so they could not suppress surviving alias lots during consolidation without losing multiplicity
 * against subsequent full stale replays.
 */
export function applyPreservedReceipts(
  current: MergedLots | undefined,
  preserved: MergedLots,
): MergedLots | null {
  let changed = false;
  const next: MergedLots = current ? { ...current } : {};
  for (const [alias, floorLots] of Object.entries(preserved)) {
    const existing = next[alias] ?? [];
    const existingCounts = new Map<string, number>();
    for (const lot of existing) existingCounts.set(lot, (existingCounts.get(lot) ?? 0) + 1);
    const floorCounts = new Map<string, number>();
    for (const lot of floorLots) floorCounts.set(lot, (floorCounts.get(lot) ?? 0) + 1);
    let updated: string[] | null = null;
    for (const [lot, needed] of floorCounts) {
      const missing = needed - (existingCounts.get(lot) ?? 0);
      if (missing <= 0) continue;
      if (!updated) updated = [...existing];
      for (let i = 0; i < missing; i += 1) updated.push(lot);
    }
    if (updated) {
      next[alias] = updated;
      changed = true;
    }
  }
  return changed ? next : null;
}

/**
 * Receipts carried from a prior source (`local` or `baseline`) when `pulled` won the portfolio's
 * lots, reconciled by both alias and lot fingerprint. Returns two distinct maps:
 * - `active`: receipts present before alias consolidation (suppressing duplicate/edited/sold copies
 *   supplied on this pull);
 * - `preserved`: historical receipt multiplicity floors restored after alias consolidation for copies
 *   already absent from the alias on this pull, so a missing/sold copy never suppresses a surviving
 *   alias lot while still keeping full historical receipt multiplicity against later stale replays.
 *
 * Rules:
 * - explicit receipts already carried by `pulled` under an alias cover that alias only (never another alias);
 * - sold/edited receipts (exceeding live migrated copies in the source) survive with or without a baseline,
 *   with copies already absent from the alias accounting for sold receipts before suppressing surviving lots;
 * - live receipts not already explained by `pulled`'s explicit receipts match selected lot multiplicities
 *   above non-migrated copies;
 * - remaining missing live receipts on an alias keep their absent-copy historical floor with or without
 *   a saved baseline (deferred past consolidation when uncovered live alias copies remain to merge), and
 *   with a shared baseline also pair one-to-one via maximum matching with unexplained extra lots on the
 *   pulled canonical row (excluding lots already accounted for by explicit pulled receipts).
 */
function selectCarriedReceipts(
  source: MergedLots,
  sourceLots: ReadonlyMap<string, number>,
  selectedLots: ReadonlyMap<string, number>,
  knownNative: ReadonlyMap<string, number>,
  pulled: MergedLots,
  pulledAliasLots: PulledAliasLots | undefined,
  unpushedAliasLots: ReadonlyMap<string, ReadonlyMap<string, number>> | undefined,
  receiptSides: ReadonlyMap<string, ReceiptSide>,
  comparable: boolean,
  unattributedSide: "local" | "pulled",
): { active: MergedLots; preserved: MergedLots; extraCanonNative: Map<string, number> } {
  const sourceTotals = countAllReceipts(source);
  const sourceByAlias = countAliasReceipts(source);
  const pulledTotals = countAllReceipts(pulled);
  const pulledByAlias = countAliasReceipts(pulled);
  const extraSelected = comparable
    ? countExtraSelectedLots(source, sourceLots, selectedLots, knownNative, pulled, receiptSides)
    : [];

  const keepByAlias = new Map<string, Map<string, number>>();
  const preserveByAlias = new Map<string, Map<string, number>>();
  const extraCanonNative = new Map<string, number>();
  const addBudget = (target: Map<string, Map<string, number>>, alias: string, lot: string, count: number) => {
    if (count <= 0) return;
    let map = target.get(alias);
    if (!map) {
      map = new Map<string, number>();
      target.set(alias, map);
    }
    map.set(lot, (map.get(lot) ?? 0) + count);
  };
  const recordOutcome = (
    alias: string,
    lot: string,
    pulledOnAlias: number,
    suppliedOnAlias: number,
    activeTotal: number,
    deferredCount: number,
  ) => {
    // Only defer historical receipts past consolidation when this pull still has uncovered live
    // alias copies to add; when all supplied copies are already suppressed (or none are supplied),
    // keeping full multiplicity in `active` adds nothing and preserves exact receipt counts in-place.
    if (deferredCount > 0 && activeTotal < suppliedOnAlias) {
      if (activeTotal > pulledOnAlias) addBudget(keepByAlias, alias, lot, activeTotal);
      addBudget(preserveByAlias, alias, lot, suppliedOnAlias + deferredCount);
      return;
    }
    const total = activeTotal + deferredCount;
    if (total > pulledOnAlias) addBudget(keepByAlias, alias, lot, total);
  };

  interface PendingAliasCarry {
    alias: string;
    lot: string;
    pulledOnAlias: number;
    suppliedOnAlias: number;
    activeBase: number;
    deferred: number;
  }
  const pendingCarry = new Map<string, PendingAliasCarry>();
  const atRiskSlots: Array<{ key: string; alias: string; lot: string; parsed: ParsedLotFingerprint }> = [];

  for (const lot of [...sourceTotals.keys()].sort()) {
    const totalSource = sourceTotals.get(lot)!;
    const portfolio = mergedLotPortfolio(lot);
    const side = portfolio !== null ? (receiptSides.get(portfolio) ?? "pulled") : unattributedSide;
    if (side !== "pulled") continue;

    let pulledCoveredFromSource = 0;
    const aliasEntries: Array<{
      alias: string;
      sourceCount: number;
      pulledOnAlias: number;
      extraInSource: number;
      suppliedOnAlias: number;
    }> = [];
    for (const [alias, counts] of sourceByAlias) {
      const sourceCount = counts.get(lot) ?? 0;
      if (sourceCount <= 0) continue;
      const pulledOnAlias = pulledByAlias.get(alias)?.get(lot) ?? 0;
      pulledCoveredFromSource += Math.min(sourceCount, pulledOnAlias);
      const extraInSource = Math.max(0, sourceCount - pulledOnAlias);
      if (extraInSource <= 0) continue;
      aliasEntries.push({
        alias,
        sourceCount,
        pulledOnAlias,
        extraInSource,
        suppliedOnAlias: pulledAliasLots?.get(alias)?.get(lot) ?? 0,
      });
    }
    if (aliasEntries.length === 0) continue;

    if (portfolio === null) {
      if (comparable) {
        for (const entry of aliasEntries) addBudget(keepByAlias, entry.alias, lot, entry.sourceCount);
      }
      continue;
    }

    const sourceLotCount = sourceLots.get(lot) ?? 0;
    const selectedLotCount = selectedLots.get(lot) ?? 0;
    const pulledTotal = pulledTotals.get(lot) ?? 0;
    const sourceNative = Math.max(0, sourceLotCount - totalSource);
    const rememberedNative = Math.min(sourceLotCount, knownNative.get(lot) ?? 0);
    const effectiveNative = Math.max(sourceNative, rememberedNative);
    const liveMigrated = Math.min(totalSource, Math.max(0, sourceLotCount - effectiveNative));
    const soldMigrated = totalSource - liveMigrated;
    const selectedMigrated = Math.max(0, selectedLotCount - effectiveNative);

    // Reserve explicit `pulled` receipts against selected live copies first, then cap remaining
    // coverage by unoverlapped `source` live copies; only same-alias overlap covers `source` receipts.
    const unexplainedSelectedLive = Math.max(0, selectedMigrated - pulledTotal);
    const pulledLiveOverlap = Math.min(pulledCoveredFromSource, liveMigrated, selectedMigrated);
    const remainingSourceLive = liveMigrated - pulledLiveOverlap;
    let unexplainedLive = Math.min(remainingSourceLive, unexplainedSelectedLive);
    const genuineExtraCanon = Math.max(0, unexplainedSelectedLive - unexplainedLive);
    if (genuineExtraCanon > 0) extraCanonNative.set(lot, genuineExtraCanon);
    const pulledSoldOverlap = pulledCoveredFromSource - pulledLiveOverlap;
    let unexplainedSold = Math.max(0, soldMigrated - pulledSoldOverlap);

    // Sort aliases deterministically; explicit passes below separate completely absent aliases,
    // prior supplied copies, partially supplied aliases' absent copies, and newly added unpushed
    // alias copies so stale replays never double-count while keeping retries an exact fixed point.
    aliasEntries.sort((left, right) => (left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0));

    const alloc = aliasEntries.map((entry) => {
      // Partition `extraInSource` into receipts for copies absent from this alias on this pull vs.
      // receipts that can suppress unmatched supplied copies on this alias.
      const absentCap = Math.min(entry.extraInSource, Math.max(0, entry.sourceCount - entry.suppliedOnAlias));
      const suppliedCap = entry.extraInSource - absentCap;
      const newCap = Math.min(suppliedCap, unpushedAliasLots?.get(entry.alias)?.get(lot) ?? 0);
      const priorCap = suppliedCap - newCap;
      return {
        ...entry,
        absentCap,
        suppliedCap,
        absentRem: absentCap,
        priorRem: priorCap,
        newRem: newCap,
        activeSold: 0,
        activeLive: 0,
      };
    });

    // Pass 1a: Account for absent copies on partially supplied aliases before completely absent
    // aliases, keeping completely absent aliases available to explain canonical live copies.
    for (const entry of alloc) {
      if (unexplainedSold <= 0) break;
      if (entry.suppliedCap <= 0 || entry.absentRem <= 0) continue;
      const take = Math.min(entry.absentRem, unexplainedSold);
      entry.absentRem -= take;
      unexplainedSold -= take;
    }

    // Pass 1b: Account for remaining absent copies on completely absent aliases before suppressing
    // any supplied lot on another alias.
    for (const entry of alloc) {
      if (unexplainedSold <= 0) break;
      if (entry.suppliedCap > 0 || entry.absentRem <= 0) continue;
      const take = Math.min(entry.absentRem, unexplainedSold);
      entry.absentRem -= take;
      unexplainedSold -= take;
    }

    // Pass 2: Any remaining sold receipts exceed total absent copies across all aliases, so they
    // must actively suppress stale supplied copies.
    for (const entry of alloc) {
      if (unexplainedSold <= 0) break;
      if (entry.priorRem <= 0) continue;
      const take = Math.min(entry.priorRem, unexplainedSold);
      entry.activeSold += take;
      entry.priorRem -= take;
      unexplainedSold -= take;
    }
    for (const entry of alloc) {
      if (unexplainedSold <= 0) break;
      if (entry.newRem <= 0) continue;
      const take = Math.min(entry.newRem, unexplainedSold);
      entry.activeSold += take;
      entry.newRem -= take;
      unexplainedSold -= take;
    }

    // Pass 3a: Let completely absent aliases explain canonical live copies before suppressing
    // live lots supplied by another alias.
    for (const entry of alloc) {
      if (unexplainedLive <= 0) break;
      if (entry.suppliedCap > 0 || entry.absentRem <= 0) continue;
      const take = Math.min(entry.absentRem, unexplainedLive);
      entry.absentRem -= take;
      unexplainedLive -= take;
    }

    // Pass 3b: Match remaining canonical live copies against prior supplied copies across all
    // aliases before spending live coverage on partially supplied aliases' absent slots, so
    // duplicate-replay fixtures stay suppressed consistently on first apply and retry.
    for (const entry of alloc) {
      if (unexplainedLive <= 0) break;
      if (entry.priorRem <= 0) continue;
      const take = Math.min(entry.priorRem, unexplainedLive);
      entry.activeLive += take;
      entry.priorRem -= take;
      unexplainedLive -= take;
    }

    // Pass 3c: Leftover canonical live copies absorb remaining absent slots on partially supplied
    // aliases before touching newly added unpushed alias lots.
    for (const entry of alloc) {
      if (unexplainedLive <= 0) break;
      if (entry.absentRem <= 0) continue;
      const take = Math.min(entry.absentRem, unexplainedLive);
      entry.absentRem -= take;
      unexplainedLive -= take;
    }

    // Pass 3d: Only if canonical live copies still remain, match against newly added unpushed lots.
    for (const entry of alloc) {
      if (unexplainedLive <= 0) break;
      if (entry.newRem <= 0) continue;
      const take = Math.min(entry.newRem, unexplainedLive);
      entry.activeLive += take;
      entry.newRem -= take;
      unexplainedLive -= take;
    }

    const parsedMissing = comparable ? parseLotFingerprint(lot) : null;
    for (const entry of alloc) {
      const activeBase = entry.pulledOnAlias + entry.activeSold + entry.activeLive;
      const deferred = entry.absentCap;
      const atRiskCount = comparable ? entry.priorRem + entry.newRem : 0;
      if (atRiskCount > 0 && parsedMissing) {
        const key = `${entry.alias}\0${lot}`;
        pendingCarry.set(key, {
          alias: entry.alias,
          lot,
          pulledOnAlias: entry.pulledOnAlias,
          suppliedOnAlias: entry.suppliedOnAlias,
          activeBase,
          deferred,
        });
        for (let i = 0; i < atRiskCount; i += 1) {
          atRiskSlots.push({ key, alias: entry.alias, lot, parsed: parsedMissing });
        }
      } else {
        recordOutcome(entry.alias, lot, entry.pulledOnAlias, entry.suppliedOnAlias, activeBase, deferred);
      }
    }
  }

  if (atRiskSlots.length > 0) {
    atRiskSlots.sort((left, right) => (
      left.alias < right.alias ? -1 : left.alias > right.alias ? 1
        : left.lot < right.lot ? -1 : left.lot > right.lot ? 1 : 0
    ));
    const matched = maxEditedLotMatching(atRiskSlots.map((slot) => slot.parsed), extraSelected);
    const editedCounts = new Map<string, number>();
    for (let i = 0; i < atRiskSlots.length; i += 1) {
      if (!matched[i]) continue;
      const { key } = atRiskSlots[i]!;
      editedCounts.set(key, (editedCounts.get(key) ?? 0) + 1);
    }
    for (const [key, pending] of pendingCarry) {
      const activeTotal = pending.activeBase + (editedCounts.get(key) ?? 0);
      recordOutcome(
        pending.alias,
        pending.lot,
        pending.pulledOnAlias,
        pending.suppliedOnAlias,
        activeTotal,
        pending.deferred,
      );
    }
  }

  return {
    active: emitBudgetedReceipts(source, keepByAlias),
    preserved: emitBudgetedReceipts(source, preserveByAlias),
    extraCanonNative,
  };
}

/**
 * Sold-lot receipts from `pulled` for non-local-only portfolios where `local` won: a peer may have
 * migrated and sold an alias lot while this device edited another lot in the same portfolio.
 * Receipts for unapplied live purchases in `pulled` are never retained.
 *
 * When multiple aliases share a lot fingerprint in `pulled`, allocate the sold-lot budget in
 * deterministic alias order using established sold-receipt evidence from `baseline` and `local`
 * before attributing remaining sold copies to newly added receipts in `pulled`.
 */
function selectPulledSoldReceipts(
  pulled: MergedLots,
  pulledPositions: readonly TickerPosition[],
  local: MergedLots,
  baseline: MergedLots,
  localLotCounts: ReadonlyMap<string, number>,
  localReceiptCounts: ReadonlyMap<string, number>,
  baselineLotCounts: ReadonlyMap<string, number>,
  baselineReceiptCounts: ReadonlyMap<string, number>,
  baselineKnownNative: ReadonlyMap<string, number>,
  localKnownNative: ReadonlyMap<string, number>,
  receiptSides: ReadonlyMap<string, ReceiptSide>,
  comparable: boolean,
): MergedLots {
  const pulledTotals = countAllReceipts(pulled);
  const pulledByAlias = countAliasReceipts(pulled);
  const localByAlias = countAliasReceipts(local);
  const baselineByAlias = comparable ? countAliasReceipts(baseline) : new Map<string, Map<string, number>>();
  const pulledLotCounts = countLotFingerprints(pulledPositions);
  const budgetsByAlias = new Map<string, Map<string, number>>();

  for (const lot of [...pulledTotals.keys()].sort()) {
    const total = pulledTotals.get(lot)!;
    const portfolio = mergedLotPortfolio(lot);
    if (portfolio === null || receiptSides.get(portfolio) !== "local") continue;

    // Use `baseline`'s committed native count (inferred plus provenance already committed in the
    // saved baseline, never pending offline or rejected-push local changes) for `pulled` and
    // `baseline`, because `pulled` branched from the accepted baseline.
    const baseLotCount = comparable ? (baselineLotCounts.get(lot) ?? 0) : 0;
    const baseTotal = comparable ? (baselineReceiptCounts.get(lot) ?? 0) : 0;
    const baseCommittedNative = comparable ? (baselineKnownNative.get(lot) ?? 0) : 0;

    const pulledLotCount = pulledLotCounts.get(lot) ?? 0;
    const sourceNative = Math.max(0, pulledLotCount - total);
    const effectiveNative = Math.max(sourceNative, baseCommittedNative);
    const liveMigrated = Math.min(total, Math.max(0, pulledLotCount - effectiveNative));
    let soldBudget = total - liveMigrated;
    if (soldBudget <= 0) continue;

    const entries: Array<{
      alias: string;
      inBase: number;
      inLocalOverlap: number;
      inBaseRem: number;
      inLocalOnlyRem: number;
      newRem: number;
      assignedBaseSold: number;
      assignedLocalSold: number;
      assignedNewSold: number;
      assignedOtherSold: number;
    }> = [];
    for (const [alias, counts] of pulledByAlias) {
      const pulledCount = counts.get(lot) ?? 0;
      if (pulledCount <= 0) continue;
      const baseCount = comparable ? (baselineByAlias.get(alias)?.get(lot) ?? 0) : 0;
      const localCount = localByAlias.get(alias)?.get(lot) ?? 0;
      const inBase = Math.min(pulledCount, baseCount);
      const inLocalOverlap = Math.min(pulledCount, localCount);
      const inLocalOnly = Math.max(0, inLocalOverlap - inBase);
      const knownCount = inBase + inLocalOnly;
      entries.push({
        alias,
        inBase,
        inLocalOverlap,
        inBaseRem: inBase,
        inLocalOnlyRem: inLocalOnly,
        newRem: pulledCount - knownCount,
        assignedBaseSold: 0,
        assignedLocalSold: 0,
        assignedNewSold: 0,
        assignedOtherSold: 0,
      });
    }
    entries.sort((left, right) => (left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0));

    // Pass 1: Account for receipts already established as sold in `baseline` (among receipts
    // shared with `pulled`) before attributing sold copies to newly added receipts.
    const baseLive = comparable ? Math.min(baseTotal, Math.max(0, baseLotCount - baseCommittedNative)) : 0;
    let baseSoldRem = 0;
    if (comparable) {
      const baseOverlapTotal = entries.reduce((sum, entry) => sum + entry.inBase, 0);
      baseSoldRem = Math.max(0, baseOverlapTotal - baseLive);
    }
    let spentInLocalOverlap = 0;
    for (const entry of entries) {
      if (soldBudget <= 0 || baseSoldRem <= 0) break;
      if (entry.inBaseRem <= 0) continue;
      const take = Math.min(entry.inBaseRem, baseSoldRem, soldBudget);
      entry.assignedBaseSold += take;
      entry.inBaseRem -= take;
      baseSoldRem -= take;
      soldBudget -= take;
      spentInLocalOverlap += Math.min(take, entry.inLocalOverlap);
    }

    // Pass 2: Account for additional receipts already established as sold in `local`:
    // - first receipts added since `baseline` (`inLocalOnly`, capped at `local`'s total sold count),
    //   which also keeps rejected-push retries an exact fixed point;
    // - then receipts that were live in `baseline` (`inBaseRem`), only when `local`'s shared overlap
    //   with `pulled` alone proves they are now sold in `local`.
    const baseSoldTotal = comparable ? baseTotal - baseLive : 0;
    const localLotCount = localLotCounts.get(lot) ?? 0;
    const localTotal = localReceiptCounts.get(lot) ?? 0;
    const localInferredNative = Math.max(0, localLotCount - Math.max(0, localTotal - baseSoldTotal));
    const localNative = Math.max(
      localInferredNative,
      Math.min(localLotCount, localKnownNative.get(lot) ?? 0),
    );
    const localLive = Math.min(localTotal, Math.max(0, localLotCount - localNative));
    const localSoldTotal = localTotal - localLive;
    const localOverlapTotal = entries.reduce((sum, entry) => sum + entry.inLocalOverlap, 0);
    let localOnlySoldRem = Math.max(0, localSoldTotal - spentInLocalOverlap);
    let spentLocalOnly = 0;
    for (const entry of entries) {
      if (soldBudget <= 0 || localOnlySoldRem <= 0) break;
      if (entry.inLocalOnlyRem <= 0) continue;
      const take = Math.min(entry.inLocalOnlyRem, localOnlySoldRem, soldBudget);
      entry.assignedLocalSold += take;
      entry.inLocalOnlyRem -= take;
      localOnlySoldRem -= take;
      spentLocalOnly += take;
      soldBudget -= take;
    }
    let localBaseSoldRem = Math.max(0, localOverlapTotal - localLive - spentInLocalOverlap - spentLocalOnly);
    for (const entry of entries) {
      if (soldBudget <= 0 || localBaseSoldRem <= 0) break;
      const avail = Math.min(
        entry.inBaseRem,
        Math.max(0, entry.inLocalOverlap - entry.assignedBaseSold - entry.assignedLocalSold),
      );
      if (avail <= 0) continue;
      const take = Math.min(avail, localBaseSoldRem, soldBudget);
      entry.assignedLocalSold += take;
      entry.inBaseRem -= take;
      localBaseSoldRem -= take;
      soldBudget -= take;
    }

    // Pass 3: Spend remaining sold budget on receipts newly added in `pulled` (not already
    // live in `baseline` or `local`).
    for (const entry of entries) {
      if (soldBudget <= 0) break;
      if (entry.newRem <= 0) continue;
      const take = Math.min(entry.newRem, soldBudget);
      entry.assignedNewSold += take;
      entry.newRem -= take;
      soldBudget -= take;
    }

    // Pass 4: Any leftover sold budget covers previously live receipts that the peer sold.
    for (const entry of entries) {
      if (soldBudget <= 0) break;
      const avail = entry.inBaseRem + entry.inLocalOnlyRem;
      if (avail <= 0) continue;
      const take = Math.min(avail, soldBudget);
      entry.assignedOtherSold += take;
      soldBudget -= take;
    }

    for (const entry of entries) {
      const establishedAssigned = entry.assignedBaseSold + entry.assignedLocalSold + entry.assignedOtherSold;
      const emitCount = entry.assignedNewSold > 0
        ? Math.max(establishedAssigned, entry.inLocalOverlap) + entry.assignedNewSold
        : establishedAssigned;
      if (emitCount <= 0) continue;
      let map = budgetsByAlias.get(entry.alias);
      if (!map) {
        map = new Map<string, number>();
        budgetsByAlias.set(entry.alias, map);
      }
      map.set(lot, emitCount);
    }
  }

  return emitBudgetedReceipts(pulled, budgetsByAlias);
}

/**
 * Receipts for one alias key merged by each receipt's portfolio side: local-only keeps local receipts,
 * local wins keep local receipts plus pulled sold-lot receipts, pulled wins keep pulled receipts plus
 * reconciled prior receipts, and unioned manual lots keep the multiset maximum.
 */
function mergeAliasReceipts(
  localLots: readonly string[],
  pulledLots: readonly string[],
  carriedPulledSoldLots: readonly string[],
  carriedPriorLots: readonly string[],
  receiptSides: ReadonlyMap<string, ReceiptSide>,
  unattributedSide: "local" | "pulled",
): string[] {
  const sideFor = (lot: string): ReceiptSide => {
    const portfolio = mergedLotPortfolio(lot);
    return portfolio !== null ? (receiptSides.get(portfolio) ?? "pulled") : unattributedSide;
  };
  const needed = new Map<string, number>();
  const recordCounts = (lots: readonly string[], match: (side: ReceiptSide) => boolean, mode: "set" | "max") => {
    const counts = new Map<string, number>();
    for (const lot of lots) {
      if (!match(sideFor(lot))) continue;
      counts.set(lot, (counts.get(lot) ?? 0) + 1);
    }
    for (const [lot, count] of counts) {
      needed.set(lot, mode === "max" ? Math.max(needed.get(lot) ?? 0, count) : count);
    }
  };
  recordCounts(localLots, (side) => side === "local-only" || side === "local" || side === "both", "set");
  recordCounts(carriedPulledSoldLots, (side) => side === "local", "max");
  recordCounts(pulledLots, (side) => side === "pulled" || side === "both", "max");
  recordCounts(carriedPriorLots, (side) => side === "pulled", "max");
  if (needed.size === 0) return [];

  const remaining = new Map(needed);
  const output: string[] = [];
  const emit = (lots: readonly string[], match: (side: ReceiptSide) => boolean) => {
    for (const lot of lots) {
      if (!match(sideFor(lot))) continue;
      const left = remaining.get(lot) ?? 0;
      if (left <= 0) continue;
      remaining.set(lot, left - 1);
      output.push(lot);
    }
  };
  emit(pulledLots, (side) => side === "pulled");
  emit(localLots, (side) => side === "local-only" || side === "local" || side === "both");
  emit(carriedPulledSoldLots, (side) => side === "local");
  emit(pulledLots, (side) => side === "both");
  emit(carriedPriorLots, (side) => side === "pulled");
  return output;
}

function mergeMergedLots(
  local: MergedLots,
  pulled: MergedLots,
  baseline: MergedLots,
  localPositions: readonly TickerPosition[],
  pulledPositions: readonly TickerPosition[],
  baselinePositions: readonly TickerPosition[],
  selectedPositions: readonly TickerPosition[],
  pulledAliasLots: PulledAliasLots | undefined,
  priorNative: ReadonlyMap<string, number> | undefined,
  priorBaselineNative: ReadonlyMap<string, number> | undefined,
  priorUnpushed: ReadonlyMap<string, ReadonlyMap<string, number>> | undefined,
  receiptSides: ReadonlyMap<string, ReceiptSide>,
  comparable: boolean,
  sameListing: boolean,
  unattributedSide: "local" | "pulled",
): {
  mergedLots: MergedLots | undefined;
  preservedReceipts: MergedLots | undefined;
  nextNativeLots: Map<string, number>;
} {
  const selectedLots = countLotFingerprints(selectedPositions);
  const localLotCounts = countLotFingerprints(localPositions);
  const localReceiptCounts = countAllReceipts(local);
  const baselineLotCounts = comparable ? countLotFingerprints(baselinePositions) : new Map<string, number>();
  const baselineReceiptCounts = comparable ? countAllReceipts(baseline) : new Map<string, number>();
  const baselineKnownNative = new Map<string, number>();
  if (comparable) {
    for (const [lot, count] of baselineLotCounts) {
      const native = Math.max(0, count - (baselineReceiptCounts.get(lot) ?? 0));
      if (native > 0) baselineKnownNative.set(lot, native);
    }
    if (sameListing && priorBaselineNative) {
      for (const [lot, count] of priorBaselineNative) {
        const capped = Math.min(baselineLotCounts.get(lot) ?? 0, count);
        if (capped > (baselineKnownNative.get(lot) ?? 0)) baselineKnownNative.set(lot, capped);
      }
    }
  }
  const localKnownNative = new Map(baselineKnownNative);
  if (sameListing && priorNative) {
    for (const [lot, count] of priorNative) {
      if (count > 0) localKnownNative.set(lot, count);
      else localKnownNative.delete(lot);
    }
  }
  const carriedPulledSold = sameListing
    ? selectPulledSoldReceipts(
      pulled,
      pulledPositions,
      local,
      baseline,
      localLotCounts,
      localReceiptCounts,
      baselineLotCounts,
      baselineReceiptCounts,
      baselineKnownNative,
      localKnownNative,
      receiptSides,
      comparable,
    )
    : {};
  const emptyCarry: { active: MergedLots; preserved: MergedLots; extraCanonNative: Map<string, number> } = {
    active: {},
    preserved: {},
    extraCanonNative: new Map(),
  };
  // Combine local and baseline receipts into one prior source so `selectCarriedReceipts` spends
  // canonical live coverage and sold budgets once across all aliases instead of double-spending
  // across separate local and baseline passes.
  const priorSource = comparable ? (applyPreservedReceipts(local, baseline) ?? local) : local;
  let effectiveUnpushed: ReadonlyMap<string, ReadonlyMap<string, number>> | undefined;
  if (!comparable) {
    effectiveUnpushed = priorUnpushed;
  } else {
    const localByAlias = countAliasReceipts(local);
    const baselineByAlias = countAliasReceipts(baseline);
    const diff = new Map<string, Map<string, number>>();
    for (const [alias, localCounts] of localByAlias) {
      const baseCounts = baselineByAlias.get(alias);
      const aliasDiff = new Map<string, number>();
      for (const [lot, count] of localCounts) {
        const added = count - (baseCounts?.get(lot) ?? 0);
        if (added > 0) aliasDiff.set(lot, added);
      }
      if (aliasDiff.size > 0) diff.set(alias, aliasDiff);
    }
    if (diff.size > 0) effectiveUnpushed = diff;
  }
  const carriedPrior = sameListing
    ? selectCarriedReceipts(
      priorSource, localLotCounts, selectedLots, localKnownNative, pulled, pulledAliasLots,
      effectiveUnpushed,
      receiptSides, comparable, unattributedSide,
    )
    : emptyCarry;
  const aliases = new Set([
    ...Object.keys(pulled),
    ...Object.keys(local),
    ...Object.keys(carriedPulledSold),
    ...Object.keys(carriedPrior.active),
  ]);
  const merged: MergedLots = {};
  for (const alias of aliases) {
    const lots = mergeAliasReceipts(
      local[alias] ?? [],
      pulled[alias] ?? [],
      carriedPulledSold[alias] ?? [],
      carriedPrior.active[alias] ?? [],
      receiptSides,
      unattributedSide,
    );
    if (lots.length > 0) merged[alias] = lots;
  }
  const nextNativeLots = new Map<string, number>();
  if (sameListing) {
    for (const [lot, selectedCount] of selectedLots) {
      const portfolio = mergedLotPortfolio(lot);
      if (portfolio !== null && receiptSides.get(portfolio) === "local-only") continue;
      const localCount = localLotCounts.get(lot) ?? 0;
      const localTotal = localReceiptCounts.get(lot) ?? 0;
      const baseLotCount = comparable ? (baselineLotCounts.get(lot) ?? 0) : 0;
      const baseTotal = comparable ? (baselineReceiptCounts.get(lot) ?? 0) : 0;
      const baseNative = baselineKnownNative.get(lot) ?? 0;
      const baseSold = comparable ? baseTotal - Math.min(baseTotal, Math.max(0, baseLotCount - baseNative)) : 0;
      const localInferred = Math.max(0, localCount - Math.max(0, localTotal - baseSold));
      const priorOverride = priorNative?.get(lot);
      const priorEffective = priorOverride !== undefined
        ? Math.min(localCount, Math.max(localInferred, priorOverride))
        : comparable
          ? Math.max(localInferred, Math.min(baseLotCount, localKnownNative.get(lot) ?? 0))
          : localInferred;
      const extraNewCanon = carriedPrior.extraCanonNative.get(lot) ?? 0;
      const survivedNative = Math.min(selectedCount, Math.min(selectedCount, priorEffective) + extraNewCanon);
      if (survivedNative > 0) nextNativeLots.set(lot, survivedNative);
    }
  }
  return {
    mergedLots: Object.keys(merged).length > 0 ? merged : undefined,
    preservedReceipts: Object.keys(carriedPrior.preserved).length > 0 ? carriedPrior.preserved : undefined,
    nextNativeLots,
  };
}

/** Older snapshots omitted the unit of a quoted price. Only a matching
 * purchase can supply it. Broker marks and P&L can change between pulls. */
export function restorePriceBasis(source: TickerPosition[], target: TickerPosition[]): TickerPosition[] {
  if (!source.some((lot) => lot.priceBasis) || !target.some((lot) => !lot.priceBasis)) return target;
  const key = (lot: TickerPosition) => JSON.stringify([
    lot.portfolio, lot.broker, lot.side, lot.shares, lot.avgCost, lot.currency, lot.dateAcquired,
    lot.multiplier, lot.costFxRate, lot.costFxCurrency,
  ]);
  type Basis = TickerPosition["priceBasis"];
  const remaining = new Map<string, Map<Basis, number>>();
  for (const lot of source) {
    const id = key(lot);
    const counts = remaining.get(id) ?? new Map<Basis, number>();
    counts.set(lot.priceBasis, (counts.get(lot.priceBasis) ?? 0) + 1);
    remaining.set(id, counts);
  }
  const consume = (counts: Map<Basis, number>, basis: Basis) => {
    const count = counts.get(basis) ?? 0;
    if (count > 1) counts.set(basis, count - 1);
    else counts.delete(basis);
  };
  // Explicit matches claim their copies first, regardless of lot order.
  for (const lot of target) {
    if (!lot.priceBasis) continue;
    const counts = remaining.get(key(lot));
    if (counts) consume(counts, lot.priceBasis);
  }
  return target.map((lot) => {
    if (lot.priceBasis !== undefined) return lot;
    const counts = remaining.get(key(lot));
    if (counts?.size !== 1) return lot;
    const priceBasis = counts.keys().next().value;
    if (!priceBasis) return lot;
    consume(counts, priceBasis);
    return { ...lot, priceBasis };
  });
}

export function sameBasisListing(local: TickerRecord["metadata"], remote: Record<string, unknown>): boolean {
  if (typeof local.exchange !== "string" || (remote.exchange != null && typeof remote.exchange !== "string")) return false;
  return !(remote.exchange && local.exchange && canonicalExchange(remote.exchange) !== canonicalExchange(local.exchange))
    && !(remote.isin && local.isin && remote.isin !== local.isin)
    && !(remote.cusip && local.cusip && remote.cusip !== local.cusip)
    && !(remote.currency && local.currency && remote.currency !== local.currency)
    && !(remote.assetCategory && local.assetCategory && remote.assetCategory !== local.assetCategory);
}

/** Whether two rows on the same ticker key represent compatible listings (venue, ISIN, currency). */
export function sameListingIdentity(
  local: TickerRecord["metadata"] | undefined,
  remote: Record<string, unknown>,
  tickerKey: string,
): boolean {
  if (!local) return false;
  const qualified = canonicalExchange(parsePublicTickerKey(tickerKey).exchange ?? "");
  const localExchange = typeof local.exchange === "string" ? local.exchange : "";
  const localVenue = portfolioVenue(localExchange) || qualified;
  const remoteVenue = portfolioVenue(typeof remote.exchange === "string" ? remote.exchange : "") || qualified;
  const sameVenue = compatibleVenues(localVenue, remoteVenue)
    && compatibleVenues(qualified, localVenue) && compatibleVenues(qualified, remoteVenue);
  const agrees = (a: unknown, b: unknown) => typeof a !== "string" || typeof b !== "string"
    || !a.trim() || !b.trim() || a.trim().toUpperCase() === b.trim().toUpperCase();
  return sameVenue && agrees(local.isin, remote.isin) && agrees(local.currency, remote.currency);
}

// Older clients omit the quoted unit and FX provenance without editing the holding.
function holdingTerms(position: TickerPosition) {
  return sanitizePosition({ ...position, priceBasis: undefined, costFxSource: undefined, costFxDate: undefined });
}

/** Canonical multiset key for one normalized lot's holding terms, order-independent and preserving explicit 0 cost vs omitted. */
export function manualLotHoldingKey(position: TickerPosition): string {
  return stableStringify(asStoredJson(holdingTerms(position)));
}

/** Multiset counts of normalized manual lot holding terms (ignores row order, preserves repeated identical lots). */
export function countManualLotBag(lots: readonly TickerPosition[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const lot of lots) {
    const key = manualLotHoldingKey(lot);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Whether two manual lot lists represent the exact same multiset of holding terms, regardless of row order. */
function sameManualLotBag(left: readonly TickerPosition[], right: readonly TickerPosition[]): boolean {
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  const leftCounts = countManualLotBag(left);
  const rightCounts = countManualLotBag(right);
  if (leftCounts.size !== rightCounts.size) return false;
  for (const [key, count] of leftCounts) {
    if (rightCounts.get(key) !== count) return false;
  }
  return true;
}

/**
 * Whether two bags with identical holding terms carry an explicit `priceBasis` change
 * (both sides explicitly carry a priceBasis on the group and the multiset of bases differs;
 * legacy omissions of `priceBasis` never count as an edit).
 */
function explicitPriceBasisChanged(left: readonly TickerPosition[], right: readonly TickerPosition[]): boolean {
  if (left.length !== right.length || left.length === 0) return false;
  const groupBases = (lots: readonly TickerPosition[]) => {
    const groups = new Map<string, Map<string, number>>();
    const totalByKey = new Map<string, number>();
    for (const lot of lots) {
      const key = manualLotHoldingKey(lot);
      totalByKey.set(key, (totalByKey.get(key) ?? 0) + 1);
      if (!lot.priceBasis) continue;
      const bases = groups.get(key) ?? new Map<string, number>();
      bases.set(lot.priceBasis, (bases.get(lot.priceBasis) ?? 0) + 1);
      groups.set(key, bases);
    }
    return { groups, totalByKey };
  };
  const a = groupBases(left);
  const b = groupBases(right);
  for (const [key, total] of a.totalByKey) {
    const basesA = a.groups.get(key);
    const basesB = b.groups.get(key);
    if (!basesA || !basesB) continue;
    let countA = 0;
    for (const count of basesA.values()) countA += count;
    let countB = 0;
    for (const count of basesB.values()) countB += count;
    if (countA !== total || countB !== total) continue;
    if (basesA.size !== basesB.size) return true;
    for (const [basis, count] of basesA) {
      if (basesB.get(basis) !== count) return true;
    }
  }
  return false;
}

/** Older snapshots can strip the origins of an entire group of identical lots.
 * Restore them one for one only if the group is intact. After a sale we cannot
 * tell which purchase survived. For newer snapshots, an explicit origin
 * that still matches the baseline must not undo a local provenance edit. */
export function restoreLotSources(
  local: readonly TickerPosition[], received: TickerPosition[], baseline: readonly TickerPosition[],
): TickerPosition[] {
  type Group = { originals: TickerPosition[]; previous: TickerPosition[]; incoming: TickerPosition[]; index: number };
  const groups = new Map<string, Group>();
  const key = (lot: TickerPosition) => JSON.stringify([holdingTerms(lot), lot.priceBasis]);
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
      // Explicit incoming origins follow the ordinary side selection.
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

/** Whether one portfolio's holding in a ticker matches its baseline (order-independent for manual lots). */
function sameHoldingIn(
  localPositions: readonly TickerPosition[],
  localLinks: readonly unknown[],
  baselinePositions: readonly TickerPosition[],
  baselineLinks: readonly unknown[],
  portfolioId: string,
): boolean {
  if (localLinks.includes(portfolioId) !== baselineLinks.includes(portfolioId)) return false;
  const localIn = localPositions.filter((position) => position.portfolio === portfolioId);
  const baselineIn = baselinePositions.filter((position) => position.portfolio === portfolioId);
  const localManual = localIn.filter((position) => position.broker === "manual");
  const baselineManual = baselineIn.filter((position) => position.broker === "manual");
  if (!sameManualLotBag(localManual, baselineManual) || explicitPriceBasisChanged(localManual, baselineManual)) {
    return false;
  }
  const localBroker = localIn.filter((position) => position.broker !== "manual").map(holdingTerms);
  const baselineBroker = baselineIn.filter((position) => position.broker !== "manual").map(holdingTerms);
  return sameAsStored(localBroker, baselineBroker);
}

/** Without a shared baseline, keep both devices' manual lots, matching identical copies one for one. */
function mergeUntrackedManualPositions(local: TickerPosition[], pulled: TickerPosition[]): TickerPosition[] {
  const unmatched = new Map<string, number>();
  const exact = new Map<string, number>();
  const exactKey = (position: TickerPosition) => JSON.stringify({ ...holdingTerms(position), priceBasis: position.priceBasis });
  for (const position of local) {
    const key = JSON.stringify(holdingTerms(position));
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
    const copy = exactKey(position);
    exact.set(copy, (exact.get(copy) ?? 0) + 1);
  }
  // Reserve exact copies before a legacy omission can claim a priced lot.
  const rest = pulled.filter((position) => {
    const copy = exactKey(position);
    const count = exact.get(copy) ?? 0;
    if (!count) return true;
    exact.set(copy, count - 1);
    const key = JSON.stringify(holdingTerms(position));
    unmatched.set(key, unmatched.get(key)! - 1);
    return false;
  });
  const merged = [...local];
  for (const position of rest) {
    const key = JSON.stringify(holdingTerms(position));
    const count = unmatched.get(key) ?? 0;
    if (count > 0) unmatched.set(key, count - 1);
    else merged.push(position);
  }
  return merged;
}

type BrokerSyncSide = "local" | "pulled" | "same";

export interface PulledTickersMerge {
  lastSyncedTickers: Map<string, Record<string, unknown>> | null;
  /**
   * The rows of the pull before this one, merged here ahead of a push the cloud refused: what differs from them is this
   * device's own edit. Lots and their receipts have their own account of it (`manualLotOverrides`).
   */
  lastPulledTickers?: Map<string, Record<string, unknown>> | null;
  /** This device's live broker portfolios, each with the side holding its latest broker sync, or that both hold the same one. */
  brokerPortfolios: ReadonlyMap<string, BrokerSyncSide>;
  known: KnownBrokerHoldings;
  /** Connections kept on this device: their portfolios' holdings here outlast any pull. */
  localOnly: LocalOnlyScope | null;
  /** Portfolios a first sync finds here alone: the holdings here outlast that pull, unless the user chose otherwise. */
  onlyHere?: ReadonlySet<string>;
  /** Live manual lots supplied by suffixed alias rows in this same pull, keyed by alias ticker then lot fingerprint. */
  pulledAliasLots?: PulledAliasLots;
  /** Historical receipt multiplicity floors to restore after alias consolidation, keyed by listing ticker. */
  preservedReceipts?: Map<string, MergedLots>;
  /** Device-local remembered native canonical lot counts for the current local state, keyed by listing ticker then lot fingerprint. */
  priorNativeLots?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Device-local native canonical lot counts already committed in the saved baseline, keyed by listing ticker then lot fingerprint. */
  priorBaselineNativeLots?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Device-local unpushed newly added alias receipts (before first baseline), keyed by listing ticker, alias, then lot fingerprint. */
  priorUnpushedAliasLots?: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, number>>>;
  /** Updated native canonical lot counts computed during this pull, keyed by listing ticker then lot fingerprint. */
  nextNativeLots?: NativeLotsByTicker;
  /** Per-ticker, per-portfolio manual-lot resolution/adoption overrides from sync preflight. */
  manualLotOverrides?: ReadonlyMap<string, ReadonlyMap<string, ManualLotPortfolioOverride>>;
  /** Broker portfolios kept as detached manual portfolios during a remote profile removal: strip non-manual imports only. */
  detachedPortfolioIds?: ReadonlySet<string>;
}

/** Which side holds the latest sync of each live broker portfolio. */
export function latestBrokerPortfolioSyncs(
  atPullStart: AppConfig,
  live: AppConfig,
  pulledPortfolios: unknown,
): Map<string, BrokerSyncSide> {
  const pulledSyncedAt = new Map<string, number>();
  for (const portfolio of Array.isArray(pulledPortfolios) ? pulledPortfolios : []) {
    if (isRecord(portfolio) && typeof portfolio.id === "string" && isFiniteNumber(portfolio.lastSyncedAt)) {
      pulledSyncedAt.set(portfolio.id, portfolio.lastSyncedAt);
    }
  }
  const sides = new Map<string, BrokerSyncSide>();
  for (const portfolio of live.portfolios) {
    // A pulled portfolio names its broker but no profile, and one another device handed to a profile it
    // kept may name a profile that is gone: their stamps tell the later sync all the same.
    if (!portfolio.brokerId && !getBrokerInstance(live.brokerInstances, portfolio.brokerInstanceId)) continue;
    const localSyncedAt = atPullStart.portfolios.find((entry) => entry.id === portfolio.id)?.lastSyncedAt;
    // Never synced here: its positions merge like a manual portfolio's.
    if (!isFiniteNumber(localSyncedAt)) continue;
    const pulled = pulledSyncedAt.get(portfolio.id);
    // Later than this device's copy, and than a sync here that ended while the pull was out.
    const isCurrent = pulled !== undefined
      && pulled >= localSyncedAt
      && pulled >= (isFiniteNumber(portfolio.lastSyncedAt) ? portfolio.lastSyncedAt : 0);
    sides.set(portfolio.id, !isCurrent ? "local" : pulled > localSyncedAt ? "pulled" : "same");
  }
  return sides;
}

/**
 * A pulled ticker merged with this device's, portfolio by portfolio: this device's part in a portfolio
 * stays when it changed it since it last synced, a live broker portfolio goes to the side with its latest sync, and the rest comes from the pull.
 * Two copies of one broker sync can differ too, after a save that stopped halfway. With each side keeping its own, both
 * would write theirs back for ever: a side without the holding takes it, and one that changed nothing takes the pull's.
 */
export function mergePulledTicker(
  current: TickerRecord | undefined,
  pulled: Record<string, unknown>,
  merge: PulledTickersMerge,
): TickerRecord {
  const local = current?.metadata;
  const baseline = merge.lastSyncedTickers?.get(String(pulled.ticker));
  const lastPulled = merge.lastPulledTickers?.get(String(pulled.ticker));
  // Nothing to compare with (no copy here, or this device never synced): the pull is taken.
  const comparable = !!local && !!merge.lastSyncedTickers;
  // No copy last synced means this device never uploaded the ticker: filed
  // locally it is unsynced work, unfiled it is not something sync tracks.
  const seen = [baseline, lastPulled].filter((row) => row !== undefined);
  const ownFieldsEdited = comparable && (seen.length > 0
    ? !seen.some((row) => sameAsStored(tickerOwnFields(sanitizeTickerMetadata(local)), tickerOwnFields(row)))
    : isSyncableTicker(sanitizeTickerMetadata(local)));

  const tickerKey = String(pulled.ticker);
  const original = normalizeStoredPositions(local?.positions);
  const localLinks = local?.portfolios ?? [];
  const localExchange = typeof local?.exchange === "string" ? local.exchange : "";
  const agrees = (a: unknown, b: unknown) => typeof a !== "string" || typeof b !== "string"
    || !a.trim() || !b.trim() || a.trim().toUpperCase() === b.trim().toUpperCase();
  const sameListing = sameListingIdentity(local, pulled, tickerKey);
  const pulledHasPositions = Array.isArray(pulled.positions);
  const hydratedPulledPositions = pulledHasPositions ? normalizeStoredPositions(pulled.positions) : null;
  const received = hydratedPulledPositions
    ? mergeLocalBrokerPositionIdentity(original, hydratedPulledPositions)
    : original;
  // Either copy can win, including the local copy at equal broker stamps.
  const match = local && sameBasisListing(local, pulled);
  const localPositions = match ? restorePriceBasis(received, original) : original;
  const withBasis = match ? restorePriceBasis(original, received) : received;
  const baselinePositions = normalizeStoredPositions(baseline?.positions);
  const pulledPositions = sameListing && hydratedPulledPositions !== null
    ? restoreLotSources(localPositions, withBasis, baselinePositions) : withBasis;
  const pulledLinks = Array.isArray(pulled.portfolios)
    ? pulled.portfolios.filter((portfolioId): portfolioId is string => typeof portfolioId === "string")
    : localLinks;
  // A list the last pull took it off is out of what both agree on. One that pull filed it in joins once its push is accepted.
  const syncedLists = Array.isArray(baseline?.watchlists) && Array.isArray(lastPulled?.watchlists)
    ? baseline.watchlists.filter((id) => (lastPulled.watchlists as unknown[]).includes(id)) : baseline?.watchlists;
  const seenHoldings = (lastPulled ? [baseline, lastPulled] : [baseline]).map((row) => ({
    positions: row === baseline ? baselinePositions : normalizeStoredPositions(row?.positions),
    links: Array.isArray(row?.portfolios) ? row.portfolios : [],
  }));
  const localMergedLots = readMergedLots(local?.mergedLots);
  const baselineMergedLots = readMergedLots(baseline?.mergedLots);
  const pulledMergedLots = readMergedLots(pulled.mergedLots);
  const tickerOverrides = merge.manualLotOverrides?.get(tickerKey);

  const portfolioIds = [...new Set([
    ...localLinks, ...localPositions.map((position) => position.portfolio),
    ...pulledLinks, ...pulledPositions.map((position) => position.portfolio),
    ...mergedLotPortfolios(localMergedLots),
    ...mergedLotPortfolios(pulledMergedLots),
    ...(comparable ? mergedLotPortfolios(baselineMergedLots) : []),
    ...(tickerOverrides ? tickerOverrides.keys() : []),
  ])];
  const positions: TickerPosition[] = [];
  const portfolios: string[] = [];
  const receiptSides = new Map<string, ReceiptSide>();
  for (const portfolioId of portfolioIds) {
    const planned = tickerOverrides?.get(portfolioId);
    const isLocalOnly = (merge.localOnly ? isLocalOnlyPortfolio({ id: portfolioId }, merge.localOnly) : false)
      || (merge.onlyHere?.has(portfolioId) === true && (!planned || planned.mode === "local"));
    const override = !isLocalOnly ? planned : undefined;
    const isDetached = merge.detachedPortfolioIds?.has(portfolioId) === true;
    const brokerSide = isDetached ? undefined : merge.brokerPortfolios.get(portfolioId);
    const manualIn = (entries: readonly TickerPosition[]) => entries.filter((position) => (
      position.portfolio === portfolioId && position.broker === "manual"
    ));
    const nonManualIn = (entries: readonly TickerPosition[]) => (
      isDetached ? [] : entries.filter((position) => (
        position.portfolio === portfolioId && position.broker !== "manual"
      ))
    );
    const isUnedited = () => !comparable || seenHoldings.some(({ positions: held, links }) => sameHoldingIn(localPositions, localLinks, held, links, portfolioId));
    const takePulled = isLocalOnly ? false
      : brokerSide === "same" ? nonManualIn(pulledPositions).length > 0 && (nonManualIn(localPositions).length === 0 || isUnedited())
      : brokerSide ? brokerSide === "pulled" : isUnedited();
    const [sidePositions, sideLinks] = takePulled ? [pulledPositions, pulledLinks] : [localPositions, localLinks];
    if (override) {
      const localManual = manualIn(localPositions);
      const pulledManual = manualIn(pulledPositions);
      const chosenNonManual = nonManualIn(sidePositions);
      let chosenManual: TickerPosition[];
      let receiptSide: ReceiptSide;
      if (override.mode === "local") {
        chosenManual = !comparable && sameListing && pulledManual.length > 0
          ? restoreLotSources(pulledManual, localManual, [])
          : localManual;
        receiptSide = "local";
      } else if (override.mode === "pulled") {
        chosenManual = override.lots ?? pulledManual;
        receiptSide = !pulledHasPositions ? "both" : "pulled";
      } else {
        chosenManual = override.lots ?? [];
        receiptSide = override.receiptSide ?? "both";
      }
      receiptSides.set(portfolioId, receiptSide);
      positions.push(...chosenNonManual, ...chosenManual);
      const hasAny = chosenNonManual.length > 0 || chosenManual.length > 0;
      const keepLink = isDetached
        ? chosenManual.length > 0
        : override.unlinkIfEmpty
          ? hasAny
          : hasAny || (override.mode === "local" ? localLinks.includes(portfolioId) : override.mode === "pulled" ? pulledLinks.includes(portfolioId) : false);
      if (keepLink) portfolios.push(portfolioId);
    } else if (brokerSide && !isLocalOnly) {
      // A broker's timestamp governs imported holdings, never hand-entered
      // lots. Those use the same edit comparison as a manual portfolio.
      const localManual = manualIn(localPositions);
      const baselineManual = manualIn(baselinePositions);
      const manualEdited = comparable && (
        !sameManualLotBag(localManual, baselineManual) || explicitPriceBasisChanged(localManual, baselineManual)
      );
      const pulledManual = manualIn(pulledPositions);
      // First-pull matching keeps the local copies. Restore their missing
      // origins too, using the same intact-group check as the incoming side.
      const manual = !comparable ? mergeUntrackedManualPositions(
        sameListing ? restoreLotSources(pulledManual, localManual, []) : localManual, pulledManual,
      )
        : manualEdited ? localManual : pulledManual;
      receiptSides.set(portfolioId, !comparable ? "both" : manualEdited ? "local" : !pulledHasPositions ? "both" : "pulled");
      positions.push(...nonManualIn(sidePositions), ...manual);
      if (sideLinks.includes(portfolioId) || manual.length > 0) portfolios.push(portfolioId);
    } else {
      receiptSides.set(portfolioId, isLocalOnly ? "local-only" : !takePulled ? "local" : !pulledHasPositions ? "both" : "pulled");
      const chosen = isDetached
        ? manualIn(sidePositions)
        : sidePositions.filter((position) => position.portfolio === portfolioId);
      positions.push(...chosen);
      if (isDetached ? chosen.length > 0 : sideLinks.includes(portfolioId)) portfolios.push(portfolioId);
    }
  }

  // Either copy can predate saved currencies. Keep the known unit only for the same listing.
  const savedVenue = canonicalExchange(localExchange);
  const currencyVenue = pulled.exchange ?? localExchange;
  const inheritCurrency = local && !!savedVenue && typeof currencyVenue === "string"
    && canonicalExchange(currencyVenue) === savedVenue && agrees(local.isin, pulled.isin);
  const pulledCurrency = typeof pulled.currency === "string" ? pulled.currency.trim() : "";
  const currency = ownFieldsEdited
    ? local.currency || (inheritCurrency ? pulledCurrency : "")
    : pulledCurrency || (inheritCurrency ? local.currency : "");
  const { mergedLots, preservedReceipts, nextNativeLots } = mergeMergedLots(
    localMergedLots,
    pulledMergedLots,
    baselineMergedLots,
    localPositions,
    pulledPositions,
    baselinePositions,
    positions,
    merge.pulledAliasLots,
    merge.priorNativeLots?.get(String(pulled.ticker)),
    merge.priorBaselineNativeLots?.get(String(pulled.ticker)),
    merge.priorUnpushedAliasLots?.get(String(pulled.ticker)),
    receiptSides,
    comparable,
    Boolean(sameListing),
    !comparable ? "pulled" : ownFieldsEdited ? "local" : "pulled",
  );
  const record: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ...(ownFieldsEdited ? local : { ...local, ...pulled }),
      currency,
      ...(local ? { watchlists: mergeMemberships(local.watchlists, pulled.watchlists, syncedLists) } : {}),
      positions,
      portfolios,
      mergedLots,
      broker_contracts: local?.broker_contracts ?? [],
    }),
  };
  const resolved = clearLeftoverBrokerHoldings(record, merge.known) ?? record;
  if (preservedReceipts && merge.preservedReceipts) {
    merge.preservedReceipts.set(resolved.metadata.ticker, preservedReceipts);
  }
  if (merge.nextNativeLots) {
    merge.nextNativeLots.set(resolved.metadata.ticker, nextNativeLots);
  }
  return resolved;
}

/**
 * A ticker the pull did not carry: without what removed broker profiles left, without positions in
 * a broker portfolio whose later sync elsewhere no longer reports the ticker, and applying any
 * preflight-proven manual lot deletions or explicit conflict resolutions for omitted rows.
 */
export function withoutUnpulledHoldings(ticker: TickerRecord, merge: PulledTickersMerge): TickerRecord | null {
  const sold = (portfolioId: string) => merge.brokerPortfolios.get(portfolioId) === "pulled";
  const { metadata } = ticker;
  const normalized = normalizeStoredPositions(metadata.positions);
  const tickerOverrides = merge.manualLotOverrides?.get(metadata.ticker);
  const positions: TickerPosition[] = [];
  const overriddenManualPortfolios = new Set<string>();
  for (const position of normalized) {
    const isManual = position.broker === "manual";
    const isDetached = merge.detachedPortfolioIds?.has(position.portfolio) === true;
    if (!isManual) {
      if (isDetached || sold(position.portfolio)) continue;
      positions.push(position);
      continue;
    }
    const override = !(merge.localOnly && isLocalOnlyPortfolio({ id: position.portfolio }, merge.localOnly))
      ? tickerOverrides?.get(position.portfolio)
      : undefined;
    if (override) {
      if (override.mode === "local") {
        positions.push(position);
      } else {
        overriddenManualPortfolios.add(position.portfolio);
      }
      continue;
    }
    positions.push(position);
  }
  if (tickerOverrides) {
    for (const [portfolioId, override] of tickerOverrides) {
      if (merge.localOnly && isLocalOnlyPortfolio({ id: portfolioId }, merge.localOnly)) continue;
      if (override.mode === "local") continue;
      if (override.lots && override.lots.length > 0) {
        positions.push(...override.lots);
      }
      overriddenManualPortfolios.add(portfolioId);
    }
  }
  const held = new Set(positions.map((position) => position.portfolio));
  const portfolios = metadata.portfolios.filter((portfolioId) => {
    if (held.has(portfolioId)) return true;
    if (sold(portfolioId)) return false;
    if (merge.detachedPortfolioIds?.has(portfolioId)) return false;
    const override = tickerOverrides?.get(portfolioId);
    if (override?.unlinkIfEmpty && overriddenManualPortfolios.has(portfolioId)) return false;
    return true;
  });
  for (const portfolioId of held) {
    if (!portfolios.includes(portfolioId)) portfolios.push(portfolioId);
  }
  const positionsChanged = !sameAsStored(positions, metadata.positions);
  const portfoliosChanged = !sameAsStored(portfolios, metadata.portfolios);
  const kept = !positionsChanged && !portfoliosChanged
    ? ticker
    : { ...ticker, metadata: { ...metadata, positions, portfolios } };
  const cleaned = clearLeftoverBrokerHoldings(kept, merge.known) ?? kept;
  return cleaned === ticker ? null : cleaned;
}
