import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLanguage, t, tf } from "../../../../i18n";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import type { AppState } from "../../../../state/app/context";
import { recheckFundAlternative, type FundAlternative } from "../../../../tickers/chinese-listing-identity";
import { useScrollBoxLayout } from "../../../use-scrollbox-layout";
import { focusCommandBarPrompt } from "../../panel/prompt-binding";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { ResultItem } from "../../list/model";
import type { CommandBarNavigationState } from "../../routing/navigation-state";
import type { CommandBarEnvironment } from "../../surface/environment";
import { isChineseReadOnlyRequest, type ChineseRequestResolution, type ChineseWriteTargetKind } from "./chinese-request";
import { buildChineseWriteActionItems, chineseWriteTargetPreview } from "./chinese-write-items";

/** A place in the chooser, kept while the target picker is open so its Back returns here. */
interface FundPage {
  query: string;
  targets: string;
  selectedKey?: string;
  returnKey?: string;
  scrollTop?: number;
  failed?: boolean;
  expired?: boolean;
}

// A deleted target must not silently turn another list into the sole destination.
export function fundTargetKey(state: AppState, kind: ChineseWriteTargetKind, activeId: string | null): string {
  const targets = kind === "watchlist" ? state.config.watchlists : state.config.portfolios.filter(isManualPortfolio);
  return JSON.stringify([activeId, targets.map(target => target.id)]);
}

export function useFundChooser(
  resolution: ChineseRequestResolution | null,
  env: CommandBarEnvironment,
  nav: CommandBarNavigationState,
  execute: CommandBarActionRuntime["executeCollectionCommand"],
  language: string,
) {
  const { activeCollectionId, state, nativeListScrollRef, nativePaneChrome } = env;
  const { rootQuery, rootQueryRef, routeVisitRef } = nav;
  const [page, setPage] = useState<FundPage | null>(null);
  const checking = useRef<number | null>(null);
  const resolved = resolution?.kind === "resolved" && resolution.fundAlternatives?.length ? resolution : null;
  const request = resolved && !isChineseReadOnlyRequest(resolved.request) ? resolved.request : null;
  const targets = request ? fundTargetKey(state, request.targetKind, activeCollectionId) : null;
  // With no exact match to show above them, the funds are the first screen.
  const opensOnFunds = request !== null && resolved!.listings.length === 0;
  const current = page && page.query === resolved?.query && request ? page : null;
  const expired = current !== null && (current.expired || current.targets !== targets || language !== "zh-CN");
  const restore = useRef<number | null>(null);
  // The terminal clamps scrollTo to the old, one-row preview until the list has been laid out.
  useScrollBoxLayout(nativeListScrollRef, () => {
    const box = nativeListScrollRef.current;
    if (restore.current === null || !box?.viewport || box.scrollHeight <= box.viewport.height) return;
    box.scrollTo(restore.current);
    restore.current = null;
  });

  useLayoutEffect(() => {
    if (opensOnFunds && targets && !current && language === "zh-CN") {
      routeVisitRef.current++;
      setPage({ query: resolved!.query, targets });
    } else if (page && (page.query !== rootQuery.trim() || (resolution && !current))) {
      // Also invalidate a quote check if the request changed without editing the text.
      routeVisitRef.current++;
      setPage(null);
    }
    if (!current) restore.current = null;
    if (expired && !current!.expired) {
      routeVisitRef.current++;
      setPage({ ...current!, expired: true });
    }
  }, [current, expired, language, opensOnFunds, page, resolution, resolved, rootQuery, routeVisitRef, targets]);

  return useMemo(() => {
    if (!request || !targets || !resolved?.fundAlternatives) return null;
    const { query, fundAlternatives: choices } = resolved;
    const visit = routeVisitRef.current;
    const valid = () => visit === routeVisitRef.current && rootQueryRef.current.trim() === query
      && getLanguage() === "zh-CN" && !expired;
    const change = (next: FundPage | null) => {
      routeVisitRef.current++;
      setPage(next);
    };
    if (!current) {
      if (opensOnFunds || language !== "zh-CN") return null;
      const entry: ResultItem = {
        id: "cn-fund:browse", category: "Portfolio", kind: "action", translate: false,
        label: tf("View {count} other funds", { count: choices.length }), detail: "",
        defaultSelectable: false, freshPress: true,
        action: () => { if (valid()) change({ query, targets }); },
      };
      return { entry };
    }

    const choice = choices.find(row => row.listing.key === current.selectedKey);
    const back = () => {
      if (visit !== routeVisitRef.current) return;
      if (choice && !expired && !nativePaneChrome) restore.current = current.scrollTop ?? 0;
      change(choice && !expired ? { query, targets, returnKey: current.selectedKey, scrollTop: current.scrollTop } : null);
      if (nativePaneChrome) queueMicrotask(focusCommandBarPrompt);
    };
    if (expired || current.failed) {
      const message = expired ? t("This choice is out of date. Choose again.") : t("Could not verify listing");
      const warning: ResultItem = {
        id: "cn-fund:stale", kind: "info", label: message, category: "Portfolio", detail: "",
        disabled: true, translate: false, action: () => {},
      };
      return { items: [warning], back };
    }

    const choose = async (candidate: FundAlternative) => {
      if (!valid() || checking.current === visit) return;
      checking.current = visit;
      const listing = await recheckFundAlternative(candidate);
      if (!valid()) return;
      if (!listing) {
        change({ ...current, failed: true });
        return;
      }
      change({ ...current, selectedKey: listing.key, scrollTop: nativeListScrollRef.current?.scrollTop });
    };
    if (!choice) {
      const category = opensOnFunds
        ? tf("No exact name on {venue} · choose from {count} ETFs", {
          venue: choices[0]!.listing.exchange, count: choices.length,
        })
        : "Portfolio";
      const items = choices.map((candidate): ResultItem => {
        const { listing, manager } = candidate;
        return {
          id: "cn-fund:option:" + listing.key,
          label: listing.key + " · " + listing.name,
          lines: [{ segments: [{ text: manager, emphasis: "muted" }] }],
          // The currency is drawn as the badge.
          right: listing.currency, fullWidthLabel: true, detail: manager, category, kind: "action",
          translate: false, defaultSelectable: false, freshPress: true,
          action: () => choose(candidate),
        };
      });
      return {
        items,
        back: opensOnFunds ? undefined : back,
        returnIndex: choices.findIndex(row => row.listing.key === current.returnKey),
        scrollTop: current.scrollTop,
      };
    }

    const { listing, manager } = choice;
    const items = buildChineseWriteActionItems({
      request: { ...request, securityText: listing.key },
      manualManager: manager,
      listings: [listing],
      targetPreview: row => chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, row),
      isCurrent: valid,
      executeCollectionCommand: async (...args) => {
        if (!valid() || checking.current === visit) return;
        checking.current = visit;
        try {
          await execute(...args);
        } finally {
          if (checking.current === visit) checking.current = null;
        }
      },
    });

    return { items, back };
  }, [activeCollectionId, current, execute, expired, language, nativeListScrollRef, nativePaneChrome, opensOnFunds, request, resolved, rootQueryRef, routeVisitRef, state, targets]);
}
