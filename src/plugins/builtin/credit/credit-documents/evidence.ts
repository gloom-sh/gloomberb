import type { CreditDocumentsPayload, CreditInstrument, CreditScreenPayload } from "../../../../api-client/credit-documents";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { fetchCreditDocuments, fetchCreditInstrument, fetchCreditScreen, validateCreditDocuments, validateCreditInstrument, validateCreditScreen } from "./client";
import { CREDIT_TABS, screenRowId } from "./model";

interface CreditEvidence {
  kind: "credit-documents"; version: 1; complete: boolean; plottedValueCount: number;
  payload: CreditDocumentsPayload; screen: CreditScreenPayload | null; instrument: CreditInstrument | null;
  tab: string; view: string; rowIds: string[]; instrumentId: string | null; factId: string | null;
}
export function useCreditEvidence(payload: CreditDocumentsPayload | null, screen: CreditScreenPayload | null, instrument: CreditInstrument | null, tab: string, view: string, rowIds: string[], instrumentId: string | null, factId: string | null) {
  useChartDataEvidence("credit-documents", "Rendered credit-document evidence", () => ({
    complete: !!payload && (tab !== "screen" || !!screen),
    plottedValueCount: rowIds.length, payload, screen, instrument, tab, view, rowIds, instrumentId, factId,
  }));
}
export const creditScreenshotEvidence: PaneScreenshotEvidenceHook<CreditEvidence> = {
  paneId: "credit-documents", kind: "credit-documents", label: "credit documents",
  async prepare({ resolved }) {
    const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
    if (!symbol) throw new Error("A credit-document screenshot requires an issuer ticker");
    const payload = await fetchCreditDocuments(symbol);
    const screen = resolved.options.tab === "screen" ? await fetchCreditScreen({ headroomBelow: Number(resolved.options.headroom ?? 20), springingWithinMonths: Number(resolved.options.months ?? 12), limit: 100 }) : null;
    const instrument = resolved.options.instrument ? await fetchCreditInstrument(symbol, String(resolved.options.instrument)) : null;
    return { settings: { creditSnapshot: payload, creditScreenSnapshot: screen, creditInstrumentSnapshot: instrument }, financials: emptyTickerFinancials([symbol]) };
  },
  read(value) {
    const env = readRowEvidenceEnvelope(value, "credit-documents");
    if (!env || !CREDIT_TABS.some((tab) => tab.value === env.tab) || !["terms", "history"].includes(String(env.view))) return null;
    return tryEvidence(() => {
      const payload = validateCreditDocuments(env.payload as CreditDocumentsPayload);
      if (env.screen) validateCreditScreen(env.screen as CreditScreenPayload);
      if (env.instrument) validateCreditInstrument(env.instrument as CreditInstrument);
      const screen = env.screen as CreditScreenPayload | null;
      const eligible = new Set(env.tab === "capital" ? payload.instruments.map((row) => row.id) : env.tab === "covenants" ? payload.covenants.map((row) => row.id) : env.tab === "screen" ? (screen?.rows ?? []).map(screenRowId) : payload.maturities.flatMap((row) => row.instruments.map((instrument) => `${row.year}:${instrument.id}`)));
      if (new Set(env.rowIds).size !== env.rowIds.length || env.rowIds.some((id) => !eligible.has(id))) return null;
      return env as unknown as CreditEvidence;
    });
  },
  mismatches(evidence, { resolved, payload }) {
    const settings = capturedPaneSettings(payload);
    const mismatches: string[] = [];
    if (JSON.stringify(evidence.payload) !== JSON.stringify(settings?.creditSnapshot)) mismatches.push("Credit documents differ from captured filing evidence");
    if (evidence.tab === "screen" && JSON.stringify(evidence.screen) !== JSON.stringify(settings?.creditScreenSnapshot)) mismatches.push("Credit screen differs from captured results");
    if (resolved.options.instrument && JSON.stringify(evidence.instrument) !== JSON.stringify(settings?.creditInstrumentSnapshot)) mismatches.push("Instrument history differs from captured revisions");
    if (evidence.tab !== (resolved.options.tab ?? "capital")) mismatches.push("Credit-document tab does not match");
    if (resolved.options.instrument && evidence.instrumentId !== resolved.options.instrument) mismatches.push("Requested credit instrument is not open");
    if (resolved.options.fact && evidence.factId !== resolved.options.fact) mismatches.push("Requested credit evidence is not open");
    if (evidence.view !== (resolved.options.view ?? "terms")) mismatches.push("Credit-document evidence view does not match");
    return mismatches;
  },
  unavailable: (evidence) => (evidence?.complete ? [] : ["credit documents"]),
  symbols: capturedSymbols,
};
