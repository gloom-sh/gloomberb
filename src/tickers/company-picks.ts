import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { watchlistTakesGroups } from "../portfolio/watchlist-groups";
import type { AppConfig } from "../types/config";
import type { InstrumentSearchResult } from "../types/instrument";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { SEEDED_LIST_MIN_STARTERS, STARTER_SYMBOLS, STOCK_WATCHLIST } from "./starter-symbols";

export type Suggestion = Pick<TickerMetadata, "ticker" | "name" | "exchange" | "assetCategory" | "currency">;

export interface CompanyPick {
  symbol: string;
  name: string;
  /** A suggestion's metadata, for a ticker the app does not have yet. */
  seed?: Suggestion;
  /** A search result, saved through the usual search upsert on confirm. */
  result?: InstrumentSearchResult;
}

/**
 * Whether this account still has only what the app seeded: nothing in a portfolio (holding or
 * followed) and a watchlist that is empty or the untouched starter list.
 */
export function needsCompanyPicks(config: AppConfig, tickers: Iterable<TickerRecord>): boolean {
  const first = config.watchlists.find(watchlistTakesGroups);
  let starters = 0;
  for (const ticker of tickers) {
    if (ticker.metadata.portfolios.length > 0 || ticker.metadata.positions.length > 0) return false;
    if (!first || !ticker.metadata.watchlists.length) continue;
    if (first.id !== STOCK_WATCHLIST.id || first.name !== STOCK_WATCHLIST.name || first.nameIsDefault === false) return false;
    if (ticker.metadata.watchlists.some(id => id !== first.id)) return false;
    if (!STARTER_SYMBOLS.has(ticker.metadata.ticker)) return false;
    starters += 1;
  }
  return starters === 0 || starters >= SEEDED_LIST_MIN_STARTERS;
}

interface CompanyPickPlan {
  watchlistId: string;
  config: AppConfig;
  /** Picks the app has no ticker for yet, created on the watchlist. */
  create: TickerMetadata[];
  /** Existing tickers joining the watchlist, or seeded ones leaving it. */
  update: TickerRecord[];
}

/** The writes that make the watchlist the picks, minus seeded names nobody picked. */
export function planCompanyPicks(
  config: AppConfig,
  tickers: ReadonlyMap<string, TickerRecord>,
  picks: readonly CompanyPick[],
): CompanyPickPlan {
  const first = config.watchlists.find(watchlistTakesGroups);
  const list = first ?? { ...STOCK_WATCHLIST };
  const watchlistId = list.id;
  // A cloud list can arrive while the card is open. Only trim an untouched seed.
  const trim = needsCompanyPicks(config, tickers.values());
  const picked = new Set(picks.map((pick) => pick.symbol));
  const create: TickerMetadata[] = [];
  for (const pick of picks) {
    if (tickers.has(pick.symbol)) continue;
    const seed = pick.seed;
    create.push({
      ticker: pick.symbol,
      name: seed?.name ?? pick.name,
      exchange: seed?.exchange ?? "",
      currency: seed?.currency ?? "USD",
      ...(seed?.assetCategory ? { assetCategory: seed.assetCategory } : {}),
      portfolios: [],
      watchlists: [watchlistId],
      positions: [],
      custom: {},
      tags: [],
    });
  }
  const update: TickerRecord[] = [];
  for (const ticker of tickers.values()) {
    const symbol = ticker.metadata.ticker;
    const listed = ticker.metadata.watchlists.includes(watchlistId);
    if (picked.has(symbol) && !listed) {
      update.push({ ...ticker, metadata: { ...ticker.metadata, watchlists: [...ticker.metadata.watchlists, watchlistId] } });
    } else if (trim && !picked.has(symbol) && listed && STARTER_SYMBOLS.has(symbol)) {
      update.push({ ...ticker, metadata: { ...ticker.metadata, watchlists: ticker.metadata.watchlists.filter((id) => id !== watchlistId) } });
    }
  }
  return { watchlistId, config: first ? config : { ...config, watchlists: [...config.watchlists, list] }, create, update };
}

/** Once the list is saved, one unavailable listing need not prevent the remaining changes. */
export async function saveCompanyPickRows(
  repository: AppTickerRepositoryPort,
  plan: CompanyPickPlan,
  saved: (ticker: TickerRecord, created: boolean) => void,
) {
  const failures: { symbol: string; removing: boolean; error: unknown }[] = [];
  for (const metadata of plan.create) {
    let ticker: TickerRecord;
    try {
      ticker = await repository.createTicker(metadata);
    } catch (error) {
      failures.push({ symbol: metadata.ticker, removing: false, error });
      continue;
    }
    saved(ticker, true);
  }
  for (const ticker of plan.update) {
    try {
      await repository.saveTicker(ticker);
    } catch (error) {
      const removing = !ticker.metadata.watchlists.includes(plan.watchlistId);
      failures.push({ symbol: ticker.metadata.ticker, removing, error });
      continue;
    }
    saved(ticker, false);
  }
  return failures;
}
