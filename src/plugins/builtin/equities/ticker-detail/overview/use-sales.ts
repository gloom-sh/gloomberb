import { useCallback, useMemo } from "react";
import { apiClient } from "../../../../../api-client";
import { useAsyncResource } from "../../../../../react/async-resource";
import type { FinancialStatement } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { mayBeUsEquityOrFundTicker } from "../../../../../utils/sec";
import { safeExternalUrl } from "../../../../../utils/external-url";
import { useResearchCloudSession } from "../../../shared/research-cloud-session";
import { listingIdentity } from "../../../shared/ticker-request";
import { loadRevenueBreakdown } from "../../revenue-breakdown/client";
import { annualRevenueMove } from "./model";
import { salesGrowth } from "./sales-growth";

export function useSales(ticker: TickerRecord, statements: FinancialStatement[] | undefined) {
  const { symbol, exchange } = listingIdentity(ticker.metadata.ticker, ticker.metadata.exchange) ?? {};
  const { accessKey, hasProAccess } = useResearchCloudSession();
  const move = useMemo(() => statements && annualRevenueMove(statements), [statements]);
  const key = move && JSON.stringify(move);
  // A quote refresh can replace the statements array without changing either year.
  const breakdown = useCallback(async (force: boolean, signal: AbortSignal) => {
    if (!symbol || !move) return null;
    const product = (await loadRevenueBreakdown(symbol, "product", true, force, { exchange })).payload;
    if (signal.aborted || product.symbol !== symbol) return null;
    const growth = salesGrowth(move, product);
    if (growth || product.view !== "product" || !product.views.includes("segment")) return growth;
    const segment = (await loadRevenueBreakdown(symbol, "segment", true, force, { exchange })).payload;
    return segment.cik === product.cik && segment.symbol === symbol ? salesGrowth(move, segment) : null;
  }, [symbol, exchange, key, accessKey]);
  const enabled = !!move && !!symbol && mayBeUsEquityOrFundTicker(ticker);
  // Pro only: below it the service refuses the split of every company but its sample, whose lines cover no whole year.
  const { data: growth } = useAsyncResource(enabled && hasProAccess ? breakdown : null);

  const filing = useCallback(async (_force: boolean, signal: AbortSignal) => {
    if (!symbol || !move) return null;
    const { filings } = await apiClient.getCloudSecFilings({ ticker: symbol, exchange,
      forms: ["10-K", "20-F", "40-F"], limit: 6 }, { signal });
    const report = filings.find((item) => item.reportDate === move.to && /^(10-K|20-F|40-F)$/.test(item.form));
    const url = report && safeExternalUrl(report.primaryDocumentUrl || report.filingUrl);
    return report && url ? { url, form: report.form, accession: report.accessionNumber, cik: report.cik } : null;
  }, [symbol, exchange, move?.to]);
  const { data: source } = useAsyncResource(enabled ? filing : null);
  const sameIssuer = !growth || !source || Number(growth.cik) === Number(source.cik);
  return { move, growth: sameIssuer ? growth : null, source };
}
