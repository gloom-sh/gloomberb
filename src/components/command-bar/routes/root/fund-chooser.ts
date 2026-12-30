import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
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

/** The funds a request can choose from. Where no listing has the typed name they are all there is to show. */
function offeredFunds(resolution: ChineseRequestResolution | null) {
  if (!resolution || resolution.kind === "deferred" || !resolution.fundAlternatives?.length) return null;
  const { fundAlternatives: choices, query, request } = resolution;
  return isChineseReadOnlyRequest(request) ? null : { choices, only: resolution.kind === "error", query, request };
}

/** The page to show for what is typed and answered now. `last` stays while an answer is still to come. */
export function fundPageFor(last: FundPage | null, { text, resolution, targets, language }: {
  text: string;
  resolution: ChineseRequestResolution | null;
  targets: string | null;
  language: string;
}): FundPage | null {
  const page = last?.query === text ? last : null;
  if (!resolution) return page;
  const funds = offeredFunds(resolution);
  if (!funds || targets === null) return null;
  if (!page) return funds.only && language === "zh-CN" ? { query: funds.query, targets } : null;
  if (page.expired || (page.targets === targets && language === "zh-CN")) return page;
  return { ...page, expired: true };
}

/**
 * The open page and the check that runs for it. A press or an answer asks here when it arrives. Rows keep nothing they
 * read while drawing, since a visit also ends on an edit that leaves them as they are, such as a space around the text.
 */
export function createFundPages(visitRef: RefObject<number>, commit: (page: FundPage | null) => void) {
  let open: FundPage | null = null;
  let checking: number | null = null;
  const show = (page: FundPage | null) => {
    open = page;
    // Also drops a quote check still running for the last page.
    visitRef.current++;
    commit(page);
  };
  return {
    show,
    isOpen: (page: FundPage | null) => page === open,
    /** From a fund picked to its row in the list, and from there out of the chooser. */
    back(): FundPage | null {
      if (!open) return null;
      const { query, targets, selectedKey, scrollTop, expired } = open;
      show(selectedKey && !expired ? { query, targets, returnKey: selectedKey, scrollTop } : null);
      return open;
    },
    /** Runs one check per visit, so a second press adds nothing. Null where it did not run or a later one took over. */
    async check<T>(run: () => T | Promise<T>): Promise<{ answer: T } | null> {
      const visit = visitRef.current;
      if (checking === visit) return null;
      checking = visit;
      try {
        const answer = await run();
        return checking === visit ? { answer } : null;
      } finally {
        if (checking === visit) checking = null;
      }
    },
  };
}

interface FundChooserOptions {
  page: FundPage | null;
  pages: ReturnType<typeof createFundPages>;
  resolution: ChineseRequestResolution | null;
  state: AppState;
  activeCollectionId: string | null;
  textRef: RefObject<string>;
  routeRef: CommandBarNavigationState["currentRouteRef"];
  scrollTop: () => number | undefined;
  execute: CommandBarActionRuntime["executeCollectionCommand"];
  back: () => void;
  recheck?: typeof recheckFundAlternative;
}

/** The rows of the open page, or the one that leads to it from the exact match. */
export function buildFundChooser({
  page, pages, resolution, state, activeCollectionId, textRef, routeRef, scrollTop, execute, back,
  recheck = recheckFundAlternative,
}: FundChooserOptions): {
  items?: ResultItem[];
  entry?: ResultItem;
  back?: () => void;
  returnIndex?: number;
  scrollTop?: number;
} | null {
  const funds = offeredFunds(resolution);
  if (!funds) return null;
  const { choices, only, query, request } = funds;
  const isCurrent = () => pages.isOpen(page) && !page?.expired && !routeRef.current
    && textRef.current.trim() === query && getLanguage() === "zh-CN";
  if (!page) {
    if (only || getLanguage() !== "zh-CN") return null;
    const targets = fundTargetKey(state, request.targetKind, activeCollectionId);
    const entry: ResultItem = {
      id: "cn-fund:browse", category: "Portfolio", kind: "action", translate: false,
      label: tf("View {count} other funds", { count: choices.length }), detail: "",
      defaultSelectable: false, freshPress: true,
      action: () => { if (isCurrent()) pages.show({ query, targets }); },
    };
    return { entry };
  }

  if (page.expired || page.failed) {
    const message = page.expired ? t("This choice is out of date. Choose again.") : t("Could not verify listing");
    const warning: ResultItem = {
      id: "cn-fund:stale", kind: "info", label: message, category: "Portfolio", detail: "",
      disabled: true, translate: false, action: () => {},
    };
    return { items: [warning], back };
  }

  const choice = choices.find(row => row.listing.key === page.selectedKey);
  if (!choice) {
    const choose = async (candidate: FundAlternative) => {
      if (!isCurrent()) return;
      const checked = await pages.check(() => recheck(candidate));
      if (!checked || !isCurrent()) return;
      pages.show(checked.answer
        ? { ...page, selectedKey: checked.answer.key, scrollTop: scrollTop() }
        : { ...page, failed: true });
    };
    const category = only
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
      back: only ? undefined : back,
      returnIndex: choices.findIndex(row => row.listing.key === page.returnKey),
      scrollTop: page.scrollTop,
    };
  }

  const { listing, manager } = choice;
  const items = buildChineseWriteActionItems({
    request: { ...request, securityText: listing.key },
    manualManager: manager,
    listings: [listing],
    targetPreview: row => chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, row),
    isCurrent,
    executeCollectionCommand: async (...args) => { await pages.check(() => execute(...args)); },
  });
  return { items, back };
}

export function useFundChooser(
  resolution: ChineseRequestResolution | null,
  env: CommandBarEnvironment,
  nav: CommandBarNavigationState,
  execute: CommandBarActionRuntime["executeCollectionCommand"],
  language: string,
) {
  const { activeCollectionId, state, nativeListScrollRef, nativePaneChrome } = env;
  const { currentRouteRef, rootQuery, rootQueryRef, routeVisitRef } = nav;
  const [settled, setSettled] = useState<FundPage | null>(null);
  const [pages] = useState(() => createFundPages(routeVisitRef, setSettled));
  const restore = useRef<number | null>(null);
  // The terminal clamps scrollTo to the old, one-row preview until the list has been laid out.
  useScrollBoxLayout(nativeListScrollRef, () => {
    const box = nativeListScrollRef.current;
    if (restore.current === null || !box?.viewport || box.scrollHeight <= box.viewport.height) return;
    box.scrollTo(restore.current);
    restore.current = null;
  });

  const text = rootQuery.trim();
  const kind = offeredFunds(resolution)?.request.targetKind;
  const targets = kind ? fundTargetKey(state, kind, activeCollectionId) : null;
  const page = useMemo(
    () => fundPageFor(settled, { text, resolution, targets, language }),
    [language, resolution, settled, targets, text],
  );
  useLayoutEffect(() => {
    if (page !== settled) pages.show(page);
    if (!page) restore.current = null;
  }, [page, pages, settled]);

  const back = useCallback(() => {
    const list = pages.back();
    if (nativePaneChrome) queueMicrotask(focusCommandBarPrompt);
    else if (list) restore.current = list.scrollTop ?? 0;
  }, [nativePaneChrome, pages]);

  return useMemo(() => buildFundChooser({
    page, pages, resolution, state, activeCollectionId, execute, back,
    textRef: rootQueryRef,
    routeRef: currentRouteRef,
    scrollTop: () => nativeListScrollRef.current?.scrollTop,
  }), [activeCollectionId, back, currentRouteRef, execute, language, nativeListScrollRef, page, pages, resolution, rootQueryRef, state]);
}
