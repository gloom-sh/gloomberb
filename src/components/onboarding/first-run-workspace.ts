import {
  CHART_COMPOSER_PANE_ID,
  DEFAULT_COLUMNS,
  DEFAULT_PORTFOLIO_COLUMN_IDS,
  type AppConfig,
  type LayoutConfig,
  type PaneInstanceConfig,
  type SavedLayout,
} from "../../types/config";
import type { TickerMetadata, TickerRecord } from "../../types/ticker";
import { MAX_DESK_PICKS, type DeskKey } from "../../layout/desk-keys";
import { DESKS, isDeskKey } from "../../layout/desks";
import { buildDockStack } from "../../layout/pane-manager/dock-stack";
import { SEEDED_LIST_MIN_STARTERS, STARTER_SYMBOLS } from "../../tickers/starter-symbols";
import { slugifyName } from "../../utils/slugify";

/**
 * The watchlist a first run lands with: the two index ETFs and the names most
 * people recognize, capped so the pane reads at a glance. Startup already
 * seeds a longer default list; this trims it to the cap and drops anything
 * the user holds, since holdings live in the heatmap next to it.
 */
export const FIRST_RUN_WATCHLIST: ReadonlyArray<Pick<TickerMetadata, "ticker" | "name" | "exchange" | "assetCategory">> = [
  { ticker: "SPY", name: "SPDR S&P 500 ETF", exchange: "NYSEARCA", assetCategory: "ETF" },
  { ticker: "QQQ", name: "Invesco QQQ Trust", exchange: "NASDAQ", assetCategory: "ETF" },
  { ticker: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", assetCategory: "STK" },
  { ticker: "MSFT", name: "Microsoft Corp.", exchange: "NASDAQ", assetCategory: "STK" },
  { ticker: "NVDA", name: "NVIDIA Corp.", exchange: "NASDAQ", assetCategory: "STK" },
  { ticker: "AMZN", name: "Amazon.com Inc.", exchange: "NASDAQ", assetCategory: "STK" },
  { ticker: "TSLA", name: "Tesla Inc.", exchange: "NASDAQ", assetCategory: "STK" },
];
const FIRST_RUN_WATCHLIST_SIZE = 7;

const FIRST_RUN_PANE_IDS = {
  heatmap: "portfolio-list:home-heatmap",
  watchlist: "portfolio-list:home-watchlist",
  chart: "chart-composer:home",
  news: "news-top:home",
  indices: "world-indices:home",
  sentiment: "fear-greed:home",
  trending: "attention-trending:home",
} as const;

/** What a ticker the app has no record of yet is created with. */
export type FirstRunTickerSeed = Pick<TickerMetadata, "ticker" | "name" | "exchange" | "currency" | "assetCategory">;

/** A name picked at "Which tickers do you follow?". */
export interface FirstRunPick {
  symbol: string;
  /** A suggestion the app has no ticker for yet: what its ticker is created with. */
  seed?: FirstRunTickerSeed;
}

/** The list a profile starts with (`createDefaultConfig`), which the first run fills when it holds nothing. */
const STOCK_WATCHLIST = { id: "watchlist", name: "Watchlist" } as const;
/** What the starter list is called when the user's own list already has the stock list's name. */
const STARTER_WATCHLIST_NAME = "Starters";

/**
 * The watchlist the first run fills with its starter names, and the config
 * that holds it. The first watchlist is filled when it is the app's own: the
 * stock list holding nothing, or a list of starter names only, as many as a
 * seeded list holds (`SEEDED_LIST_MIN_STARTERS`). Any other list holds names
 * the user put there (a CLI add before the first launch): it is never seeded,
 * trimmed or renamed, and the starters go to a list of their own after the
 * user's.
 */
export function firstRunWatchlist(
  config: AppConfig,
  tickers: ReadonlyMap<string, TickerRecord>,
): { config: AppConfig; watchlistId: string } {
  const first = config.watchlists[0];
  if (!first) return { config: { ...config, watchlists: [{ ...STOCK_WATCHLIST }] }, watchlistId: STOCK_WATCHLIST.id };
  const members = new Set([...tickers.values()]
    .filter((ticker) => ticker.metadata.watchlists.includes(first.id))
    .map((ticker) => ticker.metadata.ticker));
  const appsOwn = members.size === 0
    ? first.id === STOCK_WATCHLIST.id && first.name === STOCK_WATCHLIST.name
    : members.size >= SEEDED_LIST_MIN_STARTERS && [...members].every((symbol) => STARTER_SYMBOLS.has(symbol));
  if (appsOwn) return { config, watchlistId: first.id };
  const taken = (name: string) => config.watchlists.some((watchlist) => watchlist.name.toLowerCase() === name.toLowerCase());
  const name = taken(STOCK_WATCHLIST.name) ? STARTER_WATCHLIST_NAME : STOCK_WATCHLIST.name;
  const base = slugifyName(name, "watchlist");
  let id = base;
  for (let suffix = 2; config.watchlists.some((watchlist) => watchlist.id === id); suffix += 1) id = `${base}-${suffix}`;
  return { config: { ...config, watchlists: [...config.watchlists, { id, name }] }, watchlistId: id };
}

export interface FirstRunWatchlistPlan {
  /** Tickers that do not exist yet and should be created in the watchlist. */
  create: TickerMetadata[];
  /** Existing tickers whose watchlist membership changes (joined or left). */
  update: TickerRecord[];
}

/**
 * What the watchlist should contain: the picks from "Which tickers do you
 * follow?" first, then the preferred names, then whatever the startup seed
 * left, minus holdings, capped. With a pick on it, the starter names stop
 * one short of a seeded list, so the list counts as edited by hand: the
 * daily email, the Monday brief and the company picker read a list with
 * fewer starters as the user's own. Returns the writes needed to get there
 * so the caller persists exactly those.
 */
export function planFirstRunWatchlist(
  tickers: ReadonlyMap<string, TickerRecord>,
  watchlistId: string,
  portfolioId: string,
  picks: readonly FirstRunPick[] = [],
): FirstRunWatchlistPlan {
  const held = (symbol: string) => {
    const ticker = tickers.get(symbol);
    return !!ticker && (ticker.metadata.portfolios.includes(portfolioId)
      || ticker.metadata.positions.some((position) => position.portfolio === portfolioId));
  };
  const preferred = FIRST_RUN_WATCHLIST.map((seed) => seed.ticker);
  const seeded = [...tickers.values()]
    .filter((ticker) => ticker.metadata.watchlists.includes(watchlistId))
    .map((ticker) => ticker.metadata.ticker);
  const starterRoom = picks.length > 0 ? SEEDED_LIST_MIN_STARTERS - 1 : FIRST_RUN_WATCHLIST_SIZE;
  const keep = new Set<string>();
  let starters = 0;
  for (const symbol of [...picks.map((pick) => pick.symbol), ...preferred, ...seeded]) {
    if (keep.size >= FIRST_RUN_WATCHLIST_SIZE) break;
    if (keep.has(symbol) || held(symbol)) continue;
    const starter = STARTER_SYMBOLS.has(symbol);
    if (starter && starters >= starterRoom) continue;
    keep.add(symbol);
    if (starter) starters += 1;
  }

  const seeds = new Map<string, FirstRunTickerSeed>(FIRST_RUN_WATCHLIST.map((seed) => [seed.ticker, { ...seed, currency: "USD" }]));
  for (const pick of picks) {
    if (pick.seed) seeds.set(pick.symbol, pick.seed);
  }
  const create: TickerMetadata[] = [];
  for (const symbol of keep) {
    const seed = seeds.get(symbol);
    if (!seed || tickers.has(symbol)) continue;
    create.push({
      ticker: seed.ticker,
      name: seed.name,
      exchange: seed.exchange,
      currency: seed.currency || "USD",
      assetCategory: seed.assetCategory,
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
    if (keep.has(symbol) && !listed) {
      update.push({ ...ticker, metadata: { ...ticker.metadata, watchlists: [...ticker.metadata.watchlists, watchlistId] } });
    } else if (!keep.has(symbol) && listed) {
      update.push({ ...ticker, metadata: { ...ticker.metadata, watchlists: ticker.metadata.watchlists.filter((id) => id !== watchlistId) } });
    }
  }
  return { create, update };
}

/**
 * Below this many columns or rows the first-run Home shows three spots, not
 * five: at 80x24 five cut headlines to nine characters and pane titles to
 * "Main P...". 120x36 and up keep all five side by side.
 */
const COMPACT_HOME_BELOW = { width: 100, height: 30 } as const;

/** The list column's share of a compact Home's width, beside the chart. */
export const COMPACT_HOME_LIST_SHARE = 0.42;

/** The left column's share an empty portfolio keeps on a full-size Home: its empty state and footer at 120x36 (dock-tree.ts rounds it to rows). */
const EMPTY_PORTFOLIO_SHARE = 0.2;

export function isCompactHomeViewport(viewport: { width: number; height: number }): boolean {
  return viewport.width < COMPACT_HOME_BELOW.width || viewport.height < COMPACT_HOME_BELOW.height;
}

/**
 * The workspace a first run lands on: the holdings as a mark-to-market
 * heatmap, a watchlist, the largest position's chart, the top news wire, and
 * a market read beside it. Everything is docked, so the first screen reads at
 * any window size. Anything the host cannot render is left out rather than
 * shown as a placeholder.
 *
 * `compact` (a small terminal, isCompactHomeViewport) keeps the same panes in
 * three spots: the watchlist beside the chart (the heatmap with `holdings`),
 * and the news across the whole width with the market read, Trending and the
 * other list as tabs behind it.
 */
export function buildFirstRunLayout({
  symbol,
  portfolioId,
  watchlistId,
  hasPane,
  compact = false,
  holdings = false,
}: {
  symbol: string;
  portfolioId: string;
  watchlistId: string;
  hasPane: (paneId: string) => boolean;
  compact?: boolean;
  holdings?: boolean;
}): SavedLayout {
  const instances: PaneInstanceConfig[] = [
    {
      instanceId: FIRST_RUN_PANE_IDS.heatmap,
      paneId: "portfolio-list",
      params: { collectionId: portfolioId },
      settings: {
        columnIds: [...DEFAULT_PORTFOLIO_COLUMN_IDS],
        collectionScope: "portfolios",
        visibleCollectionIds: [],
        viewMode: "grid",
      },
      binding: { kind: "none" },
    },
    {
      instanceId: FIRST_RUN_PANE_IDS.watchlist,
      paneId: "portfolio-list",
      params: { collectionId: watchlistId },
      settings: {
        columnIds: DEFAULT_COLUMNS.map((column) => column.id),
        collectionScope: "watchlists",
        visibleCollectionIds: [],
        viewMode: "table",
      },
      binding: { kind: "none" },
    },
    {
      instanceId: FIRST_RUN_PANE_IDS.chart,
      paneId: CHART_COMPOSER_PANE_ID,
      binding: { kind: "fixed", symbol },
    },
  ];
  // Top news is the curated wire; the per-ticker feed is the fallback when the
  // wire pane is not registered.
  const secondary = hasPane("news-top")
    ? { instanceId: FIRST_RUN_PANE_IDS.news, paneId: "news-top", binding: { kind: "none" as const } }
    : hasPane("ticker-news")
      ? { instanceId: "ticker-news:home", paneId: "ticker-news", binding: { kind: "fixed" as const, symbol } }
      : hasPane("world-indices")
        ? { instanceId: FIRST_RUN_PANE_IDS.indices, paneId: "world-indices", binding: { kind: "none" as const } }
        : null;
  if (secondary) instances.push(secondary);

  // A market read that stands on its own: the Fear & Greed gauge, else the
  // indices where a host has no gauge. It shares the spot beside the news with
  // Trending, in front of it, as tabs: floated, the gauge covered half the
  // news at 120x36 and most of the screen at 80x24, and a ticker opened from
  // the command bar floated over it in turn. Its footer keeps the reading in
  // view when the spot is too short for the dial.
  const readPaneId = hasPane("fear-greed")
    ? "fear-greed"
    : secondary?.paneId !== "world-indices" && hasPane("world-indices")
      ? "world-indices"
      : null;
  const readId = readPaneId === "fear-greed" ? FIRST_RUN_PANE_IDS.sentiment : FIRST_RUN_PANE_IDS.indices;
  if (readPaneId) instances.push({ instanceId: readId, paneId: readPaneId, binding: { kind: "none" } });
  const trending = hasPane("attention-trending");
  if (trending) instances.push({ instanceId: FIRST_RUN_PANE_IDS.trending, paneId: "attention-trending", binding: { kind: "none" } });
  const readIds = [
    ...(readPaneId ? [readId] : []),
    ...(trending ? [FIRST_RUN_PANE_IDS.trending] : []),
  ];
  if (compact) {
    // The list beside the chart is the holdings when there are any, else the watchlist; the other one is the
    // last tab behind the news, where the strip has room to name it.
    const [list, other] = holdings
      ? [FIRST_RUN_PANE_IDS.heatmap, FIRST_RUN_PANE_IDS.watchlist]
      : [FIRST_RUN_PANE_IDS.watchlist, FIRST_RUN_PANE_IDS.heatmap];
    const top = { kind: "split" as const, axis: "horizontal" as const, ratio: COMPACT_HOME_LIST_SHARE,
      first: { kind: "pane" as const, instanceId: list }, second: { kind: "pane" as const, instanceId: FIRST_RUN_PANE_IDS.chart } };
    const below = buildDockStack([...(secondary ? [secondary.instanceId] : []), ...readIds, other]);
    return {
      name: "Home",
      layout: {
        dockRoot: below ? { kind: "split", axis: "vertical", ratio: 0.55, first: top, second: below } : top,
        instances,
        floating: [],
        detached: [],
      },
      paneState: {},
      focusedPaneId: FIRST_RUN_PANE_IDS.chart,
    };
  }
  const beside = buildDockStack(readIds);
  const lower = secondary && beside ? { kind: "split" as const, axis: "horizontal" as const, ratio: 0.6,
    first: { kind: "pane" as const, instanceId: secondary.instanceId }, second: beside }
    : secondary ? { kind: "pane" as const, instanceId: secondary.instanceId } : beside;

  const layout: LayoutConfig = {
    dockRoot: {
      kind: "split",
      axis: "horizontal",
      ratio: 0.36,
      first: {
        kind: "split",
        axis: "vertical",
        // Holding nothing, the portfolio is its empty line and the way to add
        // one, and the watchlist has the column: half of it was a quarter of
        // the screen with one line in it (review, 12 Nov 2026).
        ratio: holdings ? 0.5 : EMPTY_PORTFOLIO_SHARE,
        first: { kind: "pane", instanceId: FIRST_RUN_PANE_IDS.heatmap },
        second: { kind: "pane", instanceId: FIRST_RUN_PANE_IDS.watchlist },
      },
      second: lower
        ? {
          kind: "split",
          axis: "vertical",
          ratio: 0.62,
          first: { kind: "pane", instanceId: FIRST_RUN_PANE_IDS.chart },
          second: lower,
        }
        : { kind: "pane", instanceId: FIRST_RUN_PANE_IDS.chart },
    },
    instances,
    floating: [],
    detached: [],
  };
  return {
    name: "Home",
    layout,
    paneState: {},
    focusedPaneId: FIRST_RUN_PANE_IDS.chart,
  };
}

/**
 * The ids of the layouts onboarding makes. Running it again finds its own
 * layouts by these and replaces them, so it never adds a copy; a layout
 * without one is the user's.
 */
const ONBOARDING_HOME_LAYOUT_ID = "onboarding:home";
const ONBOARDING_LAYOUT_ID_PREFIX = "onboarding:";
const ONBOARDING_DESK_LAYOUT_ID_PREFIX = `${ONBOARDING_LAYOUT_ID_PREFIX}desk:`;

export function onboardingDeskLayoutId(desk: DeskKey): string {
  return `${ONBOARDING_DESK_LAYOUT_ID_PREFIX}${desk}`;
}

function isOnboardingLayout(layout: SavedLayout): boolean {
  return layout.id?.startsWith(ONBOARDING_LAYOUT_ID_PREFIX) === true;
}

/**
 * Takes back the layouts setup made before it tagged them, so a run from
 * Settings rebuilds them in place instead of copying them. Such a profile
 * has setup's Home first and its desks right after it, under the desks'
 * names. A first layout not called Home is the user's, and so is
 * everything after the desks.
 */
function adoptUntaggedSetupLayouts(config: AppConfig): AppConfig {
  const [first, ...rest] = config.layouts;
  if (!first || first.name !== "Home" || config.layouts.some(isOnboardingLayout)) return config;
  const desks: SavedLayout[] = [];
  for (const layout of rest) {
    const key = DESKS.find((desk) => desk.name === layout.name)?.key;
    if (!key || desks.length >= MAX_DESK_PICKS || desks.some((desk) => desk.id === onboardingDeskLayoutId(key))) break;
    desks.push({ ...layout, id: onboardingDeskLayoutId(key) });
  }
  return {
    ...config,
    layouts: [{ ...first, id: ONBOARDING_HOME_LAYOUT_ID }, ...desks, ...rest.slice(desks.length)],
  };
}

/** The desks setup made that are still tabs, in tab order: what a run from Settings starts with ticked. */
export function setupDeskPicks(config: AppConfig): DeskKey[] {
  const picks: DeskKey[] = [];
  for (const layout of adoptUntaggedSetupLayouts(config).layouts) {
    const key = layout.id?.startsWith(ONBOARDING_DESK_LAYOUT_ID_PREFIX)
      ? layout.id.slice(ONBOARDING_DESK_LAYOUT_ID_PREFIX.length)
      : null;
    if (isDeskKey(key) && !picks.includes(key)) picks.push(key);
  }
  return picks.slice(0, MAX_DESK_PICKS);
}

/**
 * Puts the first-run workspace in place and makes Home active: Home, then a
 * tab per picked desk. The layouts an earlier run made are replaced where
 * they stood, and a desk not picked this time goes with them; a first run
 * replaces the stock Home it starts with. Every other layout is the user's
 * and keeps its place and content. A run from Settings (`rerun`) also
 * rebuilds what setup made before it tagged its layouts, and with none of
 * setup's left it puts Home first, replacing nothing.
 */
export function applyFirstRunLayout(
  config: AppConfig,
  home: SavedLayout,
  desks: ReadonlyArray<SavedLayout & { id: string }> = [],
  { rerun = false }: { rerun?: boolean } = {},
): AppConfig {
  const { layouts: current } = rerun ? adoptUntaggedSetupLayouts(config) : config;
  const earlier = current.findIndex(isOnboardingLayout);
  const users = current.filter((layout) => !isOnboardingLayout(layout));
  // Everything before the first layout onboarding made is the user's, so its index holds.
  const at = earlier >= 0 ? earlier : 0;
  const kept = earlier >= 0 || rerun ? users : users.slice(1);
  const layouts = [
    ...kept.slice(0, at),
    { ...home, id: ONBOARDING_HOME_LAYOUT_ID },
    ...desks,
    ...kept.slice(at),
  ];
  return {
    ...config,
    layouts,
    layout: home.layout,
    activeLayoutIndex: at,
  };
}
