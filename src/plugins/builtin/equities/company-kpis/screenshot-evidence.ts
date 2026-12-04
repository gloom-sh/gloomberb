import { apiClient } from "../../../../api-client";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { isRecord } from "../../../../utils/guards";
import { resolveIssuerListing } from "../../shared/headless-market-data";
import { companyQuery, fetchCompanyData, validateCompanyData, type CompanyDataset, type CompanyMode } from "./client";
import { allGuidance, allObservations } from "./model";
import { logFailure } from "../../../../utils/log-failure";

interface Evidence { kind: "company-disclosures"; version: 1; complete: boolean; plottedValueCount: number; payload: CompanyDataset; mode: CompanyMode; tab: string; rowIds: string[]; }
export function useCompanyEvidence(payload: CompanyDataset | null, mode: CompanyMode, tab: string, rowIds: string[]) {
  useChartDataEvidence("company-disclosures", "Rendered company disclosures", () => ({
    complete: !!payload, plottedValueCount: rowIds.length, payload, mode, tab, rowIds,
  }));
}
function screenshotEvidence(mode: CompanyMode): PaneScreenshotEvidenceHook<Evidence> {
  return {
    paneId: mode === "kpis" ? "company-kpis" : "company-guidance", kind: "company-disclosures", label: "company disclosures",
    async prepare({ resolved, context }) {
      const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
      if (!symbol) throw new Error("A company disclosure screenshot requires a ticker");
      // A bare symbol takes the saved listing's venue, as the pane does.
      const saved = parsePublicTickerKey(symbol).exchange ? null : await context.store.loadTicker(symbol).catch(logFailure("company-kpis.screenshot-evidence", "Load saved ticker for disclosure capture failed", null));
      const listing = await resolveIssuerListing(symbol, saved?.metadata.exchange, context.dataProvider);
      const payload = await fetchCompanyData(mode, symbol, companyQuery(resolved.options), apiClient, listing);
      // Keyed by the requested ticker: a listing abroad is answered under its bare symbol.
      return { settings: { companySnapshot: payload }, financials: emptyTickerFinancials([symbol.trim().toUpperCase()]) };
    },
    read(value) {
      const env = readRowEvidenceEnvelope(value, "company-disclosures");
      if (!env || env.mode !== mode || !isRecord(env.payload) || !["table", "chart", "history", "evidence"].includes(String(env.tab))) return null;
      return tryEvidence(() => {
        const payload = validateCompanyData(env.payload as unknown as CompanyDataset);
        const rows = "series" in payload ? allObservations(payload) : allGuidance(payload);
        return env.rowIds.every((id) => rows.some((row) => row.id === id)) ? env as unknown as Evidence : null;
      });
    },
    mismatches(evidence, { resolved, payload }) {
      const snapshot = capturedPaneSettings(payload)?.companySnapshot;
      const issues: string[] = [];
      if (JSON.stringify(evidence.payload) !== JSON.stringify(snapshot)) issues.push("Company disclosures differ from the captured source data");
      if (evidence.tab !== (resolved.options.tab ?? "table")) issues.push("Company disclosure tab does not match");
      return issues;
    },
    unavailable: (evidence) => (evidence?.complete ? [] : ["company disclosures"]),
    symbols: capturedSymbols,
  };
}
export const companyKpisScreenshotEvidence = screenshotEvidence("kpis");
export const companyGuidanceScreenshotEvidence = screenshotEvidence("guidance");
