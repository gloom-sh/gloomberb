import { collectionDisplayName } from "../../../i18n/workspace-names";
import type { CommandBarFieldValue, CommandBarWorkflowField } from "./types";
import type { AppConfig } from "../../../types/config";
import type { TickerRecord, TickerPosition } from "../../../types/ticker";
import type { QuickAddListing } from "../../../tickers/collection-listings";
import { t, tf } from "../../../i18n";
import { getManualPortfolioPositionPrefill, type ManualPortfolioPositionPrefill } from "../../../portfolio/manual-lots";
import { isManualPortfolio, positionQuantityLabel, resolveManualPositionCurrency } from "../../../portfolio/mutations";
import { futuresLotCurrency, isFuturesTicker } from "../../../portfolio/futures-positions";
import { sameCurrency } from "../../../portfolio/position-metrics";
import { resolvePortfolioTotalsCurrency } from "../../../portfolio/totals-currency";
import { DATE_FIELD_EXAMPLES } from "../../../utils/calendar-date";
import { US_CENTS } from "../../../utils/currency-units";

/** A new collection row can be derived from an existing, separately stored research alias. */
export type PortfolioFormTicker = TickerRecord & { researchAlias?: string };

export type PositionSource = "saved" | "staged";

/** The opening snapshot carried through target pickers into a portfolio position form. */
export interface PositionFormOrigin {
  ticker: PortfolioFormTicker;
  source: PositionSource;
  /** Verification found this saved row before the terminal had loaded it. */
  storageOnly?: true;
  openedListing?: QuickAddListing;
}

export interface SetPortfolioPositionWorkflowState {
  fields: CommandBarWorkflowField[];
  values: Record<string, CommandBarFieldValue>;
  pendingLabel: string;
  /** The saved row the form opened on, which its Ticker field shows as its key. */
  listingKey: string | null;
}

function clonePortfolioFormTicker(ticker: PortfolioFormTicker): PortfolioFormTicker {
  return {
    metadata: structuredClone(ticker.metadata),
    ...(ticker.researchAlias ? { researchAlias: ticker.researchAlias } : {}),
  };
}

function cloneOpenedListing(openedListing: QuickAddListing): QuickAddListing {
  return {
    ...openedListing,
    ...(openedListing.verify ? { verify: { ...openedListing.verify } } : {}),
  };
}

export function createPositionFormOrigin(
  ticker: PortfolioFormTicker,
  inState: boolean,
  openedListing?: QuickAddListing,
): PositionFormOrigin {
  const storageOnly = !inState && openedListing?.savedSymbol === ticker.metadata.ticker;
  return {
    ticker: clonePortfolioFormTicker(ticker),
    source: inState || storageOnly ? "saved" : "staged",
    ...(storageOnly ? { storageOnly: true } : {}),
    ...(openedListing ? { openedListing: cloneOpenedListing(openedListing) } : {}),
  };
}

export function readPositionFormOrigin(value: unknown): PositionFormOrigin | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const ticker = readOpenedListingTicker({ openedTicker: record.ticker });
  const source = record.source === "saved" || record.source === "staged" ? record.source : undefined;
  if (!ticker || !source) return undefined;
  const openedListing = readOpenedListingChoice({ openedListing: record.openedListing });
  return {
    ticker,
    source,
    ...(record.storageOnly === true && openedListing?.savedSymbol === ticker.metadata.ticker ? { storageOnly: true } : {}),
    ...(openedListing ? { openedListing } : {}),
  };
}

/**
 * The route meta that keeps a position form on the row it opened on. Typed, a bare symbol is its US listing: AAA
 * saved for the ASX fund reads as the NYSE Arca one, so a form saved with its Ticker unchanged would hold that.
 */
export function openedListingMeta(
  listingKey: string | null,
  openedTicker?: PortfolioFormTicker | null,
  openedListing?: QuickAddListing,
  positionSource?: PositionSource,
): { listingKey: string; positionSource?: PositionSource; openedTicker?: PortfolioFormTicker; openedListing?: QuickAddListing } | undefined {
  const ticker = openedTicker ? clonePortfolioFormTicker(openedTicker) : undefined;
  const listing = openedListing ? cloneOpenedListing(openedListing) : undefined;
  return listingKey
    ? {
      listingKey,
      ...(ticker ? { openedTicker: ticker } : {}),
      ...(positionSource ? { positionSource } : {}),
      ...(listing ? { openedListing: listing } : {}),
    }
    : undefined;
}

/** The row a submitted position form opened on, from its route meta. */
export function readOpenedListingKey(meta: Record<string, unknown> | undefined): string | undefined {
  return typeof meta?.listingKey === "string" && meta.listingKey ? meta.listingKey : undefined;
}

export function readPositionSource(meta: Record<string, unknown> | undefined): PositionSource | undefined {
  const source = meta?.positionSource;
  return source === "saved" || source === "staged" ? source : undefined;
}

/** A verified listing carried in memory while its form is open, so cancelling writes nothing. */
export function readOpenedListingTicker(meta: Record<string, unknown> | undefined): PortfolioFormTicker | undefined {
  const ticker = meta?.openedTicker as PortfolioFormTicker | undefined;
  return ticker && typeof ticker === "object" && ticker.metadata && typeof ticker.metadata.ticker === "string"
    ? ticker
    : undefined;
}

/** The verified choice a Chinese portfolio form opened on, kept in memory for its submit-time identity check. */
export function readOpenedListingChoice(meta: Record<string, unknown> | undefined): QuickAddListing | undefined {
  const choice = meta?.openedListing as QuickAddListing | undefined;
  return choice
    && typeof choice === "object"
    && typeof choice.key === "string"
    && choice.key
    && (choice.verify === undefined || (choice.verify && typeof choice.verify === "object"))
    ? choice
    : undefined;
}

interface ManualPortfolioPositionWorkflowOptions {
  preferredPortfolioId?: string | null;
  ticker: TickerRecord | null;
  /** The ticker's quote currency, when one is loaded: a corn future quotes in US cents (USX). */
  quoteCurrency?: string | null;
  pendingLabel: string;
  positionOptional?: boolean;
  defaultAvgCost?: number | null;
  hidePortfolioFieldWhenSingleOption?: boolean;
  /** Refuse a preferred id that no longer names a manual portfolio instead of choosing another one. */
  requirePreferredPortfolio?: boolean;
}

/**
 * What the Purchase Date and Cost FX fields start from for a holding: its date (several lots, their
 * earliest) and the rate its cost was bought at into the portfolio's currency (several, weighted by cost).
 */
export function positionCostTermsPrefill(position: TickerPosition | null | undefined, portfolioCurrency: string): { dateAcquired: string; costFx: string } {
  const rate = position?.costFxRate;
  const shown = typeof rate === "number" && Number.isFinite(rate) && rate > 0 && position?.costFxCurrency?.trim().toUpperCase() === portfolioCurrency;
  // A cross rate carries float noise (0.012625500000000001): shown to ten digits, kept exact when left as it opened.
  return { dateAcquired: position?.dateAcquired ?? "", costFx: shown ? String(Number(rate.toPrecision(10))) : "" };
}

/** Several lots become one position on save: say so, and what the fields hold. */
function lotsReplacementHint(prefill: ManualPortfolioPositionPrefill, portfolioName: string): string | undefined {
  if (prefill.lotCount < 2) return undefined;
  const params = { count: prefill.lotCount, portfolio: portfolioName };
  if (prefill.position && prefill.costFxConflict) {
    return tf("Totals of your {count} lots in \"{portfolio}\", bought at FX rates one position cannot keep: give its Cost FX or Purchase Date. Saving replaces them with one position.", params);
  }
  if (prefill.position) {
    return tf("Totals of your {count} lots in \"{portfolio}\". Saving replaces them with one position, dated by the earliest.", params);
  }
  return prefill.currencies
    ? tf("{count} lots in \"{portfolio}\" are in different currencies ({currencies}), so none is filled in. Saving replaces them with one position.", {
      ...params,
      currencies: prefill.currencies.map((currency) => currency || "none").join(", "),
    })
    : tf("{count} lots in \"{portfolio}\" cannot be totalled, so none is filled in. Saving replaces them with one position.", params);
}

function buildManualPortfolioPositionWorkflow(
  config: AppConfig,
  options: ManualPortfolioPositionWorkflowOptions,
): SetPortfolioPositionWorkflowState | null {
  const manualPortfolios = config.portfolios.filter(isManualPortfolio);
  if (manualPortfolios.length === 0) return null;

  const preferredPortfolioId = options.preferredPortfolioId?.trim();
  const preferredPortfolio = preferredPortfolioId
    ? manualPortfolios.find((portfolio) => portfolio.id === preferredPortfolioId)
      ?? (options.requirePreferredPortfolio ? undefined : manualPortfolios[0])
    : manualPortfolios[0];
  if (!preferredPortfolio) return null;
  const prefill = options.ticker ? getManualPortfolioPositionPrefill(options.ticker, preferredPortfolio.id) : null;
  const preferredPosition = prefill?.position ?? null;
  // Lots with nothing to total start blank, not at the default cost.
  const hasUntotalledLots = (prefill?.lotCount ?? 0) > 1 && !preferredPosition;
  const lotsHint = prefill ? lotsReplacementHint(prefill, preferredPortfolio.name) : undefined;
  const showPortfolioField = !options.hidePortfolioFieldWhenSingleOption || manualPortfolios.length > 1;
  // A future's cost is typed as it is quoted, which for corn is cents: what a blank currency then saves.
  const contractCurrency = options.ticker && isFuturesTicker(options.ticker)
    && options.quoteCurrency?.trim().toUpperCase() === US_CENTS ? US_CENTS : undefined;
  // What a blank currency saves, and the currency the portfolio values it in: the rate's units.
  const blankCurrency = options.ticker
    ? resolveManualPositionCurrency(undefined, options.ticker, preferredPortfolio, config.baseCurrency, contractCurrency)
    : undefined;
  const portfolioCurrency = resolvePortfolioTotalsCurrency(preferredPortfolio, config.baseCurrency);
  const heldCurrency = (preferredPosition ? futuresLotCurrency(preferredPosition, contractCurrency) : undefined) ?? blankCurrency;
  const costTerms = positionCostTermsPrefill(preferredPosition, portfolioCurrency);

  const fields: CommandBarWorkflowField[] = [
    ...(showPortfolioField ? [{
      id: "portfolioId",
      label: "Portfolio",
      type: "select" as const,
      options: manualPortfolios.map((portfolio) => ({
        label: collectionDisplayName(portfolio, config),
        value: portfolio.id,
        description: portfolio.currency,
      })),
      required: true,
    }] : []),
    {
      id: "ticker",
      label: "Ticker",
      type: "text",
      placeholder: "AAPL",
      required: true,
    },
    {
      id: "shares",
      // A future or listed option is held in contracts.
      label: positionQuantityLabel(options.ticker),
      type: "number",
      allowNegative: true,
      placeholder: "10",
      description: lotsHint ?? t("Negative for a short."),
      required: !options.positionOptional,
    },
    {
      id: "avgCost",
      label: "Avg Cost",
      type: "number",
      placeholder: "180",
      required: !options.positionOptional,
    },
    {
      id: "currency",
      label: "Currency",
      type: "text",
      // What a blank field saves: the ticker's own currency before the
      // portfolio's. Without a ticker yet there is nothing true to show.
      placeholder: blankCurrency,
      required: false,
    },
    {
      id: "dateAcquired",
      label: "Purchase Date",
      type: "text",
      placeholder: DATE_FIELD_EXAMPLES,
      required: false,
    },
    {
      id: "costFx",
      label: "Cost FX",
      type: "number",
      // What a blank field saves, as `position set` without --cost-fx does.
      placeholder: t("The purchase date's close, else today's rate"),
      // The rate's units, in context: the portfolio's currency per unit of the holding's.
      description: heldCurrency && sameCurrency(heldCurrency, portfolioCurrency)
        ? t("Only for a holding in another currency than the portfolio's.")
        : heldCurrency
          ? tf("{portfolio} per {holding} when bought.", { portfolio: portfolioCurrency, holding: heldCurrency })
          : tf("{portfolio} per unit of the holding's currency when bought.", { portfolio: portfolioCurrency }),
      required: false,
    },
  ];

  const values: Record<string, CommandBarFieldValue> = {
    portfolioId: preferredPortfolio.id,
    ticker: options.ticker?.metadata.ticker ?? "",
    shares: preferredPosition ? String(preferredPosition.shares) : "",
    avgCost: preferredPosition
      ? Number.isFinite(preferredPosition.avgCost) ? String(preferredPosition.avgCost) : ""
      : Number.isFinite(options.defaultAvgCost) && !hasUntotalledLots
        ? String(options.defaultAvgCost)
        : "",
    // A corn lot saved before contract sizes, in dollars, is read in cents: saving the form unchanged keeps it so.
    currency: (preferredPosition ? futuresLotCurrency(preferredPosition, contractCurrency) : undefined) ?? "",
    dateAcquired: costTerms.dateAcquired,
    costFx: costTerms.costFx,
  };

  return {
    fields,
    values,
    pendingLabel: options.pendingLabel,
    listingKey: options.ticker?.metadata.ticker ?? null,
  };
}

export function buildSetPortfolioPositionWorkflow(
  config: AppConfig,
  options: {
    activeCollectionId: string | null;
    activeTicker: TickerRecord | null;
    activeQuoteCurrency?: string | null;
  },
): SetPortfolioPositionWorkflowState | null {
  return buildManualPortfolioPositionWorkflow(config, {
    preferredPortfolioId: options.activeCollectionId,
    ticker: options.activeTicker,
    quoteCurrency: options.activeQuoteCurrency,
    pendingLabel: "Saving position…",
  });
}

export function buildAddToPortfolioWorkflow(
  config: AppConfig,
  options: {
    preferredPortfolioId?: string | null;
    ticker: TickerRecord | null;
    quoteCurrency?: string | null;
    defaultAvgCost?: number | null;
  },
): SetPortfolioPositionWorkflowState | null {
  return buildManualPortfolioPositionWorkflow(config, {
    preferredPortfolioId: options.preferredPortfolioId,
    ticker: options.ticker,
    quoteCurrency: options.quoteCurrency,
    pendingLabel: "Adding to portfolio…",
    positionOptional: true,
    defaultAvgCost: options.defaultAvgCost,
    hidePortfolioFieldWhenSingleOption: true,
    requirePreferredPortfolio: true,
  });
}
