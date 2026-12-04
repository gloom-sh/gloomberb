import type { AwardFilter, AwardsPayload } from "../../../api-client/awards";
import type { PaneScreenshotEvidenceHook } from "../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readCompleteEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../utils/guards";
import { fetchAwards, validateAwards } from "./client";
import { awardTab, type AwardTab } from "./model";

interface AwardsEvidence { kind: "government-awards"; version: 1; complete: boolean; plottedValueCount: number; payload: AwardsPayload; tab: AwardTab }
export function useAwardsEvidence(payload: AwardsPayload | undefined, tab: AwardTab, plottedValueCount: number) {
  useChartDataEvidence("government-awards", "Rendered government awards", () => ({ complete: !!payload, plottedValueCount, payload, tab }));
}
export const awardsScreenshotEvidence: PaneScreenshotEvidenceHook<AwardsEvidence> = {
  paneId: "awards", kind: "government-awards", label: "government awards",
  async prepare({ resolved }) {
    const ticker = (resolved.createOptions?.symbol ?? resolved.createOptions?.arg)?.trim().toUpperCase();
    const query: AwardFilter = { ticker: ticker || undefined, awardType: (resolved.options.type as AwardFilter["awardType"]) ?? "prime", limit: 100 };
    for (const key of ["jurisdiction", "currency", "source", "agency", "sector", "parentId", "from", "to", "query"] as const) {
      if (resolved.options[key]) query[key] = String(resolved.options[key]);
    }
    return { settings: { awardsSnapshot: await fetchAwards(query) }, financials: emptyTickerFinancials([ticker]) };
  },
  read(value) {
    const env = readCompleteEvidenceEnvelope(value, "government-awards");
    if (!env || awardTab(env.tab) !== env.tab || !isRecord(env.payload)) return null;
    return tryEvidence(() => { validateAwards(env.payload as unknown as AwardsPayload); return env as unknown as AwardsEvidence; });
  },
  mismatches(evidence, { resolved, payload }) {
    const snapshot = capturedPaneSettings(payload)?.awardsSnapshot;
    return [...(JSON.stringify(evidence.payload) !== JSON.stringify(snapshot) ? ["Award records differ from the captured source data"] : []),
      ...(evidence.tab !== awardTab(resolved.options.tab) ? ["Award tab differs from the request"] : [])];
  },
  unavailable: (evidence) => (evidence?.complete ? [] : ["government awards"]),
  symbols: capturedSymbols,
};
