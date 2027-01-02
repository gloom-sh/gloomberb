import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { apiClient } from "../../../../api-client";
import { useAsyncResource } from "../../../../react/async-resource";
import type { TickerResearchTabSummary } from "./research-groups";

export type CompanyCoverage = Partial<Record<"supply" | "revenue" | "kpis" | "guidance" | "hiring" | "contracts" | "apps", boolean>>;

const coverageKeys: Record<string, keyof CompanyCoverage> = {
  "supply-chain": "supply", revenue: "revenue", "company-kpis": "kpis", contracts: "contracts",
  "app-activity": "apps", "app-attention": "apps", "hiring-trend": "hiring", "hiring-momentum": "hiring",
  "company-guidance": "guidance", jobs: "hiring",
};

// Fetch just availability when opening the group. A direct view always
// remains reachable, even on listings outside the daily coverage snapshot.
export function useCompanyCoverage(symbol: string | null, tab: string) {
  const [requested, setRequested] = useState<string | null>(null);
  const needsCoverage = ["business", "people", "analysts", "analyst-research", "executives", "jobs"].includes(tab) || !!coverageKeys[tab];
  useEffect(() => {
    if (symbol && needsCoverage) setRequested(symbol);
  }, [symbol, needsCoverage]);
  const read = useCallback((_force: boolean, signal: AbortSignal) =>
    apiClient.requestJson<CompanyCoverage>(`/cloud/ticker-coverage/${encodeURIComponent(symbol!)}`, { signal }), [symbol]);
  return useAsyncResource(symbol && (needsCoverage || requested === symbol) ? read : null).data;
}

export function coveredResearchViews(views: TickerResearchTabSummary[], coverage: CompanyCoverage | null, direct: string) {
  return views.filter(({ id }) => {
    if (id === direct) return true;
    const key = coverageKeys[id];
    if (!key) return true;
    if (key === "apps") return coverage?.apps === true;
    // SEC coverage says nothing about overseas exchange reports. Revenue
    // also remains the fallback for companies outside our daily census.
    if (key === "revenue") return true;
    return coverage?.[key] !== false;
  });
}

export function businessOpeningView(views: readonly TickerResearchTabSummary[], coverage: CompanyCoverage | null, skipped: readonly string[]) {
  const candidates = views.filter(view => !skipped.includes(view.id));
  // A weak network stays available to pick by hand. Go to an actual split
  // next, then a covered view. Unknown coverage is worth trying last.
  return candidates.find(view => coverage?.[coverageKeys[view.id]!] !== false)?.id
    ?? candidates[0]?.id ?? views[0]!.id;
}

const Fallback = createContext<(() => void) | null>(null);
export const BusinessFallbackProvider = Fallback.Provider;

export function useBusinessFallback(unavailable: boolean) {
  const next = useContext(Fallback);
  useEffect(() => {
    if (unavailable) next?.();
  }, [next, unavailable]);
}
