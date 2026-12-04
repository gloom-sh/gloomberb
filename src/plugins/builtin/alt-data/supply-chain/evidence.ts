import type { SupplyChainPayload, SupplyTierFilter } from "../../../../api-client/supply-chain";
import type { GraphPayload } from "../../../../api-client/supply-chain-graph";
import type { PaneScreenshotEvidenceHook } from "../../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, capturedSymbols, emptyTickerFinancials, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../../utils/guards";
import { fetchSupplyChain, validateSupplyChain } from "./client";
import { directoryRows } from "./directories";
import { earlierRows, openingSupplyView } from "./model";
import { isUnconfirmed, matchesSupplyOptions, supplyOptions } from "./trust";
import { fetchSupplyGraph, graphOptions, supplyCutoff, validateGraph } from "./graph-client";

type SupplyTab = "table" | "directories" | "flow" | "graph" | "path";
interface SupplyEvidence {
  kind: "supply-chain";
  version: 1;
  complete: boolean;
  plottedValueCount: number;
  payload: SupplyChainPayload | GraphPayload;
  tab: SupplyTab;
  view?: string;
  rowIds: string[];
  evidenceOpen?: boolean;
  evidenceId?: string | null;
  tiers?: SupplyTierFilter[];
}
const graphTab = (tab: unknown) => tab === "graph" || tab === "path";
function requireGraphScreenshotCutoff(payload: GraphPayload, cutoff: string): void {
  if (payload.options.asOf !== cutoff) {
    throw new Error(`Supply chain graph did not return the requested filing cutoff ${cutoff}; no historical screenshot was captured.`);
  }
}
export function useSupplyEvidence(payload: SupplyChainPayload | null, tab: string, view: string, rowIds: string[], evidenceId: string | null = null, tiers: SupplyTierFilter[] = supplyOptions().tiers) {
  useChartDataEvidence("supply-chain", "Rendered supply chain disclosures", () => ({
    complete: !!payload, plottedValueCount: rowIds.length, payload, tab, view, rowIds, evidenceOpen: !!evidenceId, evidenceId, tiers,
  }), !graphTab(tab));
}
export const supplyScreenshotEvidence: PaneScreenshotEvidenceHook<SupplyEvidence> = {
  paneId: "supply-chain", kind: "supply-chain", label: "supply chain",
  async prepare({ resolved, settings }) {
    const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
    if (!symbol) throw new Error("A supply chain screenshot requires a ticker");
    const asOf = supplyCutoff(resolved.options, settings.asOf);
    const cutoffSettings = asOf ? { asOf } : {};
    // A filing pane needs an identity, never fabricated prices or unrelated market requests.
    if (graphTab(resolved.options.tab)) {
      const target = String(resolved.options.to ?? "").trim();
      if (resolved.options.tab === "path" && !target) throw new Error("Path requires a target company: --to TICKER");
      const payload = await fetchSupplyGraph(symbol, graphOptions({ ...resolved.options, ...cutoffSettings }), target);
      if (asOf) requireGraphScreenshotCutoff(payload, asOf);
      return { settings: { ...cutoffSettings, graphSnapshot: payload }, financials: emptyTickerFinancials([payload.symbol]) };
    }
    const payload = await fetchSupplyChain(symbol, undefined, { ...supplyOptions(resolved.options.tiers), asOf });
    return { settings: { ...cutoffSettings, supplySnapshot: payload }, financials: emptyTickerFinancials([payload.symbol]) };
  },
  read(value) {
    const env = readRowEvidenceEnvelope(value, "supply-chain");
    if (!env || !isRecord(env.payload) || !["table", "directories", "flow", "graph", "path"].includes(String(env.tab))
      || (env.evidenceOpen !== undefined && typeof env.evidenceOpen !== "boolean")
      || new Set(env.rowIds).size !== env.rowIds.length) return null;
    return tryEvidence(() => {
      if (graphTab(env.tab)) {
        const payload = validateGraph(env.payload as unknown as GraphPayload);
        const eligible = new Set((env.tab === "graph" ? payload.links : payload.paths).map((row) => row.id));
        if (env.rowIds.some((id) => !eligible.has(id))) return null;
        const paths = [...payload.paths, ...[...payload.upstream, ...payload.downstream, ...payload.related].flatMap((row) => [row.bestPath, row.shortestPath])];
        if (env.evidenceOpen && !paths.some((path) => path.id === env.evidenceId)) return null;
        return { ...env, payload } as unknown as SupplyEvidence;
      }
      if (!["says", "names"].includes(String(env.view))) return null;
      const payload = validateSupplyChain(env.payload as unknown as SupplyChainPayload);
      if (env.tab === "directories") {
        const ids = payload.directories?.flatMap(directoryRows).map((row) => row.id);
        if (!ids?.length || JSON.stringify(ids) !== JSON.stringify(env.rowIds) || env.evidenceOpen) return null;
        return { ...env, payload } as unknown as SupplyEvidence;
      }
      const options = supplyOptions(env.tiers as SupplyTierFilter[] | undefined);
      const view = env.view as "says" | "names";
      const eligible = (env.tab === "flow" ? [...payload.says, ...payload.names].filter((row) => !isUnconfirmed(row)) : [...payload[view], ...earlierRows(payload, view)])
        .filter((row) => matchesSupplyOptions(row, options));
      if (env.rowIds.some((id) => !eligible.some((row) => row.id === id))) return null;
      if ((env.evidenceOpen || env.evidenceId != null) && !eligible.some((row) => row.id === env.evidenceId)) return null;
      return { ...env, payload } as unknown as SupplyEvidence;
    });
  },
  mismatches(evidence, { resolved, payload }) {
    const settings = capturedPaneSettings(payload);
    const snapshot = settings?.[graphTab(evidence.tab) ? "graphSnapshot" : "supplySnapshot"];
    const mismatches: string[] = [];
    const cutoff = supplyCutoff(resolved.options, resolved.instance.settings?.asOf);
    if (cutoff) {
      try {
        if (graphTab(evidence.tab)) {
          const graph = evidence.payload as GraphPayload;
          requireGraphScreenshotCutoff(graph, cutoff);
          validateGraph(graph, cutoff);
        } else validateSupplyChain(evidence.payload as SupplyChainPayload, cutoff);
      } catch { mismatches.push("Supply chain disclosures do not match the requested filing cutoff"); }
    }
    if (JSON.stringify(evidence.payload) !== JSON.stringify(snapshot)) mismatches.push("Supply chain disclosures differ from the captured filing data");
    if (resolved.options.evidence === true && (!evidence.evidenceOpen || !evidence.evidenceId)) mismatches.push("Supply chain evidence detail was not opened");
    const expected = resolved.options.tab ?? "table";
    const autoDirectory = expected === "table" && evidence.tab === "directories" && !(evidence.payload as SupplyChainPayload).totalRows;
    if (!autoDirectory && evidence.tab !== expected) mismatches.push("Supply chain tab does not match");
    if (!graphTab(evidence.tab)) {
      const view = resolved.options.view ?? openingSupplyView(evidence.payload as SupplyChainPayload, supplyOptions(resolved.options.tiers));
      if (evidence.view !== view) mismatches.push("Supply chain direction does not match");
      if (JSON.stringify(evidence.tiers) !== JSON.stringify(supplyOptions(resolved.options.tiers).tiers)) mismatches.push("Supply chain evidence tiers do not match");
    }
    return mismatches;
  },
  unavailable: (evidence) => (evidence?.complete ? [] : ["supply chain disclosures"]),
  symbols: capturedSymbols,
};
