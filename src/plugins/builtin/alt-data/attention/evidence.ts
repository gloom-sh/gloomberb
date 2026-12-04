import type { AttentionPayload } from "../../../../api-client/attention";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { readCompleteEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../../utils/guards";
import { validateAttention } from "./client";
import { attentionTab, attentionWindow } from "./model";

interface AttentionEvidence {
  kind: "attention"; version: 1; complete: boolean; plottedValueCount: number;
  payload: AttentionPayload; tab: string; selectedSymbol: string;
}
export function useAttentionEvidence(payload: AttentionPayload | null, tab: string, selectedSymbol: string, plottedValueCount: number) {
  useChartDataEvidence("attention", "Rendered research attention", () => ({ complete: !!payload, plottedValueCount, payload, tab, selectedSymbol }));
}
export const attentionScreenshotEvidence: PaneScreenshotEvidenceHook<AttentionEvidence> = {
  paneId: "attention", kind: "attention", label: "research attention",
  read(value) {
    const env = readCompleteEvidenceEnvelope(value, "attention");
    if (!env || !isRecord(env.payload) || attentionTab(env.tab) !== env.tab || typeof env.selectedSymbol !== "string") return null;
    return tryEvidence(() => { validateAttention(env.payload as unknown as AttentionPayload); return env as unknown as AttentionEvidence; });
  },
  mismatches(evidence, { resolved }) {
    return [evidence.payload.window !== attentionWindow(resolved.options.window) ? "Attention window does not match" : null,
      evidence.tab !== attentionTab(resolved.options.tab) ? "Attention tab does not match" : null].filter((value): value is string => !!value);
  },
  unavailable: (evidence) => (evidence?.complete ? [] : ["research attention"]),
  symbols: () => [],
};
