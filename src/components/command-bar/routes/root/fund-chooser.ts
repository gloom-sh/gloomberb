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

interface FundPage {
  resolution: ChineseRequestResolution;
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
  const { rootQueryRef, routeVisitRef } = nav;
  const [page, setPage] = useState<FundPage | null>(null);
  const checking = useRef<number | null>(null);
  const direct = resolution?.kind === "fund-choice";
  const request = (direct || resolution?.kind === "resolved") && resolution.fundAlternatives?.length
    && !isChineseReadOnlyRequest(resolution.request) && language === "zh-CN" ? resolution.request : null;
  const targets = request ? fundTargetKey(state, request.targetKind, activeCollectionId) : null;
  const current = page && page.resolution === resolution && request ? page : null;
  const expired = current && (current.expired || current.targets !== targets);
  const restore = useRef<number | null>(null);
  // The terminal clamps scrollTo to the old, one-row preview until the list has been laid out.
  useScrollBoxLayout(nativeListScrollRef, () => {
    const box = nativeListScrollRef.current;
    if (restore.current === null || !box?.viewport || box.scrollHeight <= box.viewport.height) return;
    box.scrollTo(restore.current);
    restore.current = null;
  });

  useLayoutEffect(() => {
    if (direct && request && targets && !current) {
      routeVisitRef.current++;
      setPage({ resolution, targets });
    } else if (page && !current) {
      // Also invalidate a quote check if the language or request changed without editing the text.
      routeVisitRef.current++;
      setPage(null);
    }
    if (!current) restore.current = null;
    if (expired && !current.expired) {
      routeVisitRef.current++;
      setPage({ ...current, expired: true });
    }
  }, [current, direct, expired, page, request, resolution, routeVisitRef, targets]);

  return useMemo(() => {
    if (!request || !targets || (!direct && resolution?.kind !== "resolved") || !resolution.fundAlternatives) return null;
    const choices = resolution.fundAlternatives;
    const visit = routeVisitRef.current;
    const valid = () => visit === routeVisitRef.current && rootQueryRef.current.trim() === resolution.query
      && getLanguage() === "zh-CN" && !expired;
    const change = (next: FundPage | null) => {
      routeVisitRef.current++;
      setPage(next);
    };
    const entry: ResultItem = {
      id: "cn-fund:browse", category: "Portfolio", kind: "action", translate: false,
      ignoreRepeat: true,
      label: tf("View {count} other funds", { count: choices.length }), detail: "", defaultSelectable: false,
      action: () => { if (valid()) change({ resolution, targets }); },
    };
    if (!current) return direct ? null : { entry };

    const choice = choices.find(row => row.listing.key === current.selectedKey);
    const back = () => {
      if (visit !== routeVisitRef.current) return;
      if (choice && !expired && !nativePaneChrome) restore.current = current.scrollTop ?? 0;
      change(choice && !expired ? { resolution, targets, returnKey: current.selectedKey, scrollTop: current.scrollTop } : null);
      if (nativePaneChrome) queueMicrotask(focusCommandBarPrompt);
    };
    if (expired || current.failed) {
      const message = expired ? t("Collection changed. Choose again.") : t("Could not verify listing");
      const warning: ResultItem = {
        id: "cn-fund:stale", kind: "info", label: message, category: "Portfolio", detail: "",
        ignoreRepeat: true,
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
      const category = direct
        ? tf("No exact name on {venue} · choose from {count} ETFs", {
          venue: choices[0]!.listing.exchange, count: choices.length,
        })
        : "Portfolio";
      const items = choices.map((candidate): ResultItem => {
        const { listing, manager } = candidate;
        return {
          id: "cn-fund:option:" + listing.key,
          fullWidthLabel: true,
          ignoreRepeat: true,
          label: listing.key + " · " + listing.name,
          lines: [{ segments: [{ text: manager, emphasis: "muted" }] }],
          right: listing.currency, detail: manager, category, kind: "action",
          translate: false, defaultSelectable: false,
          action: () => choose(candidate),
        };
      });
      return { items, back: direct ? undefined : back, returnIndex: choices.findIndex(row => row.listing.key === current.returnKey), scrollTop: current.scrollTop };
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
  }, [direct, request, resolution, current, targets, expired, activeCollectionId, state, execute, nativePaneChrome, nativeListScrollRef, rootQueryRef, routeVisitRef]);
}
