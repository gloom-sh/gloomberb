import type { AppState } from "../core/state/app/state";
import type { Portfolio, TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { hydratePosition, hydrateTickerMetadata, normalizeStoredPositions } from "../tickers/metadata";
import { isMigratableSuffixedAlias, mergedLotPortfolio } from "../portfolio/suffixed-listings";
import { listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../utils/exchanges";
import { fnv1aHashString, stableStringify } from "../utils/hash";
import { isRecord, recordOrNull } from "../utils/guards";
import { detachPortfolioFromBroker, idsOf } from "./broker-instances";
import { listsHoldingTickers, mergeConfigPayload } from "./config-merge";
import { isLocalOnlyPortfolio, localOnlyScope } from "./local-only";
import { sanitizePosition } from "./sanitize";
import {
  asStoredJson,
  collectionsBaselineDigest,
  countManualLotBag,
  lastSyncedTickersById,
  manualLotHoldingKey,
  readCollectionsMemo,
  readMergedLots,
  restoreLotSources,
  restorePriceBasis,
  sameBasisListing,
  sameListingIdentity,
  waitingPushes,
} from "./ticker-merge";
import type { SyncBaselineStore, SyncSnapshot } from "./types";
import type { UnreadRows } from "./unread-rows";

const CORE_CONFIG_ID = "core.config";
const CORE_COLLECTIONS_ID = "core.collections";

type ManualLotConflictKind = "concurrent-edit" | "untracked-diverged" | "removed-portfolio";

export type ManualLotConflictChoice = "keep-local" | "use-cloud" | "keep-both";

/** Manual lots that went out in a push nobody has answered: the cloud may hold them since the revision it was made on. */
interface SentLots {
  onRevision: number | null;
  lots: TickerPosition[];
}

/** What this device knows of one scope beyond the confirmed baseline. */
interface AdoptedScopeRecord {
  /** Normalized manual lots handed to local state when a pull was adopted, and the ones that pull held; the baseline's when absent. */
  local?: TickerPosition[];
  remote?: TickerPosition[];
  /** Only a pull of a later revision, or an answer, settles these. */
  sent?: SentLots[];
}

export interface ManualLotAdoptionCheckpoint {
  version: 1;
  accountId: string | null;
  revision: number | null;
  pulledDigest: string;
  baselineDigest: string | null;
  /** Keyed by ticker -> portfolioId -> adopted scope record. */
  scopes: Record<string, Record<string, AdoptedScopeRecord>>;
}

export interface ManualLotPortfolioOverride {
  mode: "local" | "pulled" | "exact";
  lots?: TickerPosition[];
  receiptSide?: "local" | "pulled" | "both";
  /** Explicit baseline local lots for the adoption checkpoint (used when resolving keep-local/keep-both against cloud). */
  adoptionLocal?: TickerPosition[];
  /** Cloud lots this scope adopted (or resolved against), recorded in the adoption checkpoint before awaits. */
  adoptionRemote?: TickerPosition[];
  /** True when the adoption checkpoint should record the post-merge local state for this scope. */
  recordAdoption?: boolean;
  /** Drop the portfolio link from the ticker if no positions remain in this portfolio after apply. */
  unlinkIfEmpty?: boolean;
}

export interface ManualLotConflictScope {
  id: string;
  kind: ManualLotConflictKind;
  portfolioId: string;
  portfolioName: string;
  ticker: string;
  localLots: TickerPosition[];
  cloudLots: TickerPosition[];
  combinedLots?: TickerPosition[];
  /** Exact replacement for this portfolio and listing, including units and FX origins. */
  resultLots: {
    "keep-local": TickerPosition[];
    "use-cloud": TickerPosition[];
    "keep-both"?: TickerPosition[];
  };
  choices: readonly ManualLotConflictChoice[];
  /** Present for `removed-portfolio`: the detached manual portfolio kept when choosing `keep-local`. */
  detachedPortfolio?: Portfolio;
}

export interface ManualLotConflict {
  id: string;
  accountId: string | null;
  remoteRevision: number | null;
  remoteDigest: string;
  localInputDigest: string;
  evidenceDigest: string;
  scopes: readonly ManualLotConflictScope[];
  dismissed: boolean;
  detectedAt: string;
}

export type ManualLotResolutionResult =
  | { ok: true; status: "applied" }
  | {
    ok: false;
    reason: "stale" | "invalid-choice" | "no-conflict" | "account-changed" | "unavailable" | "sync-failed";
    conflict: ManualLotConflict | null;
  };

export interface ManualLotApplyPlan {
  accountId: string | null;
  revision: number | null;
  pulledDigest: string;
  baselineDigest: string | null;
  overrides: ReadonlyMap<string, ReadonlyMap<string, ManualLotPortfolioOverride>>;
  detachedPortfolios: ReadonlyMap<string, Portfolio>;
  removedPortfolioIds: ReadonlySet<string>;
  priorAdoption: ManualLotAdoptionCheckpoint | null;
  progress: SyncBaselineStore["adoptionProgress"];
  hasIncomingAliasLots: boolean;
}

export type ManualLotPreflightResult =
  | { status: "clear"; plan?: ManualLotApplyPlan }
  | { status: "conflict"; conflict: Omit<ManualLotConflict, "id" | "dismissed" | "detectedAt"> };

function manualLotScopeId(portfolioId: string, ticker: string): string {
  return `${portfolioId}\u0000${ticker}`;
}

function digestValue(value: unknown): string {
  const serialized = stableStringify(asStoredJson(value));
  return `${fnv1aHashString(serialized)}:${serialized.length}`;
}

function manualLotsOf(positions: readonly TickerPosition[], portfolioId: string): TickerPosition[] {
  return positions.filter((position) => position.portfolio === portfolioId && position.broker === "manual");
}

function sortedBagSignature(lots: readonly TickerPosition[]): string[] {
  return lots.map((lot) => stableStringify(asStoredJson(sanitizePosition(lot)))).sort();
}

/** Only the lot bags the user actually deferred can reopen that review. */
export function reviewLots(scope: ManualLotConflictScope): string {
  const terms = (lots: TickerPosition[]) => sortedBagSignature(lots.map((lot) => ({
    ...lot, markPrice: undefined, marketValue: undefined, unrealizedPnl: undefined,
  })));
  return JSON.stringify([terms(scope.localLots), terms(scope.cloudLots)]);
}

function agreementsMatch(left: unknown, right: unknown): boolean {
  if (typeof left !== "string" || typeof right !== "string") return true;
  const a = left.trim().toUpperCase();
  const b = right.trim().toUpperCase();
  return !a || !b || a === b;
}

function provenSameListing(local: TickerMetadata | undefined, remote: Record<string, unknown> | undefined, tickerKey: string): boolean {
  if (!local || !remote) return true;
  return sameListingIdentity(local, remote, tickerKey)
    && agreementsMatch(local.cusip, remote.cusip)
    && agreementsMatch(local.assetCategory, remote.assetCategory);
}

const storedLots = (raw: unknown) => normalizeStoredPositions(raw).filter((lot) => lot.broker === "manual");

/** Validates and loads a persisted manual-lot adoption checkpoint; returns null if missing, corrupt, or out of scope. */
function readManualLotAdoptionCheckpoint(
  rawMemo: unknown,
  expectedAccountId: string | null,
  expectedBaselineDigest: string | null,
): ManualLotAdoptionCheckpoint | null {
  const { adoption: raw } = readCollectionsMemo(rawMemo, expectedBaselineDigest);
  if (!isRecord(raw) || raw.version !== 1) return null;
  const accountId = raw.accountId === null ? null : typeof raw.accountId === "string" ? raw.accountId : undefined;
  if (accountId === undefined || accountId !== expectedAccountId) return null;
  const baselineDigest = raw.baselineDigest === null
    ? null
    : typeof raw.baselineDigest === "string"
      ? raw.baselineDigest
      : undefined;
  if (baselineDigest === undefined || baselineDigest !== expectedBaselineDigest) return null;
  const revision = raw.revision === null
    ? null
    : typeof raw.revision === "number" && Number.isInteger(raw.revision)
      ? raw.revision
      : undefined;
  if (revision === undefined) return null;
  if (typeof raw.pulledDigest !== "string" || raw.pulledDigest.length === 0) return null;
  if (!isRecord(raw.scopes)) return null;
  const scopes: Record<string, Record<string, AdoptedScopeRecord>> = {};
  for (const [ticker, rawByPortfolio] of Object.entries(raw.scopes)) {
    if (!isRecord(rawByPortfolio)) return null;
    const byPortfolio: Record<string, AdoptedScopeRecord> = {};
    for (const [portfolioId, rawEntry] of Object.entries(rawByPortfolio)) {
      if (!isRecord(rawEntry)) return null;
      const adopted = Array.isArray(rawEntry.local) && Array.isArray(rawEntry.remote);
      const sent = waitingPushes(rawEntry.sent);
      if (!adopted && !sent.length) return null;
      byPortfolio[portfolioId] = {
        ...(adopted ? { local: storedLots(rawEntry.local), remote: storedLots(rawEntry.remote) } : {}),
        ...(sent.length ? { sent: sent.map(({ onRevision, lots }) => ({ onRevision, lots: storedLots(lots) })) } : {}),
      };
    }
    if (Object.keys(byPortfolio).length > 0) scopes[ticker] = byPortfolio;
  }
  return {
    version: 1,
    accountId,
    revision,
    pulledDigest: raw.pulledDigest,
    baselineDigest,
    scopes,
  };
}

/**
 * A process can stop between any two row acknowledgements. A pending checkpoint is
 * evidence only for the rows whose intended manual lots actually reached storage.
 * Leave the previous checkpoint in place for every other row, including a missing
 * first purchase. The transient field lives only in the device memo.
 */
export function pendingCollectionsMemo(
  next: Record<string, unknown>,
  plan: ManualLotApplyPlan,
  before: ReadonlyMap<string, TickerRecord>,
  changed: readonly TickerRecord[],
  batch: string,
): Record<string, unknown> {
  const { adoption, ...rest } = next;
  const expected = changed.map(({ metadata }) => [
    metadata.ticker, manualRowSignature(metadata.positions), manualRowSignature(before.get(metadata.ticker)?.metadata.positions),
  ]);
  return { ...rest, adoption: plan.priorAdoption, pendingAdoption: { batch, adoption, expected } };
}

function manualRowSignature(positions: unknown): string {
  return JSON.stringify(sortedBagSignature(storedLots(positions)));
}

/** Whether a row holds what a pull was to write there: undefined where it was edited since, or cannot be read. */
type RowWritten = (ticker: string, written: string, before: unknown) => boolean | undefined;

const lookAtRow = (tickers: ReadonlyMap<string, TickerRecord>, unread?: UnreadRows): RowWritten => (ticker, written, before) => {
  if (unread?.has(ticker)) return undefined;
  const held = manualRowSignature(tickers.get(ticker)?.metadata.positions);
  return held === written ? true : held === before ? false : undefined;
};

function recoverAdoption(
  rawMemo: unknown, accountId: string | null, baselineDigest: string | null,
  savedRows: number | SyncBaselineStore["adoptionProgress"], isWritten: RowWritten,
): ManualLotAdoptionCheckpoint | null {
  const prior = readManualLotAdoptionCheckpoint(rawMemo, accountId, baselineDigest);
  const pending = recordOrNull(recordOrNull(rawMemo)?.pendingAdoption);
  if (!pending || !Array.isArray(pending.expected) || typeof pending.batch !== "string") return prior;
  const next = readManualLotAdoptionCheckpoint(pending, accountId, baselineDigest);
  if (!next) return prior;
  // An acknowledged row can have been edited back to its pre-pull terms.
  // Compare only unacknowledged writes, including the row in flight at a crash.
  const saved = typeof savedRows === "number" ? savedRows : savedRows?.load(pending.batch) ?? 0;
  if (saved < 0 || saved > pending.expected.length) return prior;
  for (const [at, entry] of pending.expected.slice(saved).entries()) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") return prior;
    const [ticker, written, before] = entry;
    const isSaved = isWritten(ticker, written, before);
    if (isSaved) continue;
    const scopes = { ...prior?.scopes[ticker] };
    // Only the row in flight can have been written unseen. Edited since, its lots are ones both sides may have held.
    if (at === 0 && isSaved === undefined) {
      for (const [portfolioId, { remote }] of Object.entries(next.scopes[ticker] ?? {})) {
        if (remote) scopes[portfolioId] = { ...scopes[portfolioId], sent: [...scopes[portfolioId]?.sent ?? [], { onRevision: null, lots: remote }] };
      }
    }
    if (Object.keys(scopes).length > 0) next.scopes[ticker] = scopes;
    else delete next.scopes[ticker];
  }
  return next;
}

/**
 * The collections memo without the pull that stopped between its rows, which counts for the ones that were saved: null
 * when there is none. Asked while the rows are as that pull left them, since an edit hides which of them it reached:
 * right as it stops, with their number, and as the app opens after it. A row that is missing then is left for the
 * next pull to look into.
 */
export function withStoppedPullSettled(rawMemo: unknown, { accountId, baselineDigest, saved, tickers }: {
  accountId: string | null;
  baselineDigest: () => string | null;
  saved: number | SyncBaselineStore["adoptionProgress"];
  tickers?: ReadonlyMap<string, TickerRecord>;
}): { memo: Record<string, unknown>; batch: unknown } | null {
  const { pendingAdoption, adoption: _adoption, ...rest } = recordOrNull(rawMemo) ?? {};
  const pending = recordOrNull(pendingAdoption);
  if (!pending) return null;
  let missing = false;
  const adoption = recoverAdoption(rawMemo, accountId, baselineDigest(), saved, (...row) => {
    missing ||= tickers?.has(row[0]) === false;
    return tickers ? lookAtRow(tickers)(...row) : false;
  });
  return missing ? null : { memo: { ...rest, ...(adoption ? { adoption } : {}) }, batch: pending.batch };
}

/** Builds the immutable adoption checkpoint right before dispatching/persisting a pulled collections apply. */
export function buildManualLotAdoptionCheckpoint(
  plan: ManualLotApplyPlan,
  afterTickers: ReadonlyMap<string, TickerRecord>,
): ManualLotAdoptionCheckpoint | null {
  const scopes: Record<string, Record<string, AdoptedScopeRecord>> = {};
  for (const [ticker, byPortfolio] of Object.entries(plan.priorAdoption?.scopes ?? {})) {
    if (Object.keys(byPortfolio).length > 0) scopes[ticker] = { ...byPortfolio };
  }
  for (const [ticker, byPortfolio] of plan.overrides) {
    const afterRecord = afterTickers.get(ticker);
    const afterPositions = normalizeStoredPositions(afterRecord?.metadata.positions);
    for (const [portfolioId, override] of byPortfolio) {
      if (!override.recordAdoption) continue;
      const adoptedLocal = (override.adoptionLocal ?? manualLotsOf(afterPositions, portfolioId)).map((lot) => sanitizePosition(lot));
      const adoptedRemote = (override.adoptionRemote ?? adoptedLocal).map((lot) => sanitizePosition(lot));
      const tickerScopes = scopes[ticker] ?? {};
      const sent = waitingPushes<SentLots>(tickerScopes[portfolioId]?.sent, plan.revision);
      tickerScopes[portfolioId] = { local: adoptedLocal, remote: adoptedRemote, ...(sent.length ? { sent } : {}) };
      scopes[ticker] = tickerScopes;
    }
  }
  if (Object.keys(scopes).length === 0) return null;
  return {
    version: 1,
    accountId: plan.accountId,
    revision: plan.revision,
    pulledDigest: plan.pulledDigest,
    baselineDigest: plan.baselineDigest,
    scopes,
  };
}

/**
 * The collections memo with what a push is about to say of the manual lots, or null when it changes none of the
 * cloud's. Kept before the push goes out: whatever becomes of its answer, and of this app, the lots in it are known to
 * have been sent from here.
 */
export function withSentLots({ memo, accountId, baselineCollections, pulledCollections, sentCollections, revision, tickers, progress, unread }: {
  memo: unknown;
  accountId: string | null;
  baselineCollections: unknown;
  /** The cloud's copy this push replaces, or null when it has none. */
  pulledCollections: unknown;
  sentCollections: unknown;
  revision: number | null;
  tickers: ReadonlyMap<string, TickerRecord>;
  progress: SyncBaselineStore["adoptionProgress"];
  unread?: UnreadRows;
}): Record<string, unknown> | null {
  const pulled = lastSyncedTickersById(pulledCollections);
  const sent = lastSyncedTickersById(sentCollections);
  if (!sent) return null;
  const baselineDigest = collectionsBaselineDigest(baselineCollections);
  const adoption = recoverAdoption(memo, accountId, baselineDigest, progress, lookAtRow(tickers, unread));
  const scopes = { ...adoption?.scopes };
  let added = false;
  for (const ticker of new Set([...pulled?.keys() ?? [], ...sent.keys()])) {
    // Sent as it was pulled.
    if (unread?.has(ticker)) continue;
    const [there, own] = [storedLots(pulled?.get(ticker)?.positions), storedLots(sent.get(ticker)?.positions)];
    for (const portfolioId of new Set([...there, ...own].map((lot) => lot.portfolio))) {
      const lots = manualLotsOf(own, portfolioId);
      const entry = scopes[ticker]?.[portfolioId];
      if (sameLots(lots, manualLotsOf(there, portfolioId))
        || entry?.sent?.some((push) => push.onRevision === revision && sameLots(push.lots, lots))) continue;
      const push = { onRevision: revision, lots: lots.map((lot) => sanitizePosition(lot)) };
      scopes[ticker] = { ...scopes[ticker], [portfolioId]: { ...entry, sent: [...entry?.sent ?? [], push] } };
      added = true;
    }
  }
  if (!added) return null;
  const { adoption: _adoption, pendingAdoption: _pending, ...rest } = recordOrNull(memo) ?? {};
  return {
    ...(rest.baselineDigest === baselineDigest ? rest : { baselineDigest }),
    adoption: {
      ...(adoption ?? { version: 1, accountId, revision, pulledDigest: computeCollectionsPullDigest(pulledCollections), baselineDigest }),
      scopes,
    },
  };
}

/** Digest of all local manual-lot and portfolio/broker inputs that conflict detection depends on. */
export function computeManualLotLocalInputDigest(state: Pick<AppState, "config" | "tickers">): string {
  const scope = localOnlyScope(state.config);
  const portfolios = state.config.portfolios
    .filter((portfolio) => !(scope && isLocalOnlyPortfolio(portfolio, scope)))
    .map((portfolio) => ({
      id: portfolio.id,
      name: portfolio.name,
      currency: portfolio.currency,
      brokerId: portfolio.brokerId ?? null,
      brokerInstanceId: portfolio.brokerInstanceId ?? null,
      brokerAccountId: portfolio.brokerAccountId ?? null,
      lastSyncedAt: portfolio.lastSyncedAt ?? null,
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const brokerInstances = state.config.brokerInstances
    .filter((instance) => !(scope && scope.instanceIds.has(instance.id)))
    .map((instance) => instance.id)
    .sort();
  const holdings: Record<string, {
    exchange: string;
    currency: string;
    isin: string | null;
    cusip: string | null;
    assetCategory: string | null;
    lots: Record<string, string[]>;
    receipts: Record<string, string[]>;
  }> = {};
  for (const ticker of [...state.tickers.keys()].sort()) {
    const metadata = state.tickers.get(ticker)!.metadata;
    const normalized = normalizeStoredPositions(metadata.positions);
    const byPortfolio = new Map<string, TickerPosition[]>();
    for (const position of normalized) {
      if (position.broker !== "manual") continue;
      if (scope && isLocalOnlyPortfolio({ id: position.portfolio }, scope)) continue;
      const list = byPortfolio.get(position.portfolio) ?? [];
      list.push(position);
      byPortfolio.set(position.portfolio, list);
    }
    const receipts = readMergedLots(metadata.mergedLots);
    if (!byPortfolio.size && !Object.keys(receipts).length) continue;
    const lots: Record<string, string[]> = {};
    for (const portfolioId of [...byPortfolio.keys()].sort()) {
      lots[portfolioId] = sortedBagSignature(byPortfolio.get(portfolioId)!);
    }
    holdings[ticker] = {
      exchange: typeof metadata.exchange === "string" ? metadata.exchange : "",
      currency: typeof metadata.currency === "string" ? metadata.currency : "",
      isin: typeof metadata.isin === "string" ? metadata.isin : null,
      cusip: typeof metadata.cusip === "string" ? metadata.cusip : null,
      assetCategory: typeof metadata.assetCategory === "string" ? metadata.assetCategory : null,
      receipts, lots,
    };
  }
  return digestValue({ portfolios, brokerInstances, holdings });
}

function computeCollectionsPullDigest(collectionsPayload: unknown): string {
  return digestValue(collectionsPayload ?? null);
}

export function computeManualLotRemoteDigest(snapshot: SyncSnapshot): string {
  const configPayload = recordOrNull(snapshot.contributors[CORE_CONFIG_ID]?.payload);
  const collectionsPayload = recordOrNull(snapshot.contributors[CORE_COLLECTIONS_ID]?.payload);
  return digestValue({
    config: configPayload ? {
      portfolios: configPayload.portfolios ?? null,
      brokerInstances: configPayload.brokerInstances ?? null,
      brokerInstancesMergedById: configPayload.brokerInstancesMergedById ?? null,
    } : null,
    collections: collectionsPayload ?? null,
  });
}

export function computeManualLotEvidenceDigest(
  accountId: string | null,
  baselineConfig: unknown,
  baselineCollections: unknown,
  rawCollectionsMemo: unknown,
): string {
  const baselineDigest = collectionsBaselineDigest(baselineCollections);
  const baseCfg = recordOrNull(baselineConfig);
  return digestValue({
    accountId,
    baselineDigest,
    baselineConfigPortfolios: baseCfg?.portfolios ?? null,
    baselineConfigBrokers: baseCfg?.brokerInstances ?? null,
    collectionsMemo: rawCollectionsMemo,
  });
}

/** Validates a caller's resolution choice map against a concrete conflict before applying. */
export function normalizeManualLotChoices(
  conflict: ManualLotConflict,
  choice: ManualLotConflictChoice | Record<string, ManualLotConflictChoice>,
): Record<string, ManualLotConflictChoice> | null {
  const resolved: Record<string, ManualLotConflictChoice> = {};
  for (const scope of conflict.scopes) {
    const picked = typeof choice === "string" ? choice : choice[scope.id];
    if (!picked || !scope.choices.includes(picked)) return null;
    resolved[scope.id] = picked;
  }
  return resolved;
}

/** Finds incoming suffixed alias rows and the canonical listing keys they target (for #3507 compatibility). */
function findIncomingAliasTargets(
  pulledTickers: readonly Record<string, unknown>[],
  localTickers: ReadonlyMap<string, TickerRecord>,
  baselineTickers: ReadonlyMap<string, Record<string, unknown>> | null,
): { canonicalWithIncomingAlias: Set<string>; aliasKeysToSkip: Set<string> } {
  const canonicalWithIncomingAlias = new Set<string>();
  const aliasKeysToSkip = new Set<string>();
  const pulledByKey = new Map(pulledTickers.map((row) => [String(row.ticker), row]));
  const noteSupply = (target: string, alias: string) => {
    for (const lot of normalizeStoredPositions(pulledByKey.get(alias)?.positions)) {
      if (lot.broker === "manual") canonicalWithIncomingAlias.add(manualLotScopeId(lot.portfolio, target));
    }
  };
  const allRows = new Map<string, { exchange?: unknown; mergedLots?: unknown }>();
  for (const [key, row] of localTickers) allRows.set(key, row.metadata);
  if (baselineTickers) {
    for (const [key, row] of baselineTickers) {
      if (!allRows.has(key)) allRows.set(key, row);
    }
  }
  for (const row of pulledTickers) {
    const key = String(row.ticker);
    if (!allRows.has(key)) allRows.set(key, row);
  }
  for (const [canonicalKey, row] of allRows) {
    const mergedLots = readMergedLots(row.mergedLots);
    for (const aliasKey of Object.keys(mergedLots)) {
      if (pulledByKey.has(aliasKey)) {
        noteSupply(canonicalKey, aliasKey);
        aliasKeysToSkip.add(aliasKey);
      }
    }
  }
  const keysBySymbol = new Map<string, string[]>();
  for (const key of allRows.keys()) {
    const { symbol } = parsePublicTickerKey(key);
    const list = keysBySymbol.get(symbol) ?? [];
    list.push(key);
    keysBySymbol.set(symbol, list);
  }
  const resolveCanonicalTarget = (symbol: string, exchange: string): string | null => {
    const onVenue = (key: string) => {
      const saved = allRows.get(key)?.exchange;
      return typeof saved === "string" && canonicalExchange(saved) === exchange;
    };
    const venueKey = publicTickerKey(symbol, exchange);
    if (onVenue(symbol)) return symbol;
    if (onVenue(venueKey)) return venueKey;
    const named = keysBySymbol.get(symbol)?.find((key) => !!parsePublicTickerKey(key).exchange && onVenue(key));
    return named ?? venueKey;
  };
  for (const row of pulledTickers) {
    const hydrated = hydrateTickerMetadata(row);
    if (!isMigratableSuffixedAlias(hydrated)) continue;
    const parsed = parsePublicTickerKey(hydrated.ticker);
    if (!tickerHasListingSuffix(parsed.symbol)) continue;
    const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? hydrated.exchange);
    if (!venue) continue;
    aliasKeysToSkip.add(hydrated.ticker);
    const target = resolveCanonicalTarget(venue.symbol, venue.exchange);
    if (target) noteSupply(target, hydrated.ticker);
  }
  for (const [key, record] of localTickers) {
    if (!isMigratableSuffixedAlias(record.metadata)) continue;
    const parsed = parsePublicTickerKey(key);
    const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? record.metadata.exchange);
    if (!venue) continue;
    const target = resolveCanonicalTarget(venue.symbol, venue.exchange);
    if (target && (pulledByKey.has(target) || localTickers.has(target))) {
      aliasKeysToSkip.add(key);
    }
  }
  return { canonicalWithIncomingAlias, aliasKeysToSkip };
}

/**
 * Counts manual receipt lot keys in `mergedLots` for one portfolio, normalized through
 * `manualLotHoldingKey` so receipts can be compared directly against normalized manual lots.
 */
function countManualReceiptHoldingKeys(mergedLots: Record<string, string[]>, portfolioId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const lots of Object.values(mergedLots)) {
    for (const fp of lots) {
      if (mergedLotPortfolio(fp) !== portfolioId) continue;
      try {
        const parsed: unknown = JSON.parse(fp);
        if (!Array.isArray(parsed) || parsed.length !== 10) continue;
        const [portfolio, shares, avgCost, currency, dateAcquired, costFxRate, costFxCurrency, broker, side, multiplier] = parsed;
        if (typeof portfolio !== "string" || typeof shares !== "number" || broker !== "manual") continue;
        const hydrated = hydratePosition({
          portfolio,
          shares,
          ...(typeof avgCost === "number" ? { avgCost } : {}),
          ...(typeof currency === "string" ? { currency } : {}),
          ...(typeof dateAcquired === "string" ? { dateAcquired } : {}),
          ...(typeof costFxRate === "number" && typeof costFxCurrency === "string" ? { costFxRate, costFxCurrency } : {}),
          broker,
          ...(side === "long" || side === "short" ? { side } : {}),
          ...(typeof multiplier === "number" ? { multiplier } : {}),
        });
        const key = manualLotHoldingKey(hydrated);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } catch {
        continue;
      }
    }
  }
  return counts;
}

/**
 * True when `remote` differs from `baseline` ONLY by adding manual lots explicitly accounted for
 * by newly added `mergedLots` alias migration receipts in `pulledMergedLots` (#3507).
 */
function isAliasMigrationOnlyRemoteChange(
  baselineLots: readonly TickerPosition[],
  remoteLots: readonly TickerPosition[],
  baselineMergedLots: Record<string, string[]>,
  pulledMergedLots: Record<string, string[]>,
  portfolioId: string,
): boolean {
  const pulledReceipts = countManualReceiptHoldingKeys(pulledMergedLots, portfolioId);
  if (pulledReceipts.size === 0) return false;
  const baseReceipts = countManualReceiptHoldingKeys(baselineMergedLots, portfolioId);
  const newReceipts = new Map<string, number>();
  for (const [key, count] of pulledReceipts) {
    const added = count - (baseReceipts.get(key) ?? 0);
    if (added > 0) newReceipts.set(key, added);
  }
  if (newReceipts.size === 0) return false;
  const baseCounts = countManualLotBag(baselineLots);
  const remoteCounts = countManualLotBag(remoteLots);
  for (const [key, baseCount] of baseCounts) {
    if ((remoteCounts.get(key) ?? 0) < baseCount) return false;
  }
  let explainedExtra = 0;
  for (const [key, remoteCount] of remoteCounts) {
    const extra = remoteCount - (baseCounts.get(key) ?? 0);
    if (extra <= 0) continue;
    if ((newReceipts.get(key) ?? 0) < extra) return false;
    explainedExtra += extra;
  }
  return explainedExtra > 0;
}

/**
 * True on an untracked first pull when local and remote differ ONLY on lots covered by
 * `mergedLots` alias migration receipts in this portfolio (e.g. a legacy cloud snapshot carrying
 * receiptless canonical + alias copies of already-migrated lots, #3507).
 * Unrelated portfolios or un-receipted lot terms never match this check.
 */
function isUntrackedAliasMigrationOnlyDifference(
  localLots: readonly TickerPosition[],
  remoteLots: readonly TickerPosition[],
  localMergedLots: Record<string, string[]>,
  pulledMergedLots: Record<string, string[]>,
  portfolioId: string,
): boolean {
  const localReceipts = countManualReceiptHoldingKeys(localMergedLots, portfolioId);
  const pulledReceipts = countManualReceiptHoldingKeys(pulledMergedLots, portfolioId);
  if (localReceipts.size === 0 && pulledReceipts.size === 0) return false;
  const localCounts = countManualLotBag(localLots);
  const remoteCounts = countManualLotBag(remoteLots);
  const keys = new Set([...localCounts.keys(), ...remoteCounts.keys()]);
  for (const key of keys) {
    const l = localCounts.get(key) ?? 0;
    const r = remoteCounts.get(key) ?? 0;
    if (l === r) continue;
    const receiptBudget = Math.max(localReceipts.get(key) ?? 0, pulledReceipts.get(key) ?? 0);
    if (receiptBudget <= 0 || Math.abs(l - r) > receiptBudget) return false;
  }
  return true;
}

function sameLots(left: readonly TickerPosition[], right: readonly TickerPosition[]): boolean {
  if (left.length !== right.length) return false;
  const other = sortedBagSignature(right);
  return sortedBagSignature(left).every((key, index) => key === other[index]);
}

/** What each side held when they last agreed; null when they never did. */
interface LotBase {
  local: TickerPosition[] | null;
  cloud: TickerPosition[] | null;
}

/** What one such base makes of a scope: a side to take, or a question. */
type LotVerdict = { localLots: TickerPosition[]; cloudLots: TickerPosition[] } & (
  | { take: "nothing" | "either" | "local" | "cloud"; ask?: undefined; combinedLots?: undefined }
  | { take?: undefined; ask: ManualLotConflictKind; combinedLots: TickerPosition[] | undefined }
);

/** These lots, whatever the merge makes of them. Until a push succeeds they differ from the cloud's, the last both sides agreed on. */
function exactly(
  lots: TickerPosition[], cloudLots: TickerPosition[], receiptSide: ManualLotPortfolioOverride["receiptSide"],
): ManualLotPortfolioOverride {
  return {
    mode: "exact", lots, receiptSide, unlinkIfEmpty: !lots.length,
    recordAdoption: true, adoptionLocal: cloudLots, adoptionRemote: cloudLots,
  };
}

function groupLots(lots: readonly TickerPosition[]): Map<string, TickerPosition[]> {
  const groups = new Map<string, TickerPosition[]>();
  for (const lot of lots) {
    const key = manualLotHoldingKey(lot);
    const group = groups.get(key) ?? [];
    group.push(lot);
    groups.set(key, group);
  }
  return groups;
}

/**
 * Holding terms locate the group, never the copy. Take a changed group intact if
 * the other side retained the entire reference bag, including units and origins.
 * With no shared copies, Keep both explicitly retains every purchase. An overlap
 * without history or two edits to a shared group cannot be paired safely.
 */
function computeCombinedLots(
  localLots: TickerPosition[], cloudLots: TickerPosition[], reference: TickerPosition[] | null,
): TickerPosition[] | undefined {
  const base = groupLots(reference ?? []);
  const local = groupLots(localLots);
  const cloud = groupLots(cloudLots);
  const combined: TickerPosition[] = [];
  for (const key of new Set([...base.keys(), ...local.keys(), ...cloud.keys()])) {
    const original = base.get(key) ?? [];
    const here = local.get(key) ?? [];
    const there = cloud.get(key) ?? [];
    if (sameLots(original, here)) combined.push(...there);
    else if (sameLots(original, there)) combined.push(...here);
    else if (reference && !original.length) combined.push(...here, ...there);
    else return undefined;
  }
  return sameLots(combined, localLots) || sameLots(combined, cloudLots) ? undefined : combined;
}

/**
 * Manual-lot preflight run BEFORE either `core.config` or `core.collections` mutates local state or disk.
 * When `resolution` is omitted, returns `{ status: "conflict", conflict }` whenever any non-local-only
 * `(portfolio, listing)` has ambiguous manual-lot changes or a remote profile/portfolio removal affecting
 * unresolved local manual lots. When `resolution` is provided, applies those validated choices into a
 * scoped `ManualLotApplyPlan`.
 */
export function evaluateManualLotPreflight({
  snapshot,
  ownWriter,
  unread,
  revision,
  state,
  baselineState,
  accountId,
  baselineConfig,
  baselineCollections,
  configMemo,
  collectionsMemo,
  progress,
  hasConfigContributor,
  hasCollectionsContributor,
  resolution,
}: {
  snapshot: SyncSnapshot;
  /** This device wrote the cloud copy, in this run or an earlier one. */
  ownWriter: boolean;
  /** Rows this device cannot say anything of: whatever the cloud holds for them stays its own. */
  unread?: UnreadRows;
  revision: number | null;
  state: AppState;
  baselineState: AppState;
  accountId: string | null;
  baselineConfig: unknown;
  baselineCollections: unknown;
  configMemo: unknown;
  collectionsMemo: unknown;
  progress?: SyncBaselineStore["adoptionProgress"];
  hasConfigContributor: boolean;
  hasCollectionsContributor: boolean;
  resolution?: Record<string, ManualLotConflictChoice>;
}): ManualLotPreflightResult {
  if (!hasConfigContributor && !hasCollectionsContributor) return { status: "clear" };
  const rawConfigPayload = hasConfigContributor ? snapshot.contributors[CORE_CONFIG_ID]?.payload : undefined;
  const rawCollectionsPayload = hasCollectionsContributor ? snapshot.contributors[CORE_COLLECTIONS_ID]?.payload : undefined;
  if (rawConfigPayload === undefined && rawCollectionsPayload === undefined) return { status: "clear" };

  const scope = localOnlyScope(state.config);
  const localPortfoliosById = new Map(state.config.portfolios.map((portfolio) => [portfolio.id, portfolio] as const));

  // 1. Simulate config merge purely to identify portfolios removed by this pull (broker profile or manual portfolio removal).
  const removingPortfolios = new Map<string, Portfolio>();
  const detachedPortfolios = new Map<string, Portfolio>();
  // Kept here and no longer listed there: what the pull says of its lots is that deletion, not a sale.
  const survivingPortfolioIds = new Set<string>();
  // Deleted here and still listed there: lots bought there since bring it back, or they would be in no portfolio.
  const deletedPortfolios = new Map<string, Portfolio>();
  if (rawConfigPayload !== undefined) {
    const pushedAt = snapshot.contributors[CORE_CONFIG_ID]?.updatedAt;
    const simulated = mergeConfigPayload(
      state.config,
      rawConfigPayload,
      baselineState.config,
      baselineConfig,
      { memo: configMemo, pushedAt },
      scope,
      listsHoldingTickers(state.tickers.values(), baselineConfig, unread),
    );
    if (simulated) {
      const remaining = new Map(simulated.portfolios.map((portfolio) => [portfolio.id, portfolio]));
      for (const portfolio of state.config.portfolios) {
        if (scope && isLocalOnlyPortfolio(portfolio, scope)) continue;
        const kept = remaining.get(portfolio.id);
        if (!kept) removingPortfolios.set(portfolio.id, portfolio);
        else if (portfolio.brokerId && !kept.brokerId) detachedPortfolios.set(portfolio.id, kept);
      }
      const listed = recordOrNull(rawConfigPayload)?.portfolios;
      if (Array.isArray(listed)) {
        const listedIds = idsOf(listed);
        for (const id of localPortfoliosById.keys()) if (remaining.has(id) && !listedIds.has(id)) survivingPortfolioIds.add(id);
        for (const entry of listed) {
          if (isRecord(entry) && typeof entry.id === "string" && !remaining.has(entry.id) && !localPortfoliosById.has(entry.id)) {
            deletedPortfolios.set(entry.id, detachPortfolioFromBroker(entry as unknown as Portfolio));
          }
        }
      }
    }
  }

  // 2. Inspect collections payload completeness, baseline, and validated adoption checkpoint.
  const collectionsPayload = recordOrNull(rawCollectionsPayload);
  const pulledTickersList = collectionsPayload && Array.isArray(collectionsPayload.tickers)
    ? collectionsPayload.tickers.filter((entry): entry is Record<string, unknown> => (
      isRecord(entry) && typeof entry.ticker === "string"
    ))
    : null;
  const pulledTickersById = pulledTickersList
    ? new Map(pulledTickersList.map((row) => [String(row.ticker), row] as const))
    : null;
  const baselineTickers = lastSyncedTickersById(baselineCollections);
  const baselineDigest = collectionsBaselineDigest(baselineCollections);
  const pulledDigest = computeCollectionsPullDigest(collectionsPayload);
  const adoption = recoverAdoption(collectionsMemo, accountId, baselineDigest, progress, lookAtRow(state.tickers, unread));
  const incomingMatchesAdoptedSnapshot = !!adoption
    && adoption.pulledDigest === pulledDigest
    && (adoption.revision === null || revision === null || adoption.revision === revision);

  const { canonicalWithIncomingAlias, aliasKeysToSkip } = pulledTickersList
    ? findIncomingAliasTargets(pulledTickersList, state.tickers, baselineTickers)
    : { canonicalWithIncomingAlias: new Set<string>(), aliasKeysToSkip: new Set<string>() };

  // Collect all candidate tickers that have manual lots in local, pulled, baseline, or adoption.
  const allTickers = new Set<string>();
  for (const ticker of state.tickers.keys()) allTickers.add(ticker);
  if (pulledTickersById) {
    for (const ticker of pulledTickersById.keys()) allTickers.add(ticker);
  }
  if (baselineTickers) {
    for (const ticker of baselineTickers.keys()) allTickers.add(ticker);
  }
  if (adoption) {
    for (const ticker of Object.keys(adoption.scopes)) allTickers.add(ticker);
  }

  const pulledConfigPortfolios = new Map<string, string>();
  const rawCfgRecord = recordOrNull(rawConfigPayload);
  for (const list of [collectionsPayload?.portfolios, rawCfgRecord?.portfolios]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isRecord(entry) && typeof entry.id === "string" && typeof entry.name === "string") {
        pulledConfigPortfolios.set(entry.id, entry.name);
      }
    }
  }
  const portfolioNameOf = (portfolioId: string): string => (
    localPortfoliosById.get(portfolioId)?.name
    ?? pulledConfigPortfolios.get(portfolioId)
    ?? portfolioId
  );

  const overrides = new Map<string, Map<string, ManualLotPortfolioOverride>>();
  const setOverride = (ticker: string, portfolioId: string, override: ManualLotPortfolioOverride) => {
    const map = overrides.get(ticker) ?? new Map<string, ManualLotPortfolioOverride>();
    map.set(portfolioId, override);
    overrides.set(ticker, map);
  };
  const conflicts: ManualLotConflictScope[] = [];
  // Portfolios with anything left in them once this pull is applied, and those the user let go with their lots.
  const heldPortfolioIds = new Set<string>();
  const givenUpPortfolioIds = new Set<string>();

  for (const ticker of [...allTickers].sort()) {
    if (unread?.has(ticker)) continue;
    const localRecord = state.tickers.get(ticker);
    const localMeta = localRecord?.metadata;
    const pulledRow = pulledTickersById?.get(ticker);
    const baselineRow = baselineTickers?.get(ticker);
    const adoptionForTicker = adoption?.scopes[ticker];

    const rawLocalPositions = normalizeStoredPositions(localMeta?.positions);
    const rawBaselinePositions = normalizeStoredPositions(baselineRow?.positions);
    const startMeta = baselineState.tickers.get(ticker)?.metadata;
    const rawStartPositions = normalizeStoredPositions(startMeta?.positions);
    const pulledHasRow = pulledRow !== undefined;
    const pulledHasPositions = pulledHasRow && Array.isArray(pulledRow.positions);
    const rawPulledPositions = pulledHasPositions ? normalizeStoredPositions(pulledRow.positions) : [];

    // Fill only omissions. Passing an empty baseline keeps explicit peer origins
    // intact here: the three-way comparison below decides which side edited them.
    const provenListing = provenSameListing(localMeta, pulledRow, ticker);
    const sameBasis = !!localMeta && !!pulledRow && sameBasisListing(localMeta, pulledRow);
    const restore = (source: TickerPosition[], target: TickerPosition[]) => {
      const priced = sameBasis ? restorePriceBasis(source, target) : target;
      return provenListing ? restoreLotSources(source, priced, []) : priced;
    };
    const baselineListing = baselineRow ? hydrateTickerMetadata(baselineRow) : undefined;
    const compatibleBase = provenSameListing(localMeta, baselineRow, ticker)
      && provenSameListing(baselineListing, pulledRow, ticker);

    const localMergedLots = readMergedLots(localMeta?.mergedLots);
    const baselineMergedLots = readMergedLots(baselineRow?.mergedLots);
    const pulledMergedLots = readMergedLots(pulledRow?.mergedLots);

    const portfolioIds = new Set<string>();
    for (const lot of rawLocalPositions) if (lot.broker === "manual") portfolioIds.add(lot.portfolio);
    for (const lot of rawPulledPositions) if (lot.broker === "manual") portfolioIds.add(lot.portfolio);
    for (const lot of rawBaselinePositions) if (lot.broker === "manual") portfolioIds.add(lot.portfolio);
    if (adoptionForTicker) {
      for (const portfolioId of Object.keys(adoptionForTicker)) portfolioIds.add(portfolioId);
    }

    for (const portfolioId of [...portfolioIds].sort()) {
      if (scope && isLocalOnlyPortfolio({ id: portfolioId }, scope)) continue;
      const id = manualLotScopeId(portfolioId, ticker);
      const hasAlias = canonicalWithIncomingAlias.has(id);
      const hasRemoteInfo = pulledHasPositions || (pulledTickersById !== null && !pulledHasRow && !hasAlias);
      const baselineLots = baselineTickers !== null ? manualLotsOf(rawBaselinePositions, portfolioId) : null;
      const adoptedScope = adoptionForTicker?.[portfolioId] ?? null;
      const removingPortfolio = removingPortfolios.get(portfolioId);
      const local = manualLotsOf(rawLocalPositions, portfolioId);
      const remote = manualLotsOf(rawPulledPositions, portfolioId);

      /** What to do where `localBase` and `cloudBase` are what each side held when they last agreed. */
      const judge = ({ local: localBase, cloud: cloudBase }: LotBase): LotVerdict => {
        const here = localBase && compatibleBase ? restore(localBase, local) : local;
        const there = !hasRemoteInfo ? null : cloudBase && compatibleBase ? restore(cloudBase, remote) : remote;
        const localChanged = !localBase || !sameLots(here, localBase);
        const localLots = restore(there ?? [], here);
        const cloudLots = restore(here, there ?? []);
        const lots = { localLots, cloudLots };
        const ask = (kind: ManualLotConflictKind): LotVerdict => ({
          ...lots, ask: kind,
          // An older copy of this device's own holds no purchase of someone else's to add.
          combinedLots: kind !== "removed-portfolio" && !ownWriter && provenListing && compatibleBase
            && (!localBase || !cloudBase || sameLots(localBase, cloudBase))
            ? computeCombinedLots(localLots, cloudLots, cloudBase) : undefined,
        });

        if (removingPortfolio && localLots.length) {
          // Check the actual rows, even aliases that will migrate after config cleanup.
          return !localChanged && there?.length === 0 ? { ...lots, take: "cloud" } : ask("removed-portfolio");
        }
        // Lots the cloud dropped with a portfolio kept here went in no sale.
        if (survivingPortfolioIds.has(portfolioId) && localLots.length && there && cloudBase && !sameLots(there, cloudBase)) {
          return ask("removed-portfolio");
        }
        if (there === null || (aliasKeysToSkip.has(ticker) && (!here.length || !there.length))) return { ...lots, take: "nothing" };
        if (cloudBase) {
          // Adopted rows and confirmed rows follow the same comparison. A rejected
          // push can leave different local and incoming reference bags.
          const newAlias = !!adoptedScope?.remote && !incomingMatchesAdoptedSnapshot && hasAlias;
          const remoteChanged = newAlias || !sameLots(there, cloudBase);
          if (!localChanged && !remoteChanged) return { ...lots, take: "either" };
          if (!localChanged || (!localLots.length && !cloudLots.length)) return { ...lots, take: "cloud" };
          return !remoteChanged || isAliasMigrationOnlyRemoteChange(
            cloudBase, cloudLots, baselineMergedLots, pulledMergedLots, portfolioId,
          ) ? { ...lots, take: "local" } : ask("concurrent-edit");
        }
        if (!localLots.length) return { ...lots, take: cloudLots.length ? "cloud" : "either" };
        if (!cloudLots.length) return { ...lots, take: "local" };
        // Identical untracked legacy copies count once. They carry no acquisition IDs.
        if (provenListing && sameLots(localLots, cloudLots)) return { ...lots, take: "local" };
        if (provenListing && isUntrackedAliasMigrationOnlyDifference(
          localLots, cloudLots, localMergedLots, pulledMergedLots, portfolioId,
        )) return { ...lots, take: "nothing" };
        return ask("untracked-diverged");
      };

      // Both sides last agreed on what a push from here left in the cloud, where the pull proves it did. Where another
      // device wrote since, it may have: then only what holds either way needs no question.
      // On a first pull nothing is known, but for what this device held as it went out: found in the cloud too, that is
      // what they agree on, and an edit or a sale made since is this device's alone.
      const began = !adoptedScope?.remote && !baselineLots && hasRemoteInfo && provenSameListing(startMeta, pulledRow, ticker)
        ? manualLotsOf(rawStartPositions, portfolioId) : [];
      const agreed = began.length > 0 && !sameLots(began, local) && sameLots(restore(remote, began), restore(began, remote)) ? remote : null;
      const known: LotBase = { local: agreed ?? adoptedScope?.local ?? baselineLots, cloud: agreed ?? adoptedScope?.remote ?? baselineLots };
      const sent = adoptedScope?.sent ?? [];
      const landed = sent.filter(({ onRevision, lots }) => (
        onRevision === null || revision === null || revision > onRevision + 1
        || (revision > onRevision && ownWriter && sameLots(remote, lots))
      )).map(({ lots }): LotBase => ({ local: lots, cloud: lots }));
      const proven = ownWriter && landed.find((base) => sameLots(remote, base.cloud!));
      const verdicts = (proven ? [proven] : [known, ...landed]).map(judge);
      const { localLots, cloudLots } = verdicts[0]!;
      if (verdicts.some(({ take }) => take === "nothing")) {
        if (localLots.length) heldPortfolioIds.add(portfolioId);
        continue;
      }

      const keepUsable = (lots: readonly TickerPosition[]) => {
        if (lots.length) heldPortfolioIds.add(portfolioId);
        const portfolio = removingPortfolio ? detachPortfolioFromBroker(removingPortfolio) : deletedPortfolios.get(portfolioId);
        if (portfolio && lots.length) detachedPortfolios.set(portfolioId, portfolio);
      };
      const takeCloud = () => {
        keepUsable(cloudLots);
        setOverride(ticker, portfolioId, {
          mode: "pulled", lots: cloudLots, unlinkIfEmpty: !cloudLots.length,
          recordAdoption: true, adoptionRemote: cloudLots,
        });
      };
      const asked = verdicts.find(({ ask }) => ask);
      const results = verdicts.map(({ take, ...lots }) => (take === "cloud" ? lots.cloudLots : lots.localLots));
      if (!asked && results.every((lots) => sameLots(lots, results[0]!))) {
        if (verdicts.some(({ take }) => take === "cloud")) {
          takeCloud();
          continue;
        }
        if (localLots.length) heldPortfolioIds.add(portfolioId);
        // This pull answers every push made on an older revision: the next one is compared with it alone.
        const answered = sent.length > waitingPushes(sent, revision).length;
        const changed = verdicts.some(({ take }) => take === "local");
        if (answered || changed || (adoptedScope && (localLots.length || cloudLots.length))) setOverride(ticker, portfolioId, {
          mode: "local",
          ...(answered || agreed ? { recordAdoption: true, adoptionLocal: cloudLots, adoptionRemote: cloudLots }
            : !known.cloud && cloudLots.length ? { recordAdoption: true, adoptionRemote: cloudLots } : {}),
        });
        continue;
      }

      const kind = asked?.ask ?? "concurrent-edit";
      const combinedLots = verdicts.every(({ combinedLots: lots }) => lots && sameLots(lots, verdicts[0]!.combinedLots!))
        ? verdicts[0]!.combinedLots : undefined;
      // A lost acknowledgement makes our own purchase look like two independent additions, and a peer may
      // independently buy an identical lot. Ask only if combining would produce a genuinely different holding.
      // Require the exact multiset, including FX and units.
      if (kind === "concurrent-edit" && !combinedLots && provenListing && sameLots(localLots, cloudLots)) {
        takeCloud();
        continue;
      }
      const resultLots = {
        "keep-local": localLots,
        "use-cloud": cloudLots,
        ...(combinedLots ? { "keep-both": combinedLots } : {}),
      };
      const picked = resolution?.[id];
      const result = picked && resultLots[picked];
      if (!picked || !result) {
        conflicts.push({
          id, kind, portfolioId, portfolioName: portfolioNameOf(portfolioId), ticker,
          localLots, cloudLots, combinedLots, resultLots,
          choices: combinedLots ? ["keep-local", "use-cloud", "keep-both"] : ["keep-local", "use-cloud"],
          ...(removingPortfolio ? { detachedPortfolio: detachPortfolioFromBroker(removingPortfolio) } : {}),
        });
        continue;
      }
      if (picked === "use-cloud" && survivingPortfolioIds.has(portfolioId)) givenUpPortfolioIds.add(portfolioId);
      keepUsable(result);
      setOverride(ticker, portfolioId, exactly(result, cloudLots, picked === "keep-local" ? "local" : picked === "use-cloud" ? "pulled" : "both"));
    }
  }

  if (conflicts.length > 0) {
    return {
      status: "conflict",
      conflict: {
        accountId,
        remoteRevision: revision,
        remoteDigest: computeManualLotRemoteDigest(snapshot),
        localInputDigest: computeManualLotLocalInputDigest(state),
        evidenceDigest: computeManualLotEvidenceDigest(accountId, baselineConfig, baselineCollections, collectionsMemo),
        scopes: conflicts,
      },
    };
  }

  const removedPortfolioIds = new Set<string>();
  for (const portfolioId of removingPortfolios.keys()) {
    if (!detachedPortfolios.has(portfolioId)) removedPortfolioIds.add(portfolioId);
  }
  // Deleted elsewhere and changed here, such as renamed: with the cloud's side taken it is deleted here too.
  for (const { metadata } of state.tickers.values()) {
    for (const lot of normalizeStoredPositions(metadata.positions)) if (lot.broker !== "manual") heldPortfolioIds.add(lot.portfolio);
  }
  // A row nobody can read may have more in it.
  for (const portfolioId of givenUpPortfolioIds) {
    if (!heldPortfolioIds.has(portfolioId) && !unread?.size) removedPortfolioIds.add(portfolioId);
  }

  return {
    status: "clear",
    plan: {
      accountId,
      revision,
      pulledDigest,
      baselineDigest,
      overrides,
      detachedPortfolios,
      removedPortfolioIds,
      priorAdoption: adoption,
      progress,
      hasIncomingAliasLots: canonicalWithIncomingAlias.size > 0,
    },
  };
}
