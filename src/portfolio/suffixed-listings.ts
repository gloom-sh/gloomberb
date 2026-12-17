import type { AppConfig } from "../types/config";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { conflictingListingRows } from "./saved-listing";
import { savedListingGroups, savedListingIdentity } from "./listing-groups";
import { moveWatchlistGroupSymbols } from "./watchlist-groups";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../utils/exchanges";
import { canReplay, lotFingerprint } from "./listing-overlap";

interface SuffixedListingMerge {
  conflicts: string[];
  /** The rows to save: each listing's row with what its suffixed rows held, then those rows emptied. */
  saves: TickerRecord[];
  /**
   * Each suffixed row's key to its listing row's key: the rows merged now, and ones merged before, whose
   * targets an older copy of the config may still name.
   */
  moved: Map<string, string>;
  /** Custom fields a suffixed row held another value for than its listing's row did: kept on the suffixed row. */
  keptCustom: Array<{ from: string; into: string; fields: string[] }>;
}

function isFiled(metadata: TickerMetadata): boolean {
  return metadata.portfolios.length > 0 || metadata.watchlists.length > 0 || metadata.positions.length > 0;
}

/** A broker's row: the broker keys what it reports, and its next sync writes there again. */
function isBrokerRow(metadata: TickerMetadata): boolean {
  return (metadata.broker_contracts ?? []).length > 0 || metadata.positions.some((position) => position.broker !== "manual");
}

/** The merge below consumes receipts one for one. Extra identical lots still count. */
function recordedReplay(source: TickerMetadata, destination: TickerMetadata): boolean {
  const recorded = destination.mergedLots?.[source.ticker];
  if (!source.positions.length) return recorded?.length === 0;
  if (!recorded?.length) return false;
  if (canReplay(source, destination)) return true;
  // Pass exact copies with a missing destination lot to the conflict
  // check below, without treating one receipt as proof of multiple lots.
  const remaining = [...recorded];
  for (const lot of source.positions) {
    const index = remaining.indexOf(lotFingerprint(lot));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

export function replayingAlias(source: TickerMetadata, destination: TickerMetadata): boolean {
  const identity = savedListingIdentity(source);
  return !!identity && identity.key === savedListingIdentity(destination)?.key
    && !isBrokerRow(source) && !isBrokerRow(destination) && recordedReplay(source, destination);
}

function protectedRows(tickers: readonly TickerRecord[], byKey: ReadonlyMap<string, TickerRecord>, config?: AppConfig) {
  const destinations = new Map<string, string>();
  const blocked = new Set<string>();
  const referenced = new Set<string>();
  for (const portfolio of config?.portfolios ?? []) {
    for (const key of Object.keys(portfolio.targetWeights ?? {})) referenced.add(key);
  }
  for (const list of config?.watchlists ?? []) {
    for (const group of list.groups ?? []) {
      for (const key of group.symbols) referenced.add(key);
    }
  }
  for (const [key, rows] of savedListingGroups(tickers)) {
    if (!rows.some((row) => tickerHasListingSuffix(parsePublicTickerKey(row.ticker).symbol))) continue;
    const { symbol, exchange } = parsePublicTickerKey(key);
    // An unqualified bare holding cannot establish which market should receive its lots.
    const symbols = new Set([symbol]);
    for (const row of rows) {
      const parsed = parsePublicTickerKey(row.ticker);
      const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? row.exchange);
      if (venue) symbols.add(venue.symbol);
    }
    const unverified = [...symbols].some((code) => {
      const bare = byKey.get(code)?.metadata;
      return bare && !savedListingIdentity(bare) && isFiled(bare)
        && ["", "SMART", "AUTO", "BEST"].includes(canonicalExchange(bare.exchange));
    });
    const orphanTarget = [...symbols].some((code) => {
      const target = publicTickerKey(code, exchange);
      return referenced.has(target) && !byKey.has(target);
    });
    const owners = rows.filter((row) => isFiled(row) || referenced.has(row.ticker));
    // A later search may have created an empty bare row. Only the original
    // destination has the receipts needed to consume a replay safely.
    let aliasWithNameHistory: string | undefined;
    const replay = owners.length === 2 && owners.some((source, i) => {
      const destination = owners[1 - i]!;
      if (!tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)
        || tickerHasListingSuffix(parsePublicTickerKey(destination.ticker).symbol)
        || !recordedReplay(source, destination)) return false;
      // Only a proven replay with a shared name can resolve a rename below.
      if (destination.mergedDisplayNames?.[source.ticker] !== undefined) aliasWithNameHistory = source.ticker;
      destinations.set(source.ticker, destination.ticker);
      return true;
    });
    const overlap = owners.length > 1 && !replay;
    if (unverified || orphanTarget || overlap || rows.some(isBrokerRow) || conflictingListingRows(rows, aliasWithNameHistory)) {
      for (const row of rows) blocked.add(row.ticker);
    }
  }
  return { blocked, destinations };
}

function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])];
}

function displayName(fields: Record<string, unknown>): string {
  const value = fields.collectionDisplayName;
  return value && typeof value === "object" && "name" in value && typeof value.name === "string" ? value.name.trim() : "";
}

function isEmptyValue(value: unknown): boolean {
  return value == null || (typeof value === "string" && value.trim() === "");
}

/** The listing's custom fields with the suffixed row's: the listing's value where it has one, else the suffixed row's. */
function mergeCustom(listing: Record<string, unknown>, suffixed: Record<string, unknown>) {
  const custom = { ...listing };
  const kept: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(suffixed)) {
    if (isEmptyValue(value)) continue;
    if (isEmptyValue(custom[field])) custom[field] = value;
    else if (JSON.stringify(custom[field]) !== JSON.stringify(value)) kept[field] = value;
  }
  return { custom, kept };
}

/**
 * The key of a listing's row (SYMBOL on VENUE): the row saved there already, under the bare symbol or
 * a venue key, else, when `create`, the venue's key (GARAN:BIST, SHOP:XTSE).
 */
function listingKey(
  symbol: string,
  exchange: string,
  rows: ReadonlyMap<string, TickerRecord>,
  keysBySymbol: ReadonlyMap<string, readonly string[]>,
  create: boolean,
): string | null {
  const onVenue = (key: string) => canonicalExchange(rows.get(key)?.metadata.exchange) === exchange;
  const venueKey = publicTickerKey(symbol, exchange);
  if (onVenue(symbol)) return symbol;
  if (onVenue(venueKey)) return venueKey;
  const named = keysBySymbol.get(symbol)?.find((key) => !!parsePublicTickerKey(key).exchange && onVenue(key));
  if (named) return named;
  return create && !rows.has(venueKey) ? venueKey : null;
}

/**
 * Rows a portfolio or watchlist holds under a vendor's suffixed key (GARAN.IS on BIST) merged into
 * their listing's own row (GARAN on BIST), which is made when there is none (`listingKey`): memberships, tags and custom fields (`mergeCustom`) join, and lots are added, each once: the listing's row records what it took (`mergedLots`), so a copy sync brings back is not counted twice.
 */
export function mergeSuffixedListings(tickers: readonly TickerRecord[], config?: AppConfig): SuffixedListingMerge | null {
  const rows = new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  const { blocked, destinations } = protectedRows(tickers, rows, config);
  const keysBySymbol = new Map<string, string[]>();
  const index = (key: string) => {
    const { symbol } = parsePublicTickerKey(key);
    keysBySymbol.set(symbol, [...keysBySymbol.get(symbol) ?? [], key]);
  };
  for (const key of rows.keys()) index(key);
  const listings = new Set<string>();
  const emptied = new Set<string>();
  const moved = new Map<string, string>();
  const conflicts: string[] = [];
  const keptCustom: SuffixedListingMerge["keptCustom"] = [];
  for (const { metadata: suffixed } of tickers) {
    if (isBrokerRow(suffixed) || blocked.has(suffixed.ticker)) continue;
    const parsed = parsePublicTickerKey(suffixed.ticker);
    if (!tickerHasListingSuffix(parsed.symbol)) continue;
    const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? suffixed.exchange);
    if (!venue) continue;
    const filed = isFiled(suffixed);
    const key = destinations.get(suffixed.ticker) ?? listingKey(venue.symbol, venue.exchange, rows, keysBySymbol, filed);
    if (!key || blocked.has(key)) continue;
    const target = rows.get(key)?.metadata;
    const source = savedListingIdentity(suffixed);
    if (source && target && savedListingIdentity(target)?.key !== source.key) continue;
    moved.set(suffixed.ticker, key);
    if (!filed) continue;
    const existing = rows.get(key)?.metadata;
    if (!existing) index(key);
    const { mergedLots: _lots, broker_contracts: _contracts, ...rest } = suffixed;
    const listing: TickerMetadata = existing ?? {
      ...rest, ticker: key, exchange: venue.exchange, portfolios: [], watchlists: [], positions: [], tags: [], custom: {},
    };
    // Lots the listing's row took from this key before count once: a copy brought back is not added again.
    const taken = [...listing.mergedLots?.[suffixed.ticker] ?? []];
    const unseen = [...taken];
    const positions = [...listing.positions];
    // A receipt cannot tell a sale from a later edit. Require a live
    // counterpart for each purchase before consuming any copy.
    const available = new Map<string, number>();
    for (const position of positions) {
      const key = lotFingerprint(position);
      available.set(key, (available.get(key) ?? 0) + 1);
    }
    const matched = new Set<number>();
    let ambiguous = false;
    const added: TickerPosition[] = [];
    for (const lot of suffixed.positions) {
      const fingerprint = lotFingerprint(lot);
      const seen = unseen.indexOf(fingerprint);
      if (seen >= 0) {
        unseen.splice(seen, 1);
        const count = available.get(fingerprint) ?? 0;
        if (!count) {
          ambiguous = true;
          break;
        }
        available.set(fingerprint, count - 1);
        // Receipts identify purchase terms, not the origin of the rate.
        // Match explicit origins first. Only enrich a uniquely owned lot.
        if (lot.costFxSource) {
          const candidates = positions.flatMap((position, index) =>
            !matched.has(index) && lotFingerprint(position) === fingerprint ? [index] : []);
          const exact = candidates.find((index) => positions[index]!.costFxSource === lot.costFxSource
            && positions[index]!.costFxDate === lot.costFxDate);
          const index = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
          if (index === undefined || (exact === undefined && positions[index]!.costFxSource)) {
            ambiguous = true;
            break;
          }
          matched.add(index);
          positions[index] = { ...positions[index]!, costFxSource: lot.costFxSource, costFxDate: lot.costFxDate };
        }
        continue;
      }
      added.push(lot);
      taken.push(fingerprint);
    }
    if (ambiguous) {
      conflicts.push(`Review the purchase lots and FX origins of ${suffixed.ticker} and ${key} before syncing.`);
      moved.delete(suffixed.ticker);
      continue;
    }
    // A purchase receipt says nothing about a label. Compare both labels to
    // the actual name at migration. Older receipts have no such history.
    const fields = { ...suffixed.custom };
    const priorName = listing.mergedDisplayNames?.[suffixed.ticker];
    const incoming = displayName(fields);
    const current = displayName(listing.custom);
    if (incoming !== current && (priorName !== undefined || (incoming && listing.mergedLots?.[suffixed.ticker]))) {
      if (incoming === priorName) delete fields.collectionDisplayName;
      else if (current !== priorName) {
        conflicts.push(`Review the display names of ${suffixed.ticker} and ${key} before syncing.`);
        moved.delete(suffixed.ticker);
        continue;
      }
    }
    // An empty alias name is also an edit when the shared name was nonempty.
    const updated = incoming !== priorName && current === priorName;
    const destination = { ...listing.custom };
    if (updated) delete destination.collectionDisplayName;
    const { custom, kept } = mergeCustom(destination, fields);
    if (Object.keys(kept).length > 0) keptCustom.push({ from: suffixed.ticker, into: key, fields: Object.keys(kept) });
    rows.set(key, {
      metadata: {
        ...listing,
        name: listing.name || suffixed.name,
        currency: listing.currency || suffixed.currency,
        portfolios: union(listing.portfolios, [...suffixed.portfolios, ...added.map((lot) => lot.portfolio)]),
        watchlists: union(listing.watchlists, suffixed.watchlists),
        positions: [...positions, ...added],
        tags: union(listing.tags, suffixed.tags),
        custom,
        ...taken.length > 0 || source ? { mergedLots: { ...listing.mergedLots, [suffixed.ticker]: taken } } : {},
        ...((priorName === undefined && !listing.mergedLots?.[suffixed.ticker]) || updated
          ? { mergedDisplayNames: { ...listing.mergedDisplayNames, [suffixed.ticker]: incoming } } : {}),
      },
    });
    rows.set(suffixed.ticker, { metadata: { ...suffixed, portfolios: [], watchlists: [], positions: [], tags: [], custom: kept } });
    listings.add(key);
    emptied.add(suffixed.ticker);
  }
  if (!moved.size && !conflicts.length) return null;
  // The listings' rows first: saved in this order, a stop between them loses nothing.
  return { conflicts, saves: [...listings, ...emptied].map((key) => rows.get(key)!), moved, keptCustom };
}

/**
 * The config with each portfolio's target for a suffixed key moved to its listing's row, added to any
 * target that row had: the two rows' share of the portfolio is one listing's.
 */
export function moveTargetWeights(config: AppConfig, moved: ReadonlyMap<string, string>): AppConfig {
  let changed = false;
  const portfolios = config.portfolios.map((portfolio) => {
    const targets = portfolio.targetWeights;
    if (!targets || ![...moved.keys()].some((key) => key in targets)) return portfolio;
    const next = { ...targets };
    for (const [from, to] of moved) {
      if (!(from in next)) continue;
      next[to] = (next[to] ?? 0) + next[from]!;
      delete next[from];
    }
    changed = true;
    return { ...portfolio, targetWeights: next };
  });
  return changed ? { ...config, portfolios } : config;
}

/** Write receipts (including empty ones for watchlists) before moving references.
 * Keep the original rows until the new config is durable. */
export async function saveListingMove(
  rows: TickerRecord[],
  destinations: ReadonlySet<string>,
  config: AppConfig | null,
  save: { config: (config: AppConfig) => Promise<void>; tickers: (rows: TickerRecord[]) => Promise<void> },
): Promise<void> {
  if (config) {
    const first = rows.filter((row) => destinations.has(row.metadata.ticker));
    if (first.length) await save.tickers(first);
    await save.config(config);
    rows = rows.filter((row) => !destinations.has(row.metadata.ticker));
  }
  if (rows.length) await save.tickers(rows);
}

export async function mergeSavedSuffixedListings(
  tickers: readonly TickerRecord[],
  config: AppConfig,
  save: { config: (config: AppConfig) => Promise<void>; tickers: (rows: TickerRecord[]) => Promise<void> },
): Promise<{ tickers: TickerRecord[]; config: AppConfig; keptCustom: SuffixedListingMerge["keptCustom"] } | null> {
  const merge = mergeSuffixedListings(tickers, config);
  if (!merge) return null;
  // Target weights and watchlist groups follow their rows to the listing's key.
  const nextConfig = moveWatchlistGroupSymbols(moveTargetWeights(config, merge.moved), merge.moved);
  if (merge.saves.length === 0 && nextConfig === config) return null;
  await saveListingMove(merge.saves, new Set(merge.moved.values()), nextConfig === config ? null : nextConfig, save);
  const saved = new Map(merge.saves.map((row) => [row.metadata.ticker, row] as const));
  const kept = tickers.map((ticker) => saved.get(ticker.metadata.ticker) ?? ticker);
  const keys = new Set(tickers.map((ticker) => ticker.metadata.ticker));
  const added = merge.saves.filter((row) => !keys.has(row.metadata.ticker));
  return { tickers: [...kept, ...added], config: nextConfig, keptCustom: merge.keptCustom };
}
