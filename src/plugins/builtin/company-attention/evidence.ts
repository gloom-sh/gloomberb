import type { PaneScreenshotEvidenceHook } from "../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../utils/guards";
import { fetchAppRank, fetchAttention, fetchBuilding, fetchMoves, fetchSignals, validateAttention, type AttentionPayload } from "./client";
import { isBuildingFilter } from "./building-model";
import { isMovesFilter } from "./moves-model";
import { isSignalGroup, isSignalsFilter } from "./signals-model";
import type { AttentionKind } from "./model";
import type { AppChart, AppRankPayload } from "../../../api-client/app-attention";

interface AttentionEvidence {
  kind: AttentionKind; version: 1; complete: boolean; plottedValueCount: number;
  payload: AttentionPayload | AppRankPayload; tab: string; rowIds: string[];
}
export function useAttentionEvidence(kind: AttentionKind, payload: AttentionPayload | null, tab: string, rowIds: string[]) {
  useChartDataEvidence(kind, `Rendered ${kind} observations`, () => ({ complete: !!payload, plottedValueCount: rowIds.length, payload, tab, rowIds }));
}
export function attentionScreenshotEvidence(kind: AttentionKind): PaneScreenshotEvidenceHook<AttentionEvidence> {
  return {
    paneId: kind, kind, label: kind,
    async prepare({ resolved }) {
      if (kind === "apps" && typeof resolved.options.appId === "string" && resolved.options.appId) {
        const payload = await fetchAppRank({ store: resolved.options.store === "google-play" ? "google-play" : "app-store", appId: resolved.options.appId, name: resolved.options.appId, country: String(resolved.options.country || "US"), chart: (resolved.options.chart || "free") as AppChart }, Number(resolved.options.days) || 90);
        return { settings: { appRankSnapshot: payload, appRankName: payload.rankHistory[0]?.name ?? payload.appId }, financials: [] };
      }
      const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
      const payload = await fetchAttention(kind, symbol, { country: typeof resolved.options.country === "string" ? resolved.options.country : undefined, chart: resolved.options.chart as "free" | "paid" | undefined, days: Number(resolved.options.days) || 90 });
      const moves = kind === "hiring" && resolved.options.tab === "moves"
        ? await fetchMoves(symbol, { filter: typeof resolved.options.moves === "string" && isMovesFilter(resolved.options.moves) ? resolved.options.moves : "moves" }) : null;
      const group = kind === "hiring" && typeof resolved.options.tab === "string" && isSignalGroup(resolved.options.tab) ? resolved.options.tab : null;
      const signalsKind = typeof resolved.options.kind === "string" ? resolved.options.kind : "all";
      const signals = group ? await fetchSignals(group, symbol, { filter: isSignalsFilter(group, signalsKind) ? signalsKind : "all" }) : null;
      const dimension = typeof resolved.options.dimension === "string" && isBuildingFilter(resolved.options.dimension) ? resolved.options.dimension : "all";
      const building = kind === "hiring" && resolved.options.tab === "building" ? await fetchBuilding(symbol, { filter: dimension }) : null;
      return { settings: { attentionSnapshot: payload, ...(moves ? { movesSnapshot: moves } : {}), ...(group && signals ? { [`${group}Snapshot`]: signals } : {}), ...(building ? { buildingSnapshot: building } : {}) }, financials: emptyTickerFinancials([symbol]) };
    },
    read(value) {
      const env = readRowEvidenceEnvelope(value, kind);
      if (!env || !isRecord(env.payload) || !["table", "chart", "mix", "peers", "evidence", ...(kind === "hiring" ? ["moves", "expansion", "anomalies", "building"] : [])].includes(String(env.tab))) return null;
      const payload = env.payload;
      return tryEvidence(() => {
        if (!(kind === "apps" && Array.isArray(payload.rankHistory))) validateAttention(kind, payload as unknown as AttentionPayload);
        return env as unknown as AttentionEvidence;
      });
    },
    mismatches(evidence, { resolved, payload }) {
      const settings = capturedPaneSettings(payload);
      const snapshot = settings?.appRankSnapshot ?? settings?.attentionSnapshot;
      return [...(JSON.stringify(snapshot) !== JSON.stringify(evidence.payload) ? ["Rendered observations differ from the captured evidence."] : []), ...(evidence.tab !== (resolved.options.tab ?? "table") ? ["Rendered tab differs from the requested tab."] : [])];
    },
    unavailable: (evidence) => (evidence?.complete ? [] : [`${kind} observations`]),
    symbols: capturedSymbols,
  };
}
