import { saveConfigImmediately } from "../../state/config-save-scheduler";
import { brokerMethodLabel, brokerMethodTradeoff, type BrokerDirectoryEntry, type BrokerMethod } from "../../brokers/directory";
import { brokerDirectoryLogo, type BrokerPluginLogo } from "../../brokers/logos";
import type { SignedInBroker } from "../../brokers/signed-in/client";
import { t, tc } from "../../i18n";
import { parseCollectionRef } from "../../team/collections";
import { isDeskKey, type DeskKey } from "../../layout/desks";
import type { BrokerAdapter, BrokerPosition } from "../../types/broker";
import type { AppConfig, OnboardingProgress, OnboardingStage } from "../../types/config";
import type { Quote } from "../../types/financials";
import { getActiveQuoteDisplay } from "../../market-data/market/status";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { getManualPortfolioPosition, isManualPortfolio } from "../../portfolio/mutations";
import { positionContractMultiplier } from "../../portfolio/position-metrics";
import { heldCurrencyUnit, resolveCurrencyUnit } from "../../utils/currency-units";
import { convertCurrency } from "../../utils/format";
import { canonicalExchange, canonicalTickerKey, displayTickerKey, isUsListingExchange } from "../../utils/exchanges";

/** Stages older builds persisted that the wizard no longer renders. */
const LEGACY_STAGES: Partial<Record<OnboardingStage, OnboardingStage>> = {
  welcome: "portfolio",
  "add-ticker": "portfolio",
  verify: "upgrade",
};

export function getOnboardingProgress(config: AppConfig): OnboardingProgress {
  const saved = config.onboardingProgress ?? { version: 1, stage: "portfolio" };
  // Saved on a retired step after the desks, before anything was built: the desks are not left yet.
  if (saved.stage === "tickers") return { ...saved, stage: "desks", desks: undefined };
  const legacy = LEGACY_STAGES[saved.stage];
  const progress = legacy ? { ...saved, stage: legacy } : saved;
  // Older builds sent Back from Gloom Cloud to the portfolio after the
  // workspace was built; such a profile resumes on the workspace.
  return isOnboardingStageFinished(progress, progress.stage) ? { ...progress, stage: "research" } : progress;
}

/**
 * The desks picked by a profile saved on the retired step after them (`tickers`), whose workspace is
 * still to be built; null for every other profile.
 */
export function unbuiltDesks(config: AppConfig): DeskKey[] | null {
  const saved = config.onboardingProgress;
  return saved?.stage === "tickers" ? (saved.desks ?? []).filter(isDeskKey) : null;
}

/** Stages the wizard reaches only once the workspace is built. */
const WORKSPACE_STAGES: ReadonlySet<OnboardingStage> = new Set(["plugins", "research", "account", "upgrade", "ready"]);

/** Whether the workspace is built around a holding: the portfolio and desk steps are finished. */
export function isOnboardingWorkspaceBuilt(progress: OnboardingProgress): boolean {
  return !!progress.tickerSymbol && (Array.isArray(progress.desks) || WORKSPACE_STAGES.has(progress.stage));
}

/**
 * A step that is done for good: the portfolio and desk steps once the workspace is built (building
 * twice would add every desk twice), and Pro for an account that has it.
 */
function isOnboardingStageFinished(progress: OnboardingProgress, stage: OnboardingStage, pro = false): boolean {
  if (stage === "upgrade") return pro;
  return (stage === "portfolio" || stage === "desks") && isOnboardingWorkspaceBuilt(progress);
}

/**
 * Where Back (and Esc) goes: the step the user came from, passing over any that is finished for good
 * (`pro`: the account has Pro).
 */
export function previousOnboardingStage(
  progress: OnboardingProgress,
  visited: readonly OnboardingStage[],
  { pro = false }: { pro?: boolean } = {},
): { stage: OnboardingStage; visited: OnboardingStage[] } | null {
  for (let index = visited.length - 1; index >= 0; index -= 1) {
    const stage = visited[index]!;
    if (stage !== progress.stage && !isOnboardingStageFinished(progress, stage, pro)) {
      return { stage, visited: visited.slice(0, index) };
    }
  }
  const stage: OnboardingStage | null = progress.stage === "account"
    ? isOnboardingWorkspaceBuilt(progress) ? "research" : "portfolio"
    : progress.stage === "upgrade"
      ? "account"
      : progress.stage === "ready"
        ? progress.accountStatus === "signed-in" && !pro ? "upgrade" : "account"
        : null;
  return stage ? { stage, visited: [] } : null;
}

/** An immediate save replaces the pending recent-ticker write, so carry
 * the live list, which can be ahead of the copy in the config. */
export function saveOnboardingConfig(config: AppConfig, state: Pick<AppConfig, "recentTickers">): Promise<void> {
  return saveConfigImmediately({ ...config, recentTickers: state.recentTickers });
}

export function withOnboardingProgress(
  config: AppConfig,
  patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">,
): AppConfig {
  return {
    ...config,
    onboardingComplete: false,
    onboardingProgress: {
      ...getOnboardingProgress(config),
      ...patch,
      version: 1,
    },
  };
}

/** One way to connect one broker. */
export type BrokerOption = {
  id: string;
  name: string;
  /** How this choice connects, when the same broker is also offered another way. */
  methodLabel?: string;
  /** The broker's logo for the desktop and the web (brokers/logos.ts); null draws its initial. */
  logo?: string | null;
} & (
  | { adapter: BrokerAdapter; signedIn?: undefined }
  | { signedIn: SignedInBroker; adapter?: undefined }
);

/** How a choice connects and what that costs. Its label names the broker already, so the room goes to the cost. */
function describeMethod(entry: BrokerDirectoryEntry, method: BrokerMethod): string {
  const tradeoff = brokerMethodTradeoff(entry, method);
  if (!tradeoff) return brokerMethodLabel(entry, method);
  return `${method.kind === "device" ? t("On this device") : brokerMethodLabel(entry, method)} · ${tradeoff}`;
}

export function getConnectableBrokerOptions(
  directory: readonly BrokerDirectoryEntry[],
  pluginLogo: BrokerPluginLogo = () => null,
): BrokerOption[] {
  const options: BrokerOption[] = [];
  for (const entry of directory) {
    const logo = brokerDirectoryLogo(entry, pluginLogo);
    for (const method of entry.methods) {
      const methodLabel = entry.methods.length > 1 ? describeMethod(entry, method) : undefined;
      options.push(method.kind === "signed-in"
        ? { id: `signed-in:${method.broker.id}`, name: entry.name, methodLabel, logo, signedIn: method.broker }
        : { id: method.adapter.id, name: method.adapter.name, methodLabel, logo, adapter: method.adapter });
    }
  }
  return options;
}

/**
 * The manual portfolio onboarding shows and writes into: the first one
 * without a broker that already holds something, so a profile whose
 * portfolios were built with the command line opens on its holdings, not on
 * the empty default; else the first one without a broker.
 */
export function onboardingPortfolio(config: AppConfig, tickers: Iterable<TickerRecord>): { config: AppConfig; portfolio: Portfolio } {
  const manual = config.portfolios.filter(portfolio => isManualPortfolio(portfolio)
    && !portfolio.teamId && parseCollectionRef(portfolio.id).scope !== "team");
  const held = new Set<string>();
  for (const ticker of tickers) {
    for (const id of ticker.metadata.portfolios) held.add(id);
    for (const position of ticker.metadata.positions) if (position.shares !== 0) held.add(position.portfolio);
  }
  const existing = manual.find(portfolio => held.has(portfolio.id)) ?? manual[0];
  if (existing) return { config, portfolio: existing };

  // A rerun can start without a personal portfolio. Only commit this choice when a position is saved.
  const portfolio = { id: "main", name: "Main Portfolio", currency: config.baseCurrency };
  for (let n = 2; config.portfolios.some(entry => entry.id === portfolio.id || entry.name === portfolio.name); n++) {
    portfolio.id = `main-${n}`;
    portfolio.name = `${tc("workspace", "Main Portfolio")} ${n}`;
  }
  return { config: { ...config, portfolios: [...config.portfolios, portfolio] }, portfolio };
}

export interface OnboardingPositionRow {
  symbol: string;
  label: string;
  name: string;
  currency: string;
  /** Currency unit `avgCost` was entered in (may be a minor unit like GBp, ZAc, ILA). */
  costCurrency: string;
  /** Null for a company the user follows without holding it. */
  shares: number | null;
  avgCost: number | null;
  /** Last quote seen for the symbol, when one has been fetched. */
  price: number | null;
  /** Shares times the last price (or average cost before a quote arrives). */
  value: number | null;
}

/**
 * Manual rows in the onboarding portfolio, oldest first. Quotes come from the
 * app's financials map plus whatever the add step fetched, so a row shows a
 * value as soon as either has priced it.
 */
export function listOnboardingPositions(
  tickers: Iterable<TickerRecord>,
  portfolioId: string,
  quotes: (symbol: string) => Quote | null | undefined,
): OnboardingPositionRow[] {
  const rows: OnboardingPositionRow[] = [];
  for (const ticker of tickers) {
    if (!ticker.metadata.portfolios.includes(portfolioId)) continue;
    const position = getManualPortfolioPosition(ticker, portfolioId);
    const quote = quotes(ticker.metadata.ticker);
    // The latest print, as the portfolio values the row (an after-hours one included).
    const latest = getActiveQuoteDisplay(quote)?.price;
    const price = typeof latest === "number" && Number.isFinite(latest) ? latest : null;
    const shares = position?.shares ?? null;
    const avgCost = position?.avgCost ?? null;
    const multiplier = position ? positionContractMultiplier(ticker, position) : 1;
    const costCurrency = position?.currency || ticker.metadata.currency || "USD";
    const costUnit = heldCurrencyUnit(costCurrency);
    // Priced, the row is worth the quote in the listing's own currency (pence
    // in pounds), whatever currency the cost was entered in.
    const quoteUnit = price !== null ? heldCurrencyUnit(quote?.currency || costCurrency) : null;
    rows.push({
      symbol: ticker.metadata.ticker,
      label: ticker.metadata.exchange && !isUsListingExchange(canonicalExchange(ticker.metadata.exchange))
        ? canonicalTickerKey(ticker.metadata.ticker, ticker.metadata.exchange) : displayTickerKey(ticker.metadata.ticker),
      name: ticker.metadata.name || "",
      currency: quoteUnit?.currency || costUnit.currency || costCurrency,
      costCurrency,
      shares,
      avgCost,
      price,
      value: shares === null || multiplier === null ? null
        : price !== null ? shares * multiplier * price / quoteUnit!.divisor
        : avgCost !== null ? shares * multiplier * avgCost / costUnit.divisor
        : null,
    });
  }
  return rows;
}

/**
 * The company the workspace opens on: the largest holding by value, then the
 * largest by share count when nothing is priced, then the first row added.
 * Rows valued in more than one currency (US funds beside lira shares) compare
 * in dollars when `usdPerUnit` holds a rate for every one of them, so 2,000
 * shares at TRY55 are not taken for more than 20 SPY at $520; otherwise, and
 * for rows in one currency, the values compare as they are.
 */
export function pickLargestPosition(
  rows: readonly OnboardingPositionRow[],
  usdPerUnit?: ReadonlyMap<string, number>,
): OnboardingPositionRow | null {
  if (rows.length === 0) return null;
  const valued = rows.filter((row) => row.value !== null);
  const inDollars = (row: OnboardingPositionRow) => convertCurrency(row.value!, row.currency, "USD", new Map(usdPerUnit));
  const dollars = !!usdPerUnit
    && new Set(valued.map((row) => resolveCurrencyUnit(row.currency).currency)).size > 1
    && valued.every((row) => Number.isFinite(inDollars(row)));
  const valueOf = (row: OnboardingPositionRow) => (dollars && row.value !== null ? inDollars(row) : row.value);
  let best = rows[0]!;
  for (const row of rows.slice(1)) {
    const [value, bestValue] = [valueOf(row), valueOf(best)];
    if ((value ?? -1) > (bestValue ?? -1)) {
      best = row;
    } else if (value === null && bestValue === null && (row.shares ?? -1) > (best.shares ?? -1)) {
      best = row;
    }
  }
  return best;
}

/** Same rule for a broker import, where every position carries its own cost basis. */
export function pickLargestBrokerPosition(positions: readonly BrokerPosition[]): BrokerPosition | null {
  let best: BrokerPosition | null = null;
  let bestValue = -1;
  for (const position of positions) {
    if (!position.ticker) continue;
    const unit = heldCurrencyUnit(position.currency);
    const value = Math.abs((position.shares ?? 0) * (position.avgCost ?? 0)) / unit.divisor;
    if (!best || value > bestValue) {
      best = position;
      bestValue = value;
    }
  }
  return best;
}
