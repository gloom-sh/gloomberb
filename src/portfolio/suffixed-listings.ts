import type { AppConfig } from "../types/config";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { conflictingListingRows, savedListingGroups, savedListingIdentity } from "./saved-listing";
import { moveWatchlistGroupSymbols } from "./watchlist-groups";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../utils/exchanges";

/**
 * A lot as the fields sync keeps of it (`sanitizePosition`), so a copy that
 * went through sync, or through an older build, reads as the same lot.
 */
function lotFingerprint(lot: TickerPosition): string {
  const costFx = lot.costFxRate != null && lot.costFxCurrency ? [lot.costFxRate, lot.costFxCurrency] : [null, null];
  return JSON.stringify([
    lot.portfolio, lot.shares, lot.avgCost ?? null, lot.currency ?? null, lot.dateAcquired ?? null, ...costFx,
    lot.broker, lot.side ?? null, lot.multiplier ?? null,
  ]);
}

interface SuffixedListingMerge {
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
  const receipts = new Set(recorded);
  return source.positions.every((lot) => receipts.has(lotFingerprint(lot)));
}

/** A pulled alias can be a copy of a holding that already moved. A changed rate
 * is a reason to ask for review, never proof that the two lots are the same. */
export function checkPulledListingLots(
  previous: ReadonlyMap<string, TickerRecord>,
  incoming: readonly TickerRecord[],
): void {
  // Check what remains after recorded replays have been consumed. Either
  // spelling may arrive first, including both in a first sync to an empty device.
  const unchanged = (row: TickerMetadata) => {
    const before = previous.get(row.ticker)?.metadata.positions ?? [];
    return before.length === row.positions.length
      && before.every((lot, index) => lotFingerprint(lot) === lotFingerprint(row.positions[index]!));
  };
  for (const rows of savedListingGroups(incoming).values()) {
    // Conflicting labels or missing currencies prevent consolidation, but do
    // not establish that two copies are independent purchases.
    if (rows.length < 2) continue;
    for (const source of rows) {
      if (isBrokerRow(source) || !source.positions.length || !tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)) continue;
      for (const destination of rows) {
        if (source === destination || isBrokerRow(destination) || !destination.positions.length || (unchanged(source) && unchanged(destination))) continue;
        const costKeys = new Set(destination.positions.map(lotWithoutRate));
        if (destination.mergedLots?.[source.ticker]?.length
          || source.positions.some((lot) => costKeys.has(lotWithoutRate(lot)))) {
          throw new Error(`Review ${source.ticker} and ${destination.ticker} on the sending device before syncing. Their purchase lots overlap.`);
        }
      }
    }
  }
}

function lotWithoutRate(lot: TickerPosition): string {
  return lotFingerprint({ ...lot, costFxRate: undefined, costFxCurrency: undefined });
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
    const replay = owners.length === 2 && owners.some((source, i) => {
      const destination = owners[1 - i]!;
      if (!tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)
        || tickerHasListingSuffix(parsePublicTickerKey(destination.ticker).symbol)
        || !recordedReplay(source, destination)) return false;
      destinations.set(source.ticker, destination.ticker);
      return true;
    });
    const overlap = owners.length > 1 && !replay;
    if (unverified || orphanTarget || overlap || rows.some(isBrokerRow) || conflictingListingRows(rows)) {
      for (const row of rows) blocked.add(row.ticker);
    }
  }
  return { blocked, destinations };
}

function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])];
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
    const added: TickerPosition[] = [];
    for (const lot of suffixed.positions) {
      const fingerprint = lotFingerprint(lot);
      const seen = unseen.indexOf(fingerprint);
      if (seen >= 0) {
        unseen.splice(seen, 1);
        continue;
      }
      added.push(lot);
      taken.push(fingerprint);
    }
    // A receipt means this alias already contributed its name. An empty
    // destination can be a later reset, including on repeated old-client pulls.
    const fields = { ...suffixed.custom };
    if (listing.mergedLots?.[suffixed.ticker]) delete fields.collectionDisplayName;
    const { custom, kept } = mergeCustom(listing.custom, fields);
    if (Object.keys(kept).length > 0) keptCustom.push({ from: suffixed.ticker, into: key, fields: Object.keys(kept) });
    rows.set(key, {
      metadata: {
        ...listing,
        name: listing.name || suffixed.name,
        currency: listing.currency || suffixed.currency,
        portfolios: union(listing.portfolios, [...suffixed.portfolios, ...added.map((lot) => lot.portfolio)]),
        watchlists: union(listing.watchlists, suffixed.watchlists),
        positions: [...listing.positions, ...added],
        tags: union(listing.tags, suffixed.tags),
        custom,
        ...taken.length > 0 || source ? { mergedLots: { ...listing.mergedLots, [suffixed.ticker]: taken } } : {},
      },
    });
    rows.set(suffixed.ticker, { metadata: { ...suffixed, portfolios: [], watchlists: [], positions: [], tags: [], custom: kept } });
    listings.add(key);
    emptied.add(suffixed.ticker);
  }
  if (moved.size === 0) return null;
  // The listings' rows first: saved in this order, a stop between them loses nothing.
  return { saves: [...listings, ...emptied].map((key) => rows.get(key)!), moved, keptCustom };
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
