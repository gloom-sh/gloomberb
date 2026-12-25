import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { AppAction } from "../../../state/app/context";
import { automationActive } from "../../../telemetry/usage-counts";
import type { Command } from "../commands/registry";
import { resolveCommandBarMode } from "../view-model";
import { useAppLanguage } from "../../../i18n/react";
import type {
  CommandBarMainSnapshot,
  CommandBarRoute,
} from "../workflow/types";

interface UseCommandBarNavigationStateOptions {
  availableCommands: Command[];
  dispatch: Dispatch<AppAction>;
  initialQuery: string;
  restoreThemePreview: () => void;
}

interface CloseCommandBarOptions {
  revertThemePreview?: boolean;
}

interface UseCommandBarNavigationStateResult {
  closeAll: (options?: CloseCommandBarOptions) => void;
  currentRoute: CommandBarRoute | null;
  routeVisitRef: RefObject<number>;
  currentRouteRef: RefObject<CommandBarRoute | null>;
  dismissCommandBar: () => void;
  /**
   * Whether automation such as remote control set this root query and the
   * user has not changed it since: text a script typed is not a search.
   */
  isAutomationQuery: (query: string) => boolean;
  /** The text the bar was last opened on from outside it (a menu, a key), not typed. */
  openingQuery: string;
  lastMainBrowseRef: RefObject<CommandBarMainSnapshot>;
  /** Records that the user moved the root selection themselves. */
  markRootSelectionNavigated: () => void;
  popRoute: () => void;
  pushRoute: (route: CommandBarRoute) => void;
  rootHoveredIdx: number | null;
  rootModeInfo: ReturnType<typeof resolveCommandBarMode>;
  rootModeKindRef: RefObject<ReturnType<typeof resolveCommandBarMode>["kind"]>;
  rootQuery: string;
  rootQueryRef: RefObject<string>;
  /** True once the user picked a row; cleared when the query context changes. */
  rootSelectionNavigatedRef: RefObject<boolean>;
  rootSelectedIdx: number;
  routeStack: CommandBarRoute[];
  setRootHoveredIdx: Dispatch<SetStateAction<number | null>>;
  setRootQuery: (query: string) => void;
  setRootSelectedIdx: Dispatch<SetStateAction<number>>;
  setRouteStack: Dispatch<SetStateAction<CommandBarRoute[]>>;
  updateTopRoute: (updater: (route: CommandBarRoute) => CommandBarRoute) => void;
}

export type CommandBarNavigationState = UseCommandBarNavigationStateResult;

export function useCommandBarNavigationState({
  availableCommands,
  dispatch,
  initialQuery,
  restoreThemePreview,
}: UseCommandBarNavigationStateOptions): UseCommandBarNavigationStateResult {
  useAppLanguage();
  const [rootQuery, setRootQueryValue] = useState(initialQuery);
  /**
   * The text the bar was last opened on from outside (a menu, a key), not by typing: typing mirrors the
   * query into the store, and this only follows the store when something else wrote it.
   */
  const [openingQuery, setOpeningQuery] = useState(initialQuery);
  const rootQueryRef = useRef(rootQuery);
  rootQueryRef.current = rootQuery;
  /** The root query as automation last set it, until anything else changes it. */
  const automationQueryRef = useRef<string | null>(automationActive() ? initialQuery : null);
  const isAutomationQuery = useCallback((query: string) => (
    automationQueryRef.current !== null && automationQueryRef.current.trim() === query.trim()
  ), []);

  const rootModeInfo = resolveCommandBarMode(rootQuery, availableCommands);
  const rootModeKindRef = useRef(rootModeInfo.kind);
  rootModeKindRef.current = rootModeInfo.kind;

  const [rootSelectedIdx, setRootSelectedIdx] = useState(0);
  const [rootHoveredIdx, setRootHoveredIdx] = useState<number | null>(null);
  /** Whether the highlighted row is the user's own choice. */
  const rootSelectionNavigatedRef = useRef(false);
  const markRootSelectionNavigated = useCallback(() => {
    rootSelectionNavigatedRef.current = true;
  }, []);
  const [routeStack, setRouteStack] = useState<CommandBarRoute[]>([]);
  const lastMainBrowseRef = useRef<CommandBarMainSnapshot>({ query: "", selectedIdx: 0 });

  // Selection and hover clone the top route without leaving it. A pending
  // lookup belongs to this visit, even if a later visit shows the same picker.
  const routeVisitRef = useRef(0);

  const currentRoute = routeStack[routeStack.length - 1] ?? null;
  const currentRouteRef = useRef<CommandBarRoute | null>(currentRoute);
  currentRouteRef.current = currentRoute;
  // Editing and restoring the same text must not revive an in-flight collection command.
  useLayoutEffect(() => () => { routeVisitRef.current++; }, [rootQuery, currentRoute?.query]);

  useEffect(() => {
    if (currentRouteRef.current) return;
    if (initialQuery === rootQueryRef.current) return;
    automationQueryRef.current = automationActive() ? initialQuery : null;
    rootQueryRef.current = initialQuery;
    setRootQueryValue(initialQuery);
    setOpeningQuery(initialQuery);
    setRootSelectedIdx(0);
    setRootHoveredIdx(null);
    rootSelectionNavigatedRef.current = false;
  }, [initialQuery]);

  const closeAll = useCallback((options?: CloseCommandBarOptions) => {
    if (options?.revertThemePreview !== false) {
      restoreThemePreview();
    }
    routeVisitRef.current++;
    dispatch({ type: "SET_COMMAND_BAR", open: false });
    setRouteStack([]);
    setRootSelectedIdx(0);
    setRootHoveredIdx(null);
    rootSelectionNavigatedRef.current = false;
  }, [dispatch, restoreThemePreview]);

  const setRootQuery = useCallback((query: string) => {
    if (query !== rootQueryRef.current) automationQueryRef.current = automationActive() ? query : null;
    rootQueryRef.current = query;
    setRootQueryValue(query);
    dispatch({ type: "SET_COMMAND_BAR_QUERY", query });
  }, [dispatch]);

  const pushRoute = useCallback((route: CommandBarRoute) => {
    routeVisitRef.current++;
    setRouteStack((current) => {
      if (current.length === 0) {
        return [{ ...route, restoreMain: lastMainBrowseRef.current }];
      }
      return [...current, route];
    });
  }, []);

  const updateTopRoute = useCallback((updater: (route: CommandBarRoute) => CommandBarRoute) => {
    setRouteStack((current) => {
      if (current.length === 0) return current;
      const next = [...current];
      const top = next[next.length - 1]!;
      const updated = updater(top);
      if (updated === top) return current;
      next[next.length - 1] = updated;
      return next;
    });
  }, []);

  const popRoute = useCallback(() => {
    if (!currentRoute) {
      closeAll();
      return;
    }

    if (routeStack.length === 1 && currentRoute.restoreMain) {
      setRootQuery(currentRoute.restoreMain.query);
      setRootSelectedIdx(currentRoute.restoreMain.selectedIdx);
      setRootHoveredIdx(null);
    }

    routeVisitRef.current++;
    setRouteStack((current) => current.slice(0, -1));
  }, [closeAll, currentRoute, routeStack.length, setRootQuery]);

  // Esc: one screen back, or out of the bar from the root or from a screen
  // the bar opened on (`launched`).
  const dismissCommandBar = useCallback(() => {
    if (currentRoute && !(routeStack.length === 1 && currentRoute.launched)) {
      popRoute();
      return;
    }
    closeAll();
  }, [closeAll, currentRoute, popRoute, routeStack.length]);

  return {
    closeAll,
    currentRoute,
    currentRouteRef,
    routeVisitRef,
    dismissCommandBar,
    isAutomationQuery,
    openingQuery,
    lastMainBrowseRef,
    markRootSelectionNavigated,
    popRoute,
    pushRoute,
    rootHoveredIdx,
    rootModeInfo,
    rootModeKindRef,
    rootQuery,
    rootQueryRef,
    rootSelectionNavigatedRef,
    rootSelectedIdx,
    routeStack,
    setRootHoveredIdx,
    setRootQuery,
    setRootSelectedIdx,
    setRouteStack,
    updateTopRoute,
  };
}
