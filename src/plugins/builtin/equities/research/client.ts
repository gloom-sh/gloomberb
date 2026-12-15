import { isNoDataAnswer } from "../../../../sources/provider-errors";
import { hasAnalystResearchValue } from "../../../../sources/provider-router/financials";
import type { DataProvider, MarketDataRequestContext } from "../../../../types/data-provider";
import type { AnalystResearchData, CorporateActionsData } from "../../../../types/financials";
import { displayTickerKey, isUsEquityExchange, typedExchangeCode } from "../../../../utils/exchanges";

/** The listing's analyst research. */
export async function loadAnalystResearch(
  provider: DataProvider,
  symbol: string,
  exchange = "",
  context?: MarketDataRequestContext,
): Promise<AnalystResearchData> {
  if (!provider.getAnalystResearch) throw new Error("Analyst data unavailable");
  try {
    return await provider.getAnalystResearch(symbol, exchange, context);
  } catch (error) {
    if (!isNoDataAnswer(error)) throw error;
    return { symbol, recommendations: [], ratings: [], earningsEstimates: [], revenueEstimates: [] };
  }
}

/** The listing's corporate actions; a clean NO_DATA answer means none are on record. */
export async function loadCorporateActions(
  provider: DataProvider,
  symbol: string,
  exchange = "",
  context?: MarketDataRequestContext,
): Promise<CorporateActionsData> {
  if (!provider.getCorporateActions) throw new Error("Corporate actions source unavailable");
  try {
    return await provider.getCorporateActions(symbol, exchange, context);
  } catch (error) {
    if (!isNoDataAnswer(error)) throw error;
    return {
      symbol,
      exchange,
      dividends: [],
      splits: [],
      earnings: [],
      coverage: { dividends: "available", splits: "available", earnings: "available" },
    };
  }
}

/** Whether any analyst covers the listing: a target, a rating mix, an action or an estimate. */
export function hasAnalystCoverage(data: AnalystResearchData | null | undefined): boolean {
  return !!data && hasAnalystResearchValue(data);
}

/** What a pane or a report says for a listing no analyst covers. */
export function noAnalystCoverageText(symbol: string): string {
  return `No analyst coverage for ${displayTickerKey(symbol)}.`;
}

/**
 * Why a covered listing lists no analyst actions. The source keeps each
 * listing's whole history of upgrades, downgrades and target changes, for
 * North American listings: one abroad (VOW3:XETRA, SAP:XETRA, HSBA:LSE) has
 * its targets and rating mix but none of them.
 */
export function noAnalystActionsText(symbol: string, exchange = ""): string {
  const venue = typedExchangeCode(symbol) || exchange;
  const shown = displayTickerKey(symbol);
  return venue && !isUsEquityExchange(venue)
    ? `No upgrades, downgrades or target changes for ${shown}: the source lists them mainly for North American listings.`
    : `No upgrades, downgrades or target changes on record for ${shown}.`;
}
