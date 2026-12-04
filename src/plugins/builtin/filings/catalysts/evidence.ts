import type { CatalystResponse } from "../../../../api-client/catalysts";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../../utils/guards";
import { fetchCatalystDetail, fetchCatalysts, validateCatalysts } from "./client";
import { catalystOpeningKind, catalystKindTypes, createCatalystKindLoader, isCatalystKind } from "./kinds";
import { catalystQuery } from "./model";

interface CatalystEvidence {
  kind: "catalysts"; version: 1; complete: boolean; plottedValueCount: number;
  payload: CatalystResponse; tab: string; openId: string | null; rowIds: string[];
}
export function useCatalystEvidence(payload: CatalystResponse | null, tab: string, openId: string | null, rowIds: string[]) {
  useChartDataEvidence("catalysts", "Rendered catalyst events", () => ({ complete: !!payload, plottedValueCount: rowIds.length, payload, tab, openId, rowIds }));
}
function screenshotEvidence(paneId: string): PaneScreenshotEvidenceHook<CatalystEvidence> {
  return {
    paneId, kind: "catalysts", label: "catalyst events",
    async prepare({ resolved }) {
      const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
      const litigation = paneId === "litigation";
      const query = catalystQuery(resolved.options, symbol, litigation);
      // The calendar shows one kind at a time, opening on the one the pane would.
      const calendar = !litigation && !query.changed;
      const probe = calendar && !query.type && !isCatalystKind(resolved.options.kind) ? (await fetchCatalysts({ ...query, limit: 100 })).events : null;
      const kind = calendar ? catalystOpeningKind(query.type, resolved.options.kind, probe) : null;
      const readKind = kind ? createCatalystKindLoader(query.type ? [query.type] : catalystKindTypes(kind),
        async (type, offset) => ({ payload: await fetchCatalysts({ ...query, type, limit: 100, offset }), stale: false, refreshError: null }), query) : null;
      const payload = readKind ? (await readKind({ offset: 0, force: false, signal: new AbortController().signal })).payload : await fetchCatalysts({ ...query, limit: 100 });
      const openId = typeof resolved.options.event === "string" ? resolved.options.event : null;
      const detail = openId ? await fetchCatalystDetail(openId) : null;
      if (detail && !payload.events.some((event) => event.id === openId)) payload.events = [detail.event, ...payload.events];
      return { settings: { catalystSnapshot: payload, filters: resolved.options, ...(kind ? { kind } : {}), ...(openId && detail ? { open: openId, catalystDetails: { [openId]: detail } } : {}) },
        financials: emptyTickerFinancials([symbol]) };
    },
    read(value) {
      const env = readRowEvidenceEnvelope(value, "catalysts");
      if (!env || !isRecord(env.payload)) return null;
      return tryEvidence(() => {
        const payload = validateCatalysts(env.payload as unknown as CatalystResponse);
        return env.rowIds.every((id) => payload.events.some((event) => event.id === id)) ? env as unknown as CatalystEvidence : null;
      });
    },
    mismatches(evidence, { resolved, payload }) {
      const snapshot = capturedPaneSettings(payload)?.catalystSnapshot;
      return [JSON.stringify(evidence.payload) !== JSON.stringify(snapshot) ? "Catalyst rows differ from captured source records" : null,
        evidence.tab !== (resolved.options.tab ?? "calendar") ? "Catalyst tab does not match" : null].filter((message): message is string => !!message);
    },
    unavailable: (evidence) => (evidence?.complete ? [] : ["catalyst events"]),
    symbols: capturedSymbols,
  };
}
export const catalystsScreenshotEvidence = screenshotEvidence("catalysts");
export const litigationScreenshotEvidence = screenshotEvidence("litigation");
