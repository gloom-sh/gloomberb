import type { ExposurePayload } from "../../../../api-client/exposure";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../../utils/guards";
import { validateExposure } from "./client";
import { pathRows, portfolioRows, tableRows } from "./model";
import { driverRows } from "./drivers";

interface ExposureCapture { kind: "exposure"; version: 1; complete: boolean; plottedValueCount: number; payload: ExposurePayload; tab: string; view: string; rowIds: string[]; }
export function useExposureEvidence(payload: ExposurePayload | null, tab: string, view: string, rowIds: string[]) {
  useChartDataEvidence("exposure", "Rendered exposure analysis", () => ({ complete: !!payload, payload, tab, view, rowIds, plottedValueCount: rowIds.length }));
}
export const exposureScreenshotEvidence: PaneScreenshotEvidenceHook<ExposureCapture> = {
  paneId: "exposure", kind: "exposure", label: "exposure",
  async prepare({ loadModel }) {
    const result = (await loadModel()).result;
    if (!("metadata" in result) || !isRecord(result.metadata)) throw new Error("Exposure screenshot needs its analyzed payload.");
    const payload = validateExposure(result.metadata.payload as ExposurePayload);
    return { settings: { exposureSnapshot: payload }, financials: emptyTickerFinancials(payload.holdings.map((h) => h.symbol)) };
  },
  read(metadata) {
    const env = readRowEvidenceEnvelope(metadata, "exposure");
    if (!env || !["table", "drivers", "paths", "portfolio"].includes(String(env.tab))) return null;
    return tryEvidence(() => {
      const payload = validateExposure(env.payload as ExposurePayload);
      const rows = env.tab === "drivers" ? driverRows(payload) : env.tab === "paths" ? pathRows(payload) : env.tab === "portfolio" ? portfolioRows(payload, String(env.view)) : tableRows(payload);
      return env.rowIds.length === rows.length && env.rowIds.every((id) => rows.some((r) => r.id === id)) ? env as unknown as ExposureCapture : null;
    });
  },
  mismatches(evidence, { resolved, payload }) {
    const snapshot = capturedPaneSettings(payload)?.exposureSnapshot;
    return [...(JSON.stringify(evidence.payload) !== JSON.stringify(snapshot) ? ["Exposure output differs from the captured analysis"] : []),
      ...(evidence.tab !== (resolved.options.tab ?? "table") ? ["Exposure tab does not match"] : []),
      ...(evidence.view !== (resolved.options.view ?? "stress") ? ["Exposure concentration view does not match"] : [])];
  },
  unavailable: (evidence) => (evidence?.complete ? [] : ["exposure analysis"]),
  symbols: capturedSymbols,
};
