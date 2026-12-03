import { delayedFooterSegment, splitDelayedStatus, PaneStatusBody, type PaneFooterSegment } from "../../../../components";
import { UpgradeLabel } from "../../shared/locked-rows";
import { BUILDOUT_PLAN } from "../model";
import type {
  BuildoutList,
  BuildoutLoadState,
  BuildoutTabId,
} from "../model/types";

/** What the dataset leaves out of the company figures, as the footer's title and a report's notice say it. */
export const BUILDOUT_UNDATED_FIGURES = "Market cap, growth and 1Y are undated: the dataset states no market date for market cap and 1Y and no period for growth.";

export function activeBuildoutPage(
  state: BuildoutLoadState,
  activeTab: BuildoutTabId,
  selectedList: BuildoutList | null,
) {
  if (state.status !== "ready") return null;
  if (activeTab === "companies" || activeTab === "themes") return selectedList ? state.companies : null;
  if (activeTab === "sites") return state.sites;
  return state.intel;
}

/**
 * Only what changes: the free tier's delay on intel, a list the free tier
 * cannot see the end of, loading and failures. "pro access" was fixed text,
 * and the upgrade pitch is the `$` hint.
 */
export function updateBuildoutFooterInfo(
  state: BuildoutLoadState,
  activeTab: BuildoutTabId,
  selectedList: BuildoutList | null,
  messages: {
    upgradeMessage: string | null;
    partialList: boolean;
    onUpgrade: () => void;
    /** What the open company's live price is (`real-time`, `15m delayed`). */
    quoteFreshness?: string | null;
  },
): PaneFooterSegment[] {
  if (state.status === "loading") {
    return [{ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" }] }];
  }

  if (state.status === "error") {
    return [{ id: "error", parts: [{ text: "load failed", tone: "negative" }] }];
  }

  const info: PaneFooterSegment[] = [];
  // The columns every company and theme row carries; the live price an open detail swaps in has its own freshness below.
  if (activeTab === "themes" || activeTab === "companies") {
    info.push({
      id: "undated", capture: true, holdsPlace: true, title: BUILDOUT_UNDATED_FIGURES,
      parts: [{ text: "Mkt cap, growth, 1Y undated", tone: "muted" }],
      variants: [[{ text: "figures undated", tone: "muted" }]],
    });
  }
  if (messages.quoteFreshness) {
    info.push(...splitDelayedStatus({ id: "quote", parts: [{ text: messages.quoteFreshness, tone: "muted" }] }));
  }
  if (state.access !== "pro" && activeTab === "intel") {
    info.push(delayedFooterSegment({ id: "access", detail: "72h delayed", delay: "72h", onPress: messages.onUpgrade }));
  }
  if (messages.partialList) {
    info.push({ id: "partial", onPress: messages.onUpgrade, parts: [{ text: "partial list", tone: "warning" }] });
  }
  if (state.refreshing) {
    info.push({ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" }] });
  }
  if (state.refreshError) {
    info.push({ id: "refresh-error", parts: [{ text: state.refreshError, tone: "warning" }] });
  }

  const page = activeBuildoutPage(state, activeTab, selectedList);
  if (page?.loadingMore) {
    info.push({ id: "loading-more", progress: true, parts: [{ text: "loading more", tone: "muted" }] });
  }
  if (page?.error) {
    info.push({ id: "page-error", parts: [{ text: page.error, tone: "negative" }] });
  }
  if (messages.upgradeMessage) {
    info.push({ id: "upgrade-error", parts: [{ text: messages.upgradeMessage, tone: "negative" }] });
  }

  return info;
}

export function renderBuildoutPageStatus(
  state: BuildoutLoadState,
  activeTab: BuildoutTabId,
  selectedList: BuildoutList | null,
  onUpgrade: () => void,
) {
  const page = activeBuildoutPage(state, activeTab, selectedList);
  if (!page) return null;
  if (page.loadingMore && page.items.length === 0) {
    return <PaneStatusBody loading loadingLabel={`Loading ${selectedList?.name ?? activeTab}...`} />;
  }
  if (page.error) return <PaneStatusBody error={page.error} errorTitle="Could not load rows." />;
  if (state.status === "ready" && page === state.companies && !page.items.length && state.companies.blurredCompanyCount > 0) {
    return <UpgradeLabel text={`Unlock companies with ${BUILDOUT_PLAN}`} plan={BUILDOUT_PLAN} onPress={onUpgrade} />;
  }
  return null;
}
