import type { AppConfig } from "../types/config";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { conflictingListingRows } from "./saved-listing";
import { savedListingGroups, savedListingIdentity } from "./listing-groups";
import { moveWatchlistGroupSymbols } from "./watchlist-groups";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../utils/exchanges";
import { lotFingerprint, replayedPurchases } from "./listing-overlap";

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
    const target = publicTickerKey(symbol, exchange);
    for (const source of rows) {
      if (!tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)) continue;
      // A receipt identifies the destination even after a sale, or when
      // only a stale config still refers to the emptied alias.
      const recorded = rows.filter((row) => row !== source
        && !tickerHasListingSuffix(parsePublicTickerKey(row.ticker).symbol)
        && row.mergedLots?.[source.ticker] !== undefined);
      if (recorded.length === 1 && !savedListingIdentity(source)?.conflict
        && !savedListingIdentity(recorded[0]!)?.conflict) {
        destinations.set(source.ticker, recorded[0]!.ticker);
        continue;
      }
      if (rows.some(isBrokerRow) || conflictingListingRows(rows)
        || (referenced.has(target) && !byKey.has(target))
        || rows.some((row) => row !== source && referenced.has(row.ticker))) {
        blocked.add(source.ticker);
      }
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
export function mergeSuffixedListings(
  tickers: readonly TickerRecord[], config?: AppConfig, retry?: ReadonlyMap<string, TickerRecord>,
  aliasNames?: ReadonlyMap<string, unknown>,
): SuffixedListingMerge | null {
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
    const existing = rows.get(key)?.metadata;
    const priorName = existing?.mergedDisplayNames?.[suffixed.ticker];
    if (!filed && (priorName === undefined || !aliasNames?.has(suffixed.ticker))) continue;
    if (!existing) index(key);
    const { mergedLots: _lots, broker_contracts: _contracts, ...rest } = suffixed;
    const listing: TickerMetadata = existing ?? {
      ...rest, ticker: key, exchange: venue.exchange, portfolios: [], watchlists: [], positions: [], tags: [], custom: {},
    };
    // Lots the listing's row took from this key before count once: a copy brought back is not added again.
    const taken = [...listing.mergedLots?.[suffixed.ticker] ?? []];
    const unseen = [...taken];
    const local = retry?.get(key)?.metadata;
    const added: TickerPosition[] = local && destinations.has(suffixed.ticker) && !isBrokerRow(local)
      && !conflictingListingRows([local, listing]) ? replayedPurchases(local, listing, suffixed) : [];
    const positions = [...listing.positions];
    for (const lot of suffixed.positions) {
      const fingerprint = lotFingerprint(lot);
      const seen = unseen.indexOf(fingerprint);
      if (seen >= 0) {
        unseen.splice(seen, 1);
        // A receipt remains valid after an edit or sale. Only enrich a
        // uniquely matched live lot, leaving an explicit origin untouched.
        if (lot.costFxSource && taken.indexOf(fingerprint) === taken.lastIndexOf(fingerprint)) {
          const index = positions.findIndex((position) => lotFingerprint(position) === fingerprint);
          if (index >= 0 && !positions[index]!.costFxSource
            && !positions.some((position, i) => i !== index && lotFingerprint(position) === fingerprint)) {
            positions[index] = { ...positions[index]!, costFxSource: lot.costFxSource, costFxDate: lot.costFxDate };
          }
        }
        continue;
      }
      added.push(lot);
      taken.push(fingerprint);
    }
    // A purchase receipt says nothing about a label. Compare both labels to
    // the actual name at migration. Older receipts have no such history.
    const fields: Record<string, unknown> = filed ? { ...suffixed.custom }
      : { collectionDisplayName: aliasNames?.get(suffixed.ticker) };
    const incoming = displayName(fields);
    const current = displayName(listing.custom);
    const destination = { ...listing.custom };
    if (priorName !== undefined && incoming !== current) {
      if (incoming === priorName) delete fields.collectionDisplayName;
      else if (current === priorName) delete destination.collectionDisplayName;
      // Concurrent changes use the ordinary custom-field merge.
    }
    const agreed = incoming === current || current === priorName;
    if (!filed && (!agreed || (incoming === current && incoming === priorName))) continue;
    const { custom, kept } = mergeCustom(destination, fields);
    const names = { ...listing.mergedDisplayNames, [suffixed.ticker]: incoming };
    listings.add(key);
    if (!filed) {
      rows.set(key, { metadata: { ...listing, custom, mergedDisplayNames: names } });
      continue;
    }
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
        ...((priorName === undefined && !listing.mergedLots?.[suffixed.ticker]) || agreed
          ? { mergedDisplayNames: names } : {}),
        ...taken.length > 0 || source ? { mergedLots: { ...listing.mergedLots, [suffixed.ticker]: taken } } : {},
      },
    });
    rows.set(suffixed.ticker, { metadata: { ...suffixed, portfolios: [], watchlists: [], positions: [], tags: [], custom: kept } });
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
