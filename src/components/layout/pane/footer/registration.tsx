import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
  type ReactNode,
} from "react";
import {
  combinePaneFooterRegistrations,
  EMPTY_FOOTER,
  savedCopyFooterSegment,
  samePaneFooterRegistration,
  type CombinedPaneFooter,
  type PaneFooterRegistration,
  type PaneFooterSegment,
} from "./model";
import { usePaneWarnings } from "./warnings";
import { useAppLanguage } from "../../../../i18n/react";
import type { ContextMenuItem } from "../../../../types/context-menu";
import { CLOUD_PLAN_KEY, useCloudPromptsActive } from "../../../../plugins/cloud-prompts";
import { paneViewKeyOwners, paneViewMarkers, type ViewKeyClaim, type ViewKeyLevel, type ViewMarkerClaim } from "../view-navigation";

const usePaneFooterRegistrationEffect =
  typeof document === "undefined" ? useEffect : useLayoutEffect;

interface PaneFooterContextValue {
  register(registrationId: string, registration: PaneFooterRegistration | null): void;
  unregister(registrationId: string): void;
}

const PaneFooterContext = createContext<PaneFooterContextValue | null>(null);

export function useSavedCopyFooter(savedAt: number | null | undefined, refreshing: boolean): void {
  const id = useId();
  usePaneFooter(`saved-copy:${id}`, () => savedAt == null ? null : {
    info: [savedCopyFooterSegment(id, savedAt, Date.now(), refreshing)],
  }, [id, savedAt, refreshing]);
}

/**
 * What the pane shows, for the read state of its warnings (`PaneFooterRegistration.about`). `PaneContent` names the
 * listing the pane is on, else its kind; a pane whose reader picks the subject inside it names that instead.
 */
export function usePaneFooterSubject(about: string | null | undefined, order = 0): void {
  const id = useId();
  usePaneFooter(`subject:${id}`, () => about ? { order, about } : null, [about, id, order]);
}

/** Also gates non-footer interaction owned by an inactive pane/tab. */
export function usePaneFooterScopeActive(): boolean {
  return useContext(PaneFooterContext) !== null;
}

export function PaneFooterProvider({
  children,
}: {
  children: (footer: CombinedPaneFooter) => ReactNode;
}) {
  const [registrations, setRegistrations] = useState<Map<string, PaneFooterRegistration>>(() => new Map());

  const register = useCallback((registrationId: string, registration: PaneFooterRegistration | null) => {
    setRegistrations((current) => {
      const hasContent = registration && ((registration.info?.length ?? 0) > 0 || (registration.hints?.length ?? 0) > 0 || (registration.menu?.length ?? 0) > 0 || (registration.keys?.length ?? 0) > 0 || (registration.said?.length ?? 0) > 0 || !!registration.about);
      if (hasContent ? current.get(registrationId) === registration : !current.has(registrationId)) return current;
      const next = new Map(current);
      if (hasContent) {
        next.set(registrationId, registration);
      } else {
        next.delete(registrationId);
      }
      return next;
    });
  }, []);

  const unregister = useCallback((registrationId: string) => {
    setRegistrations((current) => {
      if (!current.has(registrationId)) return current;
      const next = new Map(current);
      next.delete(registrationId);
      return next;
    });
  }, []);

  const value = useMemo(() => ({ register, unregister }), [register, unregister]);
  const cloudPrompts = useCloudPromptsActive();
  const footer = usePaneWarnings(useMemo(
    () => filterCloudFooter(combinePaneFooterRegistrations(registrations), cloudPrompts),
    [cloudPrompts, registrations],
  ));

  const [arrowClaims, setArrowClaims] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const setArrowClaim = useCallback((id: string, active: boolean | null) => {
    setArrowClaims((current) => {
      if ((current.get(id) ?? null) === active) return current;
      const next = new Map(current);
      if (active === null) next.delete(id);
      else next.set(id, active);
      return next;
    });
  }, []);
  const [strips, setStrip] = useMemberSet();
  const [holds, setArrowHold] = useMemberSet();
  const [viewKeyClaims, setViewKeysClaim] = useClaimMap<ViewKeyClaim>();
  const [viewMarkerClaims, setViewMarkerClaim] = useClaimMap<ViewMarkerClaim>();
  const arrowValue = useMemo<PaneArrowState>(() => ({
    arrowOwner: [...arrowClaims].find(([, active]) => active)?.[0],
    strip: strips.size > 0,
    held: holds.size > 0,
    viewKeyOwners: paneViewKeyOwners(viewKeyClaims, strips.size > 0),
    viewMarkers: paneViewMarkers(viewMarkerClaims, strips.size > 0),
    setArrowClaim,
    setStrip,
    setArrowHold,
    setViewKeysClaim,
    setViewMarkerClaim,
  }), [arrowClaims, holds, setArrowClaim, setArrowHold, setStrip, setViewKeysClaim, setViewMarkerClaim, strips, viewKeyClaims, viewMarkerClaims]);

  return (
    <PaneFooterContext.Provider value={value}>
      <PaneArrowContext.Provider value={arrowValue}>
        {children(footer)}
      </PaneArrowContext.Provider>
    </PaneFooterContext.Provider>
  );
}

function filterCloudFooter(footer: CombinedPaneFooter, cloudPrompts: boolean): CombinedPaneFooter {
  if (cloudPrompts) return footer;
  const withoutPlanKey = (segments: PaneFooterSegment[]) => segments.map((segment) => (
    segment.shortcut === CLOUD_PLAN_KEY
      ? { ...segment, shortcut: undefined, onPress: undefined }
      : segment
  ));
  const info = withoutPlanKey(footer.info);
  const hints = footer.hints.filter((hint) => hint.key !== CLOUD_PLAN_KEY);
  const keys = footer.keys.filter((key) => key.key !== CLOUD_PLAN_KEY);
  if (info.length === 0 && hints.length === 0 && footer.menu.length === 0 && keys.length === 0) {
    return EMPTY_FOOTER;
  }
  return { ...footer, info, ...(footer.pictureInfo ? { pictureInfo: withoutPlanKey(footer.pictureInfo) } : {}), hints, keys };
}

function useMemberSet(): [ReadonlySet<string>, (id: string, member: boolean) => void] {
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set());
  const setMember = useCallback((id: string, member: boolean) => {
    setMembers((current) => {
      if (current.has(id) === member) return current;
      const next = new Set(current);
      if (member) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  return [members, setMember];
}

function useClaimMap<C>(): [ReadonlyMap<string, C>, (id: string, claim: C | null) => void] {
  const [claims, setClaims] = useState<ReadonlyMap<string, C>>(() => new Map());
  const setClaim = useCallback((id: string, claim: C | null) => {
    setClaims((current) => {
      if (claim ? current.get(id) === claim : !current.has(id)) return current;
      const next = new Map(current);
      if (claim) next.set(id, claim);
      else next.delete(id);
      return next;
    });
  }, []);
  return [claims, setClaim];
}

/** Taken by each strip on its first render, which runs a parent before its children. */
let nextViewKeysRank = 0;

interface PaneArrowState {
  /** The first focused strip gets Left, Right, h and l before the other strips. */
  arrowOwner: string | undefined;
  /** The pane has a tab strip that walks its tabs by keyboard. */
  strip: boolean;
  /** Content the user moved into (a chart) holds the strip's keys until Esc. */
  held: boolean;
  viewKeyOwners: string[];
  /** The pair that moves each strip on screen, the same with the pane focused or not. */
  viewMarkers: ReadonlyMap<string, ViewKeyLevel>;
  setArrowClaim(id: string, active: boolean | null): void;
  setStrip(id: string, present: boolean): void;
  setArrowHold(id: string, held: boolean): void;
  setViewKeysClaim(id: string, claim: ViewKeyClaim | null): void;
  setViewMarkerClaim(id: string, claim: ViewMarkerClaim | null): void;
}

const PaneArrowContext = createContext<PaneArrowState | null>(null);

function usePaneArrowMember(set: ((id: string, member: boolean) => void) | undefined, member: boolean) {
  const id = useId();
  useEffect(() => {
    if (!set) return;
    set(id, member);
    return () => set(id, false);
  }, [id, member, set]);
}

/**
 * A tab strip's keys. A focused strip owns Left, Right, h and l in its pane and
 * claims them, so a chart in the same pane leaves them to it and the arrows
 * keep walking the tabs. While content the user moved into holds them (a chart
 * after Down, Enter or a click), the strip lets go until that content hands
 * them back with Esc. Returns whether the strip has its keys now.
 */
export function usePaneTabStripKeys(navigates: boolean, focused: boolean): { active: boolean; held: boolean; advertise: boolean } {
  const context = useContext(PaneArrowContext);
  const id = useId();
  const setArrowClaim = context?.setArrowClaim;
  const held = context?.held ?? false;
  const active = navigates && focused && !held;
  usePaneArrowMember(context?.setStrip, navigates);
  useLayoutEffect(() => {
    setArrowClaim?.(id, false);
    return () => setArrowClaim?.(id, null);
  }, [id, setArrowClaim]);
  useLayoutEffect(() => setArrowClaim?.(id, active), [active, id, setArrowClaim]);
  return { active, held: navigates && held, advertise: active && context?.arrowOwner === id };
}

/** A strip's view keys: which pair it has now, and its place among the pane's strips. */
export function usePaneViewKeys(wanted: boolean, depth: number, kind: ViewKeyClaim["kind"]): { slot: number; claim: ViewKeyClaim } {
  const context = useContext(PaneArrowContext);
  const active = usePaneFooterScopeActive();
  const id = useId();
  const rank = useRef<number | null>(null);
  if (rank.current === null) rank.current = ++nextViewKeysRank;
  const claim = useMemo<ViewKeyClaim>(() => ({ depth, kind, rank: rank.current! }), [depth, kind]);
  const set = context?.setViewKeysClaim;
  useEffect(() => {
    if (!set || !active || !wanted) return;
    set(id, claim);
    return () => set(id, null);
  }, [active, claim, id, set, wanted]);
  return { slot: active && wanted ? context?.viewKeyOwners.indexOf(id) ?? -1 : -1, claim };
}

/**
 * The pair that moves a strip on screen, for the marker on its open option. Asked for by the strip as it
 * draws, focused or not, so the marker holds still while the keys come and go with the focus.
 */
export function usePaneViewMarker(claim: ViewMarkerClaim | null): ViewKeyLevel | undefined {
  const context = useContext(PaneArrowContext);
  const active = usePaneFooterScopeActive();
  const id = useId();
  const set = context?.setViewMarkerClaim;
  const shown = active ? claim : null;
  // Before the frame, so a strip is never drawn once with the wrong marker.
  useLayoutEffect(() => {
    if (!set || !shown) return;
    set(id, shown);
    return () => set(id, null);
  }, [id, set, shown]);
  return shown ? context?.viewMarkers.get(id) : undefined;
}

/** Whether a tab strip in this pane owns Left and Right. */
export function usePaneArrowsClaimed(): boolean {
  return useContext(PaneArrowContext)?.arrowOwner !== undefined;
}

/** Whether this pane has a tab strip that content can hand the keys back to. */
export function usePaneHasTabStrip(): boolean {
  return useContext(PaneArrowContext)?.strip ?? false;
}

/** While `held`, the pane's tab strips leave Left, Right, h and l to the caller. */
export function usePaneArrowHold(held: boolean) {
  usePaneArrowMember(useContext(PaneArrowContext)?.setArrowHold, held);
}

export function PaneFooterScope({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const context = useContext(PaneFooterContext);
  return (
    <PaneFooterContext.Provider value={active ? context : null}>
      {children}
    </PaneFooterContext.Provider>
  );
}

export function usePaneFooter(
  registrationId: string,
  factory: () => PaneFooterRegistration | null | undefined,
  deps: DependencyList,
) {
  const language = useAppLanguage();
  const context = useContext(PaneFooterContext);
  const previousRegistrationRef = useRef<PaneFooterRegistration | null>(null);
  const currentRegistrationRef = useRef<PaneFooterRegistration | null>(null);
  const lifetimeRef = useRef(0);

  usePaneFooterRegistrationEffect(() => {
    return () => {
      previousRegistrationRef.current = null;
      currentRegistrationRef.current = null;
      lifetimeRef.current += 1;
      context?.unregister(registrationId);
    };
  }, [context, registrationId]);

  usePaneFooterRegistrationEffect(() => {
    if (!context) return;
    const nextRegistration = factory() ?? null;
    currentRegistrationRef.current = nextRegistration;
    if (samePaneFooterRegistration(previousRegistrationRef.current, nextRegistration)) return;
    previousRegistrationRef.current = nextRegistration;
    const lifetime = lifetimeRef.current;
    // Keep visual equality independent of inline callback identity, while each
    // registered action follows the latest committed state of its own item.
    context.register(registrationId, nextRegistration ? {
      ...nextRegistration,
      info: nextRegistration.info?.map((segment) => ({
        ...segment,
        onPress: segment.onPress ? () => {
          if (lifetime !== lifetimeRef.current) return;
          const current = currentRegistrationRef.current?.info?.find((item) => item.id === segment.id);
          if (!current?.disabled) current?.onPress?.();
        } : undefined,
      })),
      hints: nextRegistration.hints?.map((hint) => ({
        ...hint,
        onPress: hint.onPress ? (event) => {
          if (lifetime !== lifetimeRef.current) return;
          const current = currentRegistrationRef.current?.hints?.find((item) => item.id === hint.id);
          if (!current?.disabled) current?.onPress?.(event);
        } : undefined,
      })),
      keys: nextRegistration.keys?.map((key) => ({
        ...key,
        onPress: key.onPress ? (event) => {
          if (lifetime !== lifetimeRef.current) return;
          const current = currentRegistrationRef.current?.keys?.find((item) => item.id === key.id);
          if (!current?.disabled) current?.onPress?.(event);
        } : undefined,
      })),
      menu: nextRegistration.menu
        ? latestMenuItems(nextRegistration.menu, () => (
          lifetime === lifetimeRef.current ? currentRegistrationRef.current?.menu : undefined
        ))
        : undefined,
    } : null);
  }, [context, language, registrationId, ...deps]);
}

/** Menu items call whatever the newest registration holds under the same id. */
function latestMenuItems(items: ContextMenuItem[], current: () => ContextMenuItem[] | undefined): ContextMenuItem[] {
  const find = (list: ContextMenuItem[] | undefined, id: string): ContextMenuItem | undefined => {
    for (const item of list ?? []) {
      if (item.type === "divider") continue;
      if (item.id === id) return item;
      const nested = find(item.submenu, id);
      if (nested) return nested;
    }
    return undefined;
  };
  return items.map((item) => {
    if (item.type === "divider" || item.type === "role") return item;
    return {
      ...item,
      submenu: item.submenu ? latestMenuItems(item.submenu, current) : undefined,
      onSelect: item.onSelect ? () => {
        const latest = find(current(), item.id);
        if (latest && latest.type !== "divider" && latest.type !== "role" && latest.enabled !== false) {
          return latest.onSelect?.();
        }
      } : undefined,
    };
  });
}

/**
 * Adds entries to the pane menu for actions that have no footer key: a kit
 * table's sort, a query bar filter, a tab's close. Follows the same scoping as
 * the footer, so an inactive tab's items drop out with its hints.
 */
export function usePaneMenuItems(
  registrationId: string,
  factory: () => ContextMenuItem[] | null | undefined,
  deps: DependencyList,
) {
  usePaneFooter(registrationId, () => {
    const menu = factory();
    return menu && menu.length > 0 ? { menu } : null;
  }, deps);
}
