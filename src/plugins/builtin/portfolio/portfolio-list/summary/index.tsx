import { Box, Text, TextAttributes } from "../../../../../ui";
import { colors, priceColor, shownPriceColor } from "../../../../../theme/colors";
import type { AppState } from "../../../../../state/app/context";
import { savedCopyFooterSegment, type PaneFooterSegment } from "../../../../../components/layout/pane/footer/model";
import { oldestSavedCopyAt, savedCopiesRefreshing } from "../../../../../data/saved-copies";
import type { BrokerConnectionStatus } from "../../../../../types/broker";
import type { TickerFinancials } from "../../../../../types/financials";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import type { BrokerAccount, BrokerCashBalance } from "../../../../../types/trading";
import { formatReaderMoment, readerDate } from "../../../../../utils/utc-time";
import { formatClockTime, formatShortDate, readerStampParts } from "../../../../../utils/datetime-format";
import { convertCurrency, displayWidth, formatPercentRaw } from "../../../../../utils/format";
import { formatFxRate } from "../../../../../cli/fx-pair";
import { quotedFxPair } from "../../../../../utils/currency-pair";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import type { QueryEntry } from "../../../../../market-data/result-types";
import { getBrokerInstance } from "../../../../../utils/broker-instances";
import {
  resolvePortfolioAccountMetrics,
  resolvePortfolioLeverage,
  resolvePortfolioMarketValue,
  resolvePortfolioNetLiquidation,
  type BrokerSnapshotBasis,
} from "../account-metrics";
import { formatPortfolioAmount, formatPortfolioPnl, type PortfolioSummaryTotals } from "./totals";
import { allocationTotal, formatAllocationDrift, formatAllocationWeight, type PortfolioCashLine } from "../../../../../portfolio/allocation";
import { quoteSourceFooterSegment } from "../../../shared/source-footer";
import { fxStatusLabel, isFxRateStale, type FxRateStatus } from "../../../../../utils/fx-status";
import { getLanguage, t, tf } from "../../../../../i18n";
import { scopedTemplate, scopedText } from "../../../../../i18n/scoped-display";
import type { PortfolioValuationBasis } from "../../../../../portfolio/valuation-basis";

/** What the value beside it is priced at, short enough that the header row keeps it with the value. */
const PRICED_AT_TEXT: Record<PortfolioValuationBasis, string> = {
  "latest-print": "(latest print)",
  "regular-close": "(regular close)",
};
/** A book holding futures at the close: they have no regular close, and are valued at their settlement. */
const PRICED_AT_SETTLE_TEXT = "(regular close, futures settle)";

export interface PortfolioSummarySegment {
  id: string;
  parts: Array<{
    text: string;
    tone: "label" | "value" | "muted";
    color?: string;
    bold?: boolean;
  }>;
  length: number;
  /**
   * What the segment reads when it ends the row, the next one having no room:
   * Val with its basis note, which the Day after it says otherwise.
   */
  alone?: PortfolioSummarySegment;
}

export interface PortfolioSummaryAccountState {
  account: BrokerAccount;
  sourceLabel: string;
  /** How the account figures line up with the position marks. */
  snapshotBasis?: BrokerSnapshotBasis;
}

export interface ResolvedPortfolioAccountState extends PortfolioSummaryAccountState {
  sourceKind: "live" | "cached" | "flex" | "cloud";
  visibleCashBalances: BrokerCashBalance[];
}

export interface LiveBrokerAccountSnapshot {
  status: BrokerConnectionStatus | null;
  accounts: BrokerAccount[];
}

function createSummarySegment(
  id: string,
  parts: PortfolioSummarySegment["parts"],
): PortfolioSummarySegment {
  return {
    id,
    parts,
    length: parts.reduce((sum, part) => sum + displayWidth(t(part.text)), 0) + Math.max(0, parts.length - 1),
  };
}

function parseIsoDateAsLocalDate(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [, year, month, day] = match;
  return new Date(Number(year), Number(month) - 1, Number(day));
}

/** A cached account taken no later than the positions were imported was priced at the same broker marks. */
function resolveSnapshotBasis(account: BrokerAccount, portfolio: Portfolio, readSince: boolean): BrokerSnapshotBasis {
  if (readSince) return "loaded";
  const asOfDate = account.asOfDate ? parseIsoDateAsLocalDate(account.asOfDate) : null;
  const takenAt = account.updatedAt || asOfDate?.getTime();
  const importedAt = portfolio.lastSyncedAt;
  return typeof takenAt === "number" && Number.isFinite(takenAt)
    && typeof importedAt === "number" && Number.isFinite(importedAt)
    && takenAt <= importedAt
    ? "marks"
    : "loaded";
}

function getAccountFreshnessTime(account: BrokerAccount): number {
  const asOfDate = account.asOfDate ? parseIsoDateAsLocalDate(account.asOfDate) : null;
  return asOfDate?.getTime() ?? account.updatedAt ?? 0;
}

function fitSummarySegments(candidates: PortfolioSummarySegment[], widthBudget: number): PortfolioSummarySegment[] {
  const fitted: PortfolioSummarySegment[] = [];
  let used = 0;
  for (const segment of candidates) {
    const nextUsed = used + (fitted.length > 0 ? 2 : 0) + segment.length;
    if (fitted.length > 0 && nextUsed > widthBudget) break;
    fitted.push(segment);
    used = nextUsed;
  }
  const last = fitted.at(-1);
  if (last?.alone && fitted.length < candidates.length && used - last.length + last.alone.length <= widthBudget) {
    fitted[fitted.length - 1] = last.alone;
  }
  return fitted;
}

function formatSourceBadge(account: BrokerAccount, liveGateway: boolean): { label: string; kind: "live" | "cached" | "flex" | "cloud" } {
  if (liveGateway) {
    return { label: "Live", kind: "live" };
  }
  if (account.source === "cloud") {
    const syncedAt = account.updatedAt ? new Date(account.updatedAt) : null;
    const today = syncedAt && readerDate(syncedAt.getTime()) === readerDate(Date.now());
    return {
      label: !syncedAt
        ? t("Synced")
        : today
          ? tf("Synced {time}", { time: formatClockTime(syncedAt) })
          : tf("Synced {date}", { date: formatShortDate(syncedAt, { year: false }) }),
      kind: "cloud",
    };
  }
  if (account.source === "flex") {
    const asOfDate = account.asOfDate ? parseIsoDateAsLocalDate(account.asOfDate) : null;
    return {
      label: asOfDate
        ? tf("Flex {date}", { date: formatShortDate(account.asOfDate, { year: false, utc: true }) })
        : account.updatedAt
          ? tf("Flex {date}", { date: formatShortDate(account.updatedAt, { year: false }) })
        : t("Flex"),
      kind: "flex",
    };
  }
  return { label: "Cached", kind: "cached" };
}

function getVisibleCashBalances(cashBalances: BrokerCashBalance[] | undefined): BrokerCashBalance[] {
  if (!cashBalances) return [];
  return cashBalances
    .filter((balance) => {
      const quantity = Math.abs(balance.quantity);
      const baseValue = Math.abs(balance.baseValue ?? 0);
      return quantity > 1e-9 || baseValue > 1e-9;
    })
    .sort((left, right) => {
      const leftValue = Math.abs(left.baseValue ?? left.quantity);
      const rightValue = Math.abs(right.baseValue ?? right.quantity);
      return rightValue - leftValue;
    });
}

function findPortfolioAccount(
  accounts: BrokerAccount[],
  portfolio: Portfolio,
): BrokerAccount | undefined {
  if (accounts.length === 0) return undefined;

  const accountId = portfolio.brokerAccountId?.trim();
  const portfolioName = portfolio.name.trim();
  const collectionAccountId = portfolio.id.split(":").pop()?.trim();
  const explicitAccountIds = [accountId, collectionAccountId === "default" ? undefined : collectionAccountId]
    .filter((value): value is string => !!value);

  for (const id of explicitAccountIds) {
    const matched = accounts.find((account) => account.accountId === id || account.name === id);
    if (matched) return matched;
  }

  const nameMatched = accounts.find((account) => account.accountId === portfolioName || account.name === portfolioName);
  if (nameMatched) return nameMatched;

  return explicitAccountIds.length === 0 && accounts.length === 1 ? accounts[0] : undefined;
}

function sortAccountsByFreshness(accounts: BrokerAccount[]): BrokerAccount[] {
  return [...accounts].sort((left, right) => getAccountFreshnessTime(right) - getAccountFreshnessTime(left));
}

export function resolvePortfolioAccountState(
  portfolio: Portfolio | null,
  state: Pick<AppState, "config" | "brokerAccounts">,
  liveSnapshot: LiveBrokerAccountSnapshot,
): ResolvedPortfolioAccountState | null {
  if (!portfolio?.brokerInstanceId) return null;

  const brokerInstance = getBrokerInstance(state.config.brokerInstances, portfolio.brokerInstanceId);
  const relatedInstanceIds = [
    portfolio.brokerInstanceId,
    ...state.config.brokerInstances
      .filter((instance) =>
        instance.id !== portfolio.brokerInstanceId
        && instance.brokerType === (portfolio.brokerId ?? brokerInstance?.brokerType)
      )
      .map((instance) => instance.id),
  ];
  const cachedAccounts = sortAccountsByFreshness(
    relatedInstanceIds.flatMap((instanceId) => state.brokerAccounts[instanceId] ?? []),
  );
  const cachedAccount = findPortfolioAccount(cachedAccounts, portfolio);

  const liveAccount = brokerInstance
    && liveSnapshot.status?.state === "connected"
    ? findPortfolioAccount(liveSnapshot.accounts, portfolio)
    : undefined;

  const account = liveAccount ?? cachedAccount;
  if (!account) return null;

  // A broker that lists the import's own accounts again has read nothing since. Measuring from the first quote on
  // screen instead would count a move from a saved or delayed price that the account's equity already has.
  const readSince = !!liveAccount && (liveAccount.updatedAt == null || liveAccount.updatedAt !== cachedAccount?.updatedAt);
  const source = formatSourceBadge(account, !!liveAccount);
  return {
    account,
    sourceLabel: source.label,
    sourceKind: source.kind,
    snapshotBasis: resolveSnapshotBasis(account, portfolio, readSince),
    visibleCashBalances: getVisibleCashBalances(account.cashBalances),
  };
}

/**
 * What the day's move is measured from, after it, as every change line says
 * it ("vs Fri 16 Oct close", "vs mixed closes"), so a narrow row never shows
 * the move without it.
 */
function dayBasisPart(totals: Pick<PortfolioSummaryTotals, "dayChangeBasis">): PortfolioSummarySegment["parts"] {
  return totals.dayChangeBasis ? [{ text: totals.dayChangeBasis, tone: "muted" }] : [];
}

/** Headline numbers in priority order, so the narrowest header row keeps the most important ones. */
export function buildPortfolioSummarySegments({
  totals,
  accountState,
  isPortfolioTab = true,
  convertAccountValue = (value) => value,
  currency = "USD",
  baseCurrency = "USD",
  manualCash = null,
  brokerPortfolio = false,
  valuationBasis,
  period = null,
  cashInTable = false,
  otherCurrencies = false,
}: {
  totals: PortfolioSummaryTotals;
  /** The book holds a currency other than its own: its amounts name theirs ($1,179,156), a bare one beside HK$ prices being unclear. */
  otherCurrencies?: boolean;
  /** The table shows the cash as its own row (with its target and trade), so the header leaves it out. */
  cashInTable?: boolean;
  /**
   * P&L between two closes (the pane's P&L From) in place of P&L since cost:
   * its label names the closes, the total takes in the FX line, and the
   * percent is its share of the book. Null figures while the closes load.
   */
  period?: { label: string; total: number | null; contribution: number | null } | null;
  /** What the values are priced at, said beside the value; left out when absent. */
  valuationBasis?: PortfolioValuationBasis;
  accountState: PortfolioSummaryAccountState | null;
  isPortfolioTab?: boolean;
  /** Synced from a broker, so it is worth its account's equity even while the account is missing. */
  brokerPortfolio?: boolean;
  /** Into the totals currency. */
  convertAccountValue?: (value: number) => number;
  /** The totals currency. */
  currency?: string;
  /** The app's base currency: amounts are bare only when both are USD. */
  baseCurrency?: string;
  /** Cash entered by hand, in the totals currency, with the total it is weighed against. */
  manualCash?: (Pick<PortfolioCashLine, "value" | "weight" | "targetWeight" | "drift"> & { total: number | null }) | null;
}): PortfolioSummarySegment[] {
  const amountOptions = { baseCurrency, named: otherCurrencies };
  const money = (value: number | undefined) => formatPortfolioAmount(value, currency, amountOptions);
  const pnlPart = (value: number | null): PortfolioSummarySegment["parts"][number] => ({
    ...formatPortfolioPnl(value, currency, amountOptions), tone: "value", bold: true,
  });
  if (!isPortfolioTab) {
    return totals.watchlistCount > 0
      ? [createSummarySegment("avg-day", [
        { text: "Avg Day", tone: "label" },
        { text: formatPercentRaw(totals.avgWatchlistChange), tone: "value", color: shownPriceColor(totals.avgWatchlistChange, 2), bold: true },
        ...dayBasisPart(totals),
      ])]
      : [];
  }
  if (!totals.hasPositions && !accountState && !manualCash) return [];

  const candidates: PortfolioSummarySegment[] = [];
  const account = accountState?.account;
  // A broker account is worth its equity. Its positions alone are its gross,
  // which margin or shorts put above it, so that sum never reads as its value.
  const broker = brokerPortfolio || !!account;
  const basis = accountState?.snapshotBasis;
  const accountMetrics = resolvePortfolioAccountMetrics(totals, account, convertAccountValue, basis);
  const totalMarketValue = resolvePortfolioMarketValue(totals, account, convertAccountValue, basis);
  // Net Liq moves with live quotes from the broker's snapshot; cash and margin stay as reported.
  const netLiquidation = resolvePortfolioNetLiquidation(totals, account, convertAccountValue, basis);
  const accountValue = (id: string, label: string, value: number | undefined) => value != null
    ? createSummarySegment(id, [
      { text: label, tone: "label" },
      { text: money(convertAccountValue(value)), tone: "value", bold: true },
    ])
    : null;

  const partial = !!totals.unavailableSymbols?.length || !!totals.unknownContractSizeSymbols?.length;
  // Holdings plus the cash, as weights divide by it; like Net Liq for a broker account.
  if (manualCash) {
    candidates.push(createSummarySegment("total", [
      { text: partial || manualCash.value == null ? "Priced subtotal" : "Total", tone: "label" },
      { text: money(manualCash.total ?? Number.NaN), tone: "value", bold: true },
    ]));
  }

  // Unknown without the account, so it reads as missing rather than disappearing,
  // unless cash entered by hand gives the Total above in its place.
  if (broker && (netLiquidation != null || !manualCash)) {
    candidates.push(createSummarySegment("netliq", [
      { text: "Net Liq", tone: "label" },
      { text: money(netLiquidation ?? Number.NaN), tone: "value", bold: true },
    ]));
  }

  // Which price the value uses goes with it, so a narrow row never shows one without the other.
  const dayNamesBasis = !accountMetrics.brokerDay && Number.isFinite(accountMetrics.dailyPnl);
  const valParts: PortfolioSummarySegment["parts"] = [
    { text: broker || totals.hasShorts ? "Gross" : "Val", tone: "label" },
    { text: money(totalMarketValue), tone: "value", bold: true },
  ];
  const noted = valuationBasis ? createSummarySegment("val", [...valParts, {
    text: t(valuationBasis === "regular-close" && totals.hasFutures ? PRICED_AT_SETTLE_TEXT : PRICED_AT_TEXT[valuationBasis]),
    tone: "muted",
  }]) : createSummarySegment("val", valParts);
  candidates.push(noted);
  const valIndex = candidates.length - 1;

  // Keep the complete value unavailable and name the net subtotal of priced holdings separately.
  if (partial && !broker && !manualCash && totals.allocationHoldings) {
    const subtotal = allocationTotal(totals.allocationHoldings, null);
    if (subtotal != null) candidates.push(createSummarySegment("priced-net", [
      { text: "Priced net", tone: "label" },
      { text: money(subtotal), tone: "value", bold: true },
    ]));
  }

  if (totals.hasShorts && totals.netMktValue != null) {
    candidates.push(createSummarySegment("net-value", [
      { text: "Net", tone: "label" },
      { text: money(totals.netMktValue), tone: "value", bold: true },
    ]));
  }

  // A broker account always states its cash, so a missing balance reads as unknown rather than zero.
  if (broker && !manualCash && !cashInTable) candidates.push(accountValue("cash", "Cash", account?.totalCashValue ?? Number.NaN)!);
  if (manualCash && !cashInTable) {
    const drift = formatAllocationDrift(manualCash.drift);
    candidates.push(createSummarySegment("cash", [
      { text: "Cash", tone: "label" },
      { text: money(manualCash.value ?? Number.NaN), tone: "value", bold: true },
      ...(manualCash.weight != null ? [{ text: `(${formatAllocationWeight(manualCash.weight)})`, tone: "muted" as const }] : []),
      ...(manualCash.targetWeight != null && manualCash.drift != null
        ? [{ text: drift, tone: "muted" as const, color: /[1-9]/.test(drift) ? priceColor(manualCash.drift) : undefined }]
        : []),
    ]));
  }

  // The period the pane was asked for comes before the day's move, so a narrow header keeps it.
  if (period) {
    candidates.push(createSummarySegment("pnl", [
      { text: period.label, tone: "label" },
      pnlPart(period.total),
      { text: `(${formatPercentRaw(period.contribution ?? Number.NaN)})`, tone: "muted", color: period.contribution == null ? undefined : shownPriceColor(period.contribution, 2) },
    ]));
  }
  // Beside cash entered by hand, which the Total counts, each percent says what it is of: the holdings, and their cost.
  const holdingsOnly = !!manualCash && !broker;
  candidates.push(createSummarySegment("day", [
    { text: "Day", tone: "label" },
    pnlPart(accountMetrics.dailyPnl),
    { text: `(${formatPercentRaw(accountMetrics.dailyPnlPct)}${holdingsOnly ? ` ${t("ex cash")}` : ""})`, tone: "muted", color: shownPriceColor(accountMetrics.dailyPnlPct, 2) },
    // The broker's own day is from its account's close, not the quotes': it names none.
    ...(dayNamesBasis ? dayBasisPart(totals) : []),
  ]));
  // Right after Val, a Day that names its extended-hours print ("AH vs Tue 10 Nov close") says what the value is
  // priced at: Val leaves its note to it, and keeps it on a row with no room for the Day.
  if (valuationBasis === "latest-print" && totals.dayAtExtendedPrint && dayNamesBasis && valIndex === candidates.length - 2) {
    candidates[valIndex] = { ...createSummarySegment("val", valParts), alone: noted };
  }
  if (!period) candidates.push(createSummarySegment("pnl", [
    { text: !Number.isFinite(account?.unrealizedPnl)
      && totals.unrealizedPnlBasis === "broker-snapshot" ? "Broker P&L"
      : !Number.isFinite(account?.unrealizedPnl)
        && totals.unrealizedPnlBasis === "mixed" ? "Mixed P&L" : "P&L", tone: "label" },
    pnlPart(accountMetrics.unrealizedPnl),
    { text: `(${formatPercentRaw(accountMetrics.unrealizedPnlPct)}${holdingsOnly ? ` ${t("on cost")}` : ""})`, tone: "muted", color: shownPriceColor(accountMetrics.unrealizedPnlPct, 2) },
  ]));

  // A book with shorts splits its gross into the two sides, after the headline numbers.
  if (totals.hasShorts && totals.longMktValue != null && totals.shortMktValue != null) {
    candidates.push(createSummarySegment("long-value", [
      { text: "Long", tone: "label" },
      { text: money(totals.longMktValue), tone: "value", bold: true },
    ]));
    candidates.push(createSummarySegment("short-value", [
      { text: "Short", tone: "label" },
      { text: money(totals.shortMktValue), tone: "value", bold: true },
    ]));
  }

  if (!account) return candidates;

  const leverage = resolvePortfolioLeverage(totalMarketValue, netLiquidation);
  // Only while the account borrows or is short enough to read above 1.0x, as the analytics pane rounds it.
  const lev = leverage != null && leverage >= 1.05
    ? createSummarySegment("lev", [
      { text: "Lev", tone: "label" },
      { text: `${leverage.toFixed(1)}x`, tone: "value", bold: true },
    ])
    : null;
  const realized = accountMetrics.realizedPnl != null
    ? createSummarySegment("realized", [
      { text: "Realized", tone: "label" },
      pnlPart(accountMetrics.realizedPnl),
    ])
    : null;
  return [
    ...candidates,
    ...[
      lev,
      realized,
      accountValue("settled", "Settled", account.settledCash),
      accountValue("avail", "Avail", account.availableFunds),
      accountValue("excess", "Excess", account.excessLiquidity),
      accountValue("bp", "BP", account.buyingPower),
      accountValue("init", "Init", account.initMarginReq),
      accountValue("maint", "Maint", account.maintMarginReq),
    ].filter((segment): segment is PortfolioSummarySegment => segment != null),
  ];
}

export interface PortfolioSummaryHeaderLayout {
  /** The header row above the table. */
  row: PortfolioSummarySegment[];
  /** What the row had no room for, shown once the cash drawer opens. */
  detail: PortfolioSummarySegment[];
}

export function layoutPortfolioSummaryHeader(
  segments: PortfolioSummarySegment[],
  width: number,
  { cashDrawer, hideHeader }: { cashDrawer: boolean; hideHeader: boolean },
): PortfolioSummaryHeaderLayout {
  const row = hideHeader ? [] : fitSummarySegments(segments, width);
  const detail = cashDrawer ? fitSummarySegments(segments.slice(row.length), width) : [];
  return { row, detail };
}

/** Changing status only: where the account numbers come from, account failures, and quote refresh time. */
export function buildPortfolioFooterSegments({
  accountState,
  accountStatusText,
  brokerOffline,
  financialsMap,
  isPortfolioTab,
  refreshingSize,
  sortedTickers,
  quotesFormulas = false,
  totals,
}: {
  accountState: PortfolioSummaryAccountState | null;
  accountStatusText?: string;
  /**
   * The portfolio's broker is offline. The pane says why, which stands in for
   * the missing account and the quote time, and when it knows, when the
   * positions were synced, which also dates the account.
   */
  brokerOffline?: { dated: boolean };
  financialsMap: Map<string, TickerFinancials>;
  isPortfolioTab: boolean;
  refreshingSize: number;
  sortedTickers: TickerRecord[];
  /** The watchlist holds ratios or spreads, whose listings are quoted though no total counts them. */
  quotesFormulas?: boolean;
  totals: PortfolioSummaryTotals;
}): PaneFooterSegment[] {
  const source: PaneFooterSegment[] = accountState ? [{ id: "source", parts: [{ text: accountState.sourceLabel, tone: "muted" }] }] : [];
  if (isPortfolioTab && brokerOffline) return brokerOffline.dated ? [] : source;
  const accountStatus: PaneFooterSegment[] = isPortfolioTab && accountStatusText
    ? [{ id: "account-status", inWords: "act-now", parts: [{ text: accountStatusText, tone: "muted" }] }]
    : [];
  // Cached account numbers stay on screen when a live refresh fails, so the failure sits beside their date.
  if (accountState) return [...source, ...accountStatus];
  const quotes = sortedTickers.map((ticker) => financialsMap.get(ticker.metadata.ticker)?.quote);
  // Offline, the quotes listed are copies saved when they last refreshed: the footer says when, in place of the quote time.
  const savedAt = refreshingSize > 0 ? null : oldestSavedCopyAt(quotes);
  if (savedAt != null) return [...accountStatus, savedCopyFooterSegment("refresh", savedAt, Date.now(), savedCopiesRefreshing(quotes))];
  if (isPortfolioTab ? !totals.hasPositions && !accountStatusText : totals.watchlistCount === 0 && !quotesFormulas) return [];

  if (refreshingSize > 0) return [...accountStatus, { id: "refresh", progress: true, parts: [{ text: "Refreshing...", tone: "muted" }] }];
  const quoted = quoteSourceFooterSegment(quotes, { id: "refresh", dated: false });
  return quoted ? [...accountStatus, quoted] : accountStatus;
}

/**
 * Active FX rate(s) converting holdings into a multi-currency portfolio's display
 * currency, dated by the oldest leg observation so the TUI pane always states the
 * rate and observation time behind its totals.
 */
export function buildPortfolioFxFooterSegment({
  conversionCurrencies,
  baseCurrency,
  exchangeRates,
  readEntry,
  now = Date.now(),
}: {
  conversionCurrencies: readonly string[];
  baseCurrency: string;
  exchangeRates: Map<string, number>;
  readEntry: (currency: string) => QueryEntry<number> | null | undefined;
  now?: number;
}): PaneFooterSegment | null {
  const target = heldCurrencyUnit(baseCurrency).currency;
  const sources = [...new Set(conversionCurrencies.map((code) => heldCurrencyUnit(code).currency))]
    .filter((code) => code && code !== target)
    .sort();
  if (sources.length === 0) return null;

  const full: string[] = [];
  const compact: string[] = [];
  const bare: string[] = [];
  for (const from of sources) {
    const rate = convertCurrency(1, from, target, exchangeRates);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const legs = [from, target].filter((code) => code !== "USD").map((code) => readEntry(code));
    const times = legs.map((entry) => entry?.asOf).filter((asOf): asOf is number => typeof asOf === "number" && Number.isFinite(asOf));
    const asOf = times.length === legs.length && times.length > 0 ? Math.min(...times) : null;
    const stale = legs.some((entry) => isFxRateStale(entry, now));
    const quoted = quotedFxPair(from, target, rate);
    const rateText = `${quoted.pair} ${formatFxRate(quoted.rate)}`;
    const staleLabel = stale ? scopedText("portfolio:", " (stale)") : "";
    const time = asOf == null ? scopedText("portfolio:", "time unavailable") : formatReaderMoment(asOf);
    full.push(`${rateText} · ${time}${staleLabel}`);
    const stamp = asOf != null ? readerStampParts(asOf, now) : null;
    const shortTime = stamp ? (stamp.day || stamp.time) : null;
    compact.push(`${rateText}${shortTime ? ` · ${shortTime}` : ""}${staleLabel}`);
    bare.push(rateText + staleLabel);
  }
  if (full.length === 0) return null;

  const shown = (items: readonly string[]) => items.length <= 2 ? items.join("; ") : `${items.slice(0, 2).join("; ")} +${items.length - 2}`;
  const label = scopedText("portfolio:", "FX");
  const title = `${label} ${full.join("; ")}`;
  return {
    id: "fx-rates",
    title,
    holdsPlace: true,
    capture: true,
    parts: [{ text: `${label} ${shown(full)}`, tone: "muted" }],
    variants: [
      [{ text: `${label} ${shown(compact)}`, tone: "muted" }],
      [{ text: `${label} ${shown(bare)}`, tone: "muted" }],
    ],
  };
}

const MAX_NOTICE_SYMBOLS = 12;

function listSymbols(symbols: string[]): string {
  const shown = symbols.slice(0, MAX_NOTICE_SYMBOLS).join(", ");
  if (symbols.length <= MAX_NOTICE_SYMBOLS) return shown;
  const more = scopedTemplate("portfolio:", "+{count} more", { count: symbols.length - MAX_NOTICE_SYMBOLS });
  return `${shown} ${more}`;
}

/** Gaps behind the totals, for the pane's warning notice instead of text in the footer. */
export function buildPortfolioSummaryNotices({
  totals,
  accountState,
  baseCurrency,
  convertAccountValue = (value) => value,
  fxStatus,
}: {
  totals: PortfolioSummaryTotals;
  accountState: PortfolioSummaryAccountState | null;
  /** The totals currency, which missing account pairs convert into. */
  baseCurrency: string;
  convertAccountValue?: (value: number) => number;
  fxStatus?: FxRateStatus;
}): string[] {
  const notices: string[] = [];
  const accountCurrency = accountState?.account.currency?.trim().toUpperCase();
  const accountFxMissing = !!accountState && !Number.isFinite(convertAccountValue(1));
  const missingPairs = new Set(totals.unavailableConversions ?? []);
  if (accountFxMissing && accountCurrency) missingPairs.add(`${accountCurrency}/${baseCurrency}`);
  if (accountFxMissing && !accountCurrency) notices.push(scopedText("portfolio:", "Account currency unknown, so account values are unavailable"));
  if (missingPairs.size > 0) notices.push(scopedTemplate("portfolio:", "FX unavailable: {pairs}", { pairs: [...missingPairs].sort().join(", ") }));
  if (fxStatus && (fxStatus.stale || fxStatus.unknownTime || (fxStatus.unavailable && missingPairs.size === 0))) {
    // Missing pairs are named above, so the rate summary only adds staleness and timing.
    const status = missingPairs.size > 0 ? { ...fxStatus, unavailable: 0 } : fxStatus;
    notices.push(`${scopedText("portfolio:", "FX")} ${fxStatusLabel(status, getLanguage())}`);
  }
  // A future without its contract size is named for that, not again as a missing value and cost.
  const unsized = new Set(totals.unknownContractSizeSymbols ?? []);
  const unpriced = (totals.unavailableSymbols ?? []).filter((symbol) => !unsized.has(symbol));
  const uncosted = (totals.unavailableCostSymbols ?? []).filter((symbol) => !unsized.has(symbol));
  if (unsized.size > 0) notices.push(scopedTemplate("portfolio:", "No contract size, so not valued: {symbols}", { symbols: listSymbols([...unsized]) }));
  if (unpriced.length) notices.push(tf("Market value unavailable: {symbols}", { symbols: listSymbols(unpriced) }));
  if (uncosted.length) notices.push(tf("Cost unavailable: {symbols}", { symbols: listSymbols(uncosted) }));
  return notices;
}

/** One run of cells in the summary row: a part's text, or the blank before it. */
export type PortfolioSummaryCell =
  | { kind: "gap"; key: string; width: number }
  | { kind: "text"; key: string; part: PortfolioSummarySegment["parts"][number]; gives: boolean };

/**
 * The row as the cells it lays out, left to right. A row too narrow for its
 * segment cuts the muted basis ("vs Thu 5 Nov close"), never the label or the
 * figure: "Avg +1." read as a different number than +1.02%. The blanks between
 * parts and segments are cells of their own that never give way: inside the
 * part that does, a row one cell short lost the blank first and read
 * "-0.51%vs Tue 1 Dec close".
 */
export function summaryRowCells(segments: PortfolioSummarySegment[]): PortfolioSummaryCell[] {
  return segments.flatMap((segment, segmentIndex) => segment.parts.flatMap((part, partIndex): PortfolioSummaryCell[] => {
    const gap = partIndex > 0 ? 1 : segmentIndex > 0 ? 2 : 0;
    const key = `${segment.id}:${partIndex}`;
    return [
      ...(gap > 0 ? [{ kind: "gap" as const, key: `${key}:gap`, width: gap }] : []),
      { kind: "text", key, part, gives: part.tone === "muted" },
    ];
  }));
}

export function renderSummarySegments(segments: PortfolioSummarySegment[], width: number) {
  if (segments.length === 0) return null;
  return (
    <Box flexDirection="row" width={width} justifyContent="flex-start" overflow="hidden">
      {summaryRowCells(segments).map((cell) => cell.kind === "gap" ? (
        <Box key={cell.key} width={cell.width} flexShrink={0} />
      ) : (
        <Box key={cell.key} flexDirection="row" flexShrink={cell.gives ? 1 : 0} overflow="hidden">
          <Text
            fg={cell.part.color ?? (cell.part.tone === "label" || cell.part.tone === "muted" ? colors.textDim : colors.text)}
            attributes={cell.part.bold ? TextAttributes.BOLD : 0}
          >
            {t(cell.part.text)}
          </Text>
        </Box>
      ))}
    </Box>
  );
}
