import type { PaidCloudPlan } from "../api-client";
import { t } from "../i18n";
import { isRegularSessionTime } from "../market-data/market/freshness";

export function plusAction(placement: string, now: number): string {
  if (placement === "ma-footer") return t("Get deal updates");
  if (placement === "opx-footer" || placement === "omon-footer") return t("Get live options");
  // The scanner runs before the open and after the close too: its offer is always its prices.
  if (placement === "scanner-live-footer" || placement === "hilo-footer") return t("Get live quotes");
  if (placement === "news-footer" || isRegularSessionTime("NYSE", now) === false) return t("Get live news");
  return t("Get live quotes");
}

/** Follow the work that brought someone here, including when they change plans. */
export function planPitch(plan: PaidCloudPlan, placement?: string): string {
  if (plan === "plus") {
    if (placement === "ma-footer") return t("Deals as they are announced");
    if (placement === "omon-footer" || placement === "opx-footer") return t("Live US options and quotes");
    if (placement === "news-footer") return t("News as it breaks and live US quotes");
    return t("Live US and Hong Kong quotes and news");
  }
  switch (placement) {
    case "calls-wall":
    case "calls-signin":
    case "calls-transcript-wall":
    case "calls-transcript-signin": return t("Read guidance and analyst Q&A");
    case "flow-wall":
    case "flow-signin": return t("Track large options trades as they happen");
    case "splc":
    case "supply-chain-signin": return t("Trace suppliers and customer exposure");
    default: return t("Research earnings, options flow and supply chains");
  }
}
