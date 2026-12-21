import type { AppConfig } from "../types/config";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { heldCurrencyUnit, normalizeHeldCurrencyCode } from "../utils/currency-units";
import { compatibleVenues } from "../utils/portfolio-venue";
import { moveWatchlistGroupSymbols } from "./watchlist-groups";
import { portfolioExchange } from "./display-ticker";
import { canonicalExchange, exchangeCodeVenues, isKnownExchangeCode, parsePublicTickerKey, publicTickerKey, typedExchangeCode } from "../utils/exchanges";

/**
 * A lot as the fields sync keeps of it (`sanitizePosition`), so a copy that
 * went through sync, or through an older build, reads as the same lot.
 */
export function lotFingerprint(lot: TickerPosition): string {
  const costFx = lot.costFxRate != null && lot.costFxCurrency ? [lot.costFxRate, lot.costFxCurrency] : [null, null];
  return JSON.stringify([
    lot.portfolio, lot.shares, lot.avgCost ?? null, lot.currency ?? null, lot.dateAcquired ?? null, ...costFx,
    lot.broker, lot.side ?? null, lot.multiplier ?? null,
  ]);
}

/** The portfolio id encoded in a `mergedLots` fingerprint from `lotFingerprint`, or null if malformed. */
export function mergedLotPortfolio(fingerprint: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fingerprint);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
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

const COMMON_STOCK = /^(STK|STOCK|EQUITY|COMMON STOCK)$/i;

/** A receipt prevents counting a lot twice, even if a stale row disagrees
 * about the security. Only use its FX metadata when the known details agree. */
function canShareCostFx(listing: TickerMetadata, alias: TickerMetadata): boolean {
  const listingExchange = portfolioExchange(listing);
  const aliasExchange = portfolioExchange(alias);
  if (listingExchange === null || aliasExchange === null
    || !compatibleVenues(listingExchange, aliasExchange)) return false;
  for (const field of ["isin", "cusip", "assetCategory", "currency"] as const) {
    const left = listing[field] ?? "";
    const right = alias[field] ?? "";
    if (typeof left !== "string" || typeof right !== "string") return false;
    if (!left.trim() || !right.trim()) continue;
    if (field === "currency") {
      const a = heldCurrencyUnit(normalizeHeldCurrencyCode(left));
      const b = heldCurrencyUnit(normalizeHeldCurrencyCode(right));
      if (a.currency !== b.currency || a.divisor !== b.divisor) return false;
      continue;
    }
    if (field === "assetCategory" && COMMON_STOCK.test(left.trim()) && COMMON_STOCK.test(right.trim())) continue;
    if (left.trim().toUpperCase() !== right.trim().toUpperCase()) return false;
  }
  return true;
}

function isFiled(metadata: TickerMetadata): boolean {
  return metadata.portfolios.length > 0 || metadata.watchlists.length > 0 || metadata.positions.length > 0;
}

/** A broker's row: the broker keys what it reports, and its next sync writes there again. */
function isBrokerRow(metadata: TickerMetadata): boolean {
  return (metadata.broker_contracts ?? []).length > 0 || metadata.positions.some((position) => position.broker !== "manual");
}

/** Whether a row is a manual suffixed alias row whose positions `mergeSuffixedListings` can migrate. */
export function isMigratableSuffixedAlias(metadata: TickerMetadata): boolean {
  const exchange = portfolioExchange(metadata);
  if (isBrokerRow(metadata) || exchange === null) return false;
  const parsed = parsePublicTickerKey(metadata.ticker);
  if (!tickerHasListingSuffix(parsed.symbol)) return false;
  return listingSuffixVenue(parsed.symbol, parsed.exchange ?? exchange) !== null;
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
  const onVenue = (key: string) => {
    const row = rows.get(key);
    const saved = row ? portfolioExchange(row.metadata) : null;
    return saved !== null && canonicalExchange(saved) === exchange;
  };
  const venueKey = publicTickerKey(symbol, exchange);
  if (onVenue(symbol)) return symbol;
  if (onVenue(venueKey)) return venueKey;
  const named = keysBySymbol.get(symbol)?.find((key) => !!parsePublicTickerKey(key).exchange && onVenue(key));
  if (named) return named;
  // A malformed row may hide this listing unless its key identifies a
  // different venue. Read the original qualifier before aliases like TSE collapse.
  for (const key of keysBySymbol.get(symbol) ?? []) {
    const row = rows.get(key);
    if (row && portfolioExchange(row.metadata) !== null) continue;
    const code = typedExchangeCode(key);
    const venues = exchangeCodeVenues(code);
    if (!isKnownExchangeCode(code) || venues.length !== 1 || venues[0] === exchange) return null;
  }
  return create && !rows.has(venueKey) ? venueKey : null;
}

/**
 * Rows a portfolio or watchlist holds under a vendor's suffixed key (GARAN.IS on BIST) merged into
 * their listing's own row (GARAN on BIST), which is made when there is none (`listingKey`): memberships, tags and custom fields (`mergeCustom`) join, and lots are added, each once: the listing's row records what it took (`mergedLots`), so a copy sync brings back is not counted twice.
 */
export function mergeSuffixedListings(tickers: readonly TickerRecord[]): SuffixedListingMerge | null {
  const rows = new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker] as const));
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
    const suffixedExchange = portfolioExchange(suffixed);
    if (isBrokerRow(suffixed) || suffixedExchange === null) continue;
    const parsed = parsePublicTickerKey(suffixed.ticker);
    if (!tickerHasListingSuffix(parsed.symbol)) continue;
    const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? suffixedExchange);
    if (!venue) continue;
    const filed = isFiled(suffixed);
    const key = listingKey(venue.symbol, venue.exchange, rows, keysBySymbol, filed);
    if (!key) continue;
    moved.set(suffixed.ticker, key);
    if (!filed) continue;
    const existing = rows.get(key)?.metadata;
    if (!existing) index(key);
    const { mergedLots: _lots, broker_contracts: _contracts, ...rest } = suffixed;
    const listing: TickerMetadata = existing ?? {
      ...rest, ticker: key, exchange: venue.exchange, portfolios: [], watchlists: [], positions: [], tags: [], custom: {},
    };
    // Lots the listing's row took from this key before count once: a copy brought back is not added again.
    const priorReceipts = listing.mergedLots?.[suffixed.ticker] ?? [];
    const priorReceiptPortfolios = new Set(
      priorReceipts.map(mergedLotPortfolio).filter((portfolioId): portfolioId is string => portfolioId !== null),
    );
    const taken = [...priorReceipts];
    const unseen = [...taken];
    const positions = [...listing.positions];
    const added: TickerPosition[] = [];
    for (const lot of suffixed.positions) {
      const fingerprint = lotFingerprint(lot);
      const seen = unseen.indexOf(fingerprint);
      if (seen >= 0) {
        unseen.splice(seen, 1);
        // A receipt remains valid after an edit or sale. Only enrich a
        // uniquely matched live lot, leaving an explicit origin untouched.
        if (lot.costFxSource && taken.indexOf(fingerprint) === taken.lastIndexOf(fingerprint)
          && canShareCostFx(listing, suffixed)) {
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
    const { custom, kept } = mergeCustom(listing.custom, suffixed.custom);
    if (Object.keys(kept).length > 0) keptCustom.push({ from: suffixed.ticker, into: key, fields: Object.keys(kept) });
    rows.set(key, {
      metadata: {
        ...listing,
        name: listing.name || suffixed.name,
        currency: listing.currency || suffixed.currency,
        // A stale alias replay whose lots were already migrated must not reattach a portfolio after a full sale and unlink.
        portfolios: union(listing.portfolios, [
          ...suffixed.portfolios.filter((portfolioId) => !priorReceiptPortfolios.has(portfolioId)),
          ...added.map((lot) => lot.portfolio),
        ]),
        watchlists: union(listing.watchlists, suffixed.watchlists),
        positions: [...positions, ...added],
        tags: union(listing.tags, suffixed.tags),
        custom,
        ...taken.length > 0 ? { mergedLots: { ...listing.mergedLots, [suffixed.ticker]: taken } } : {},
      },
    });
    rows.set(suffixed.ticker, { metadata: { ...suffixed, portfolios: [], watchlists: [], positions: [], tags: [], custom: kept } });
    listings.add(key);
    emptied.add(suffixed.ticker);
  }
  if (!moved.size) return null;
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

/**
 * `mergeSuffixedListings` for a saved profile: the config with its targets moved is saved first, then
 * the rows, the listings' before the ones they took from, so a stop at any point leaves nothing a second run does not finish.
 */
export async function mergeSavedSuffixedListings(
  tickers: readonly TickerRecord[],
  config: AppConfig,
  save: { config: (config: AppConfig) => Promise<void>; tickers: (rows: TickerRecord[]) => Promise<void> },
): Promise<{ tickers: TickerRecord[]; config: AppConfig; keptCustom: SuffixedListingMerge["keptCustom"] } | null> {
  const merge = mergeSuffixedListings(tickers);
  if (!merge) return null;
  // Target weights and watchlist groups follow their rows to the listing's key.
  const nextConfig = moveWatchlistGroupSymbols(moveTargetWeights(config, merge.moved), merge.moved);
  if (merge.saves.length === 0 && nextConfig === config) return null;
  if (nextConfig !== config) await save.config(nextConfig);
  if (merge.saves.length > 0) await save.tickers(merge.saves);
  const saved = new Map(merge.saves.map((row) => [row.metadata.ticker, row] as const));
  const kept = tickers.map((ticker) => saved.get(ticker.metadata.ticker) ?? ticker);
  const keys = new Set(tickers.map((ticker) => ticker.metadata.ticker));
  const added = merge.saves.filter((row) => !keys.has(row.metadata.ticker));
  return { tickers: [...kept, ...added], config: nextConfig, keptCustom: merge.keptCustom };
}
