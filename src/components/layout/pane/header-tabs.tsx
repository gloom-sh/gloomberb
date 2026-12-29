import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { TabsProps } from "../../ui/tabs";

const useRegistrationEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** A pane's primary tab strip. */
export type PaneHeaderTabsRegistration = Pick<
  TabsProps,
  "tabs" | "dense" | "activeValue" | "onSelect" | "focused" | "keyboardNavigation" | "paneMenu" | "onAdd" | "addLabel" | "onReorder" | "closeMode"
>;

export interface HeaderListing {
  title: string;
  name: string;
  code: string;
}

export interface PaneHeaderTabsContextValue {
  enabled: boolean;
  setListing(listing: HeaderListing | null): void;
  set(owner: string, registration: PaneHeaderTabsRegistration): void;
  clear(owner: string): void;
}

const PaneHeaderTabsContext = createContext<PaneHeaderTabsContextValue | null>(null);

/** Owned by the pane chrome: the current registration and the value its body provider carries. */
export function usePaneHeaderTabsHost(enabled: boolean): {
  headerTabs: PaneHeaderTabsRegistration | null;
  listing: HeaderListing | null;
  contextValue: PaneHeaderTabsContextValue;
} {
  const [listing, setListing] = useState<HeaderListing | null>(null);
  const [state, setState] = useState<{ owner: string; registration: PaneHeaderTabsRegistration } | null>(null);
  const set = useCallback((owner: string, registration: PaneHeaderTabsRegistration) => {
    setState({ owner, registration });
  }, []);
  // A nested view of the same pane (a detail that reuses the pane component)
  // must not take down the strip its parent registered.
  const clear = useCallback((owner: string) => {
    setState((current) => current?.owner === owner ? null : current);
  }, []);
  const value = useMemo<PaneHeaderTabsContextValue>(() => ({ set, clear, enabled, setListing }), [clear, enabled, set]);
  return { headerTabs: enabled ? state?.registration ?? null : null, listing, contextValue: value };
}

export function PaneHeaderTabsProvider({ value, children }: { value: PaneHeaderTabsContextValue | null; children: ReactNode }) {
  return <PaneHeaderTabsContext.Provider value={value}>{children}</PaneHeaderTabsContext.Provider>;
}

/** How many `NestedPaneTabs` a strip sits in: 0 for the pane's own. */
const NestedTabsDepthContext = createContext(0);

export function useNestedTabsDepth(): number {
  return useContext(NestedTabsDepthContext);
}

/**
 * Content nested inside a pane that owns the title bar (a research tab, a stack detail) keeps its own
 * tab strip in its body: only the pane's primary strip goes to the header.
 */
export function NestedPaneTabs({ children, detail = false }: { children: ReactNode; detail?: boolean }) {
  const depth = useNestedTabsDepth();
  return (
    <PaneHeaderTabsContext.Provider value={null}>
      <NestedTabsDepthContext.Provider value={detail ? depth : depth + 1}>{children}</NestedTabsDepthContext.Provider>
    </PaneHeaderTabsContext.Provider>
  );
}

/** One id per artwork element, so a strip redraws when a tab's `leading` is a new element and not otherwise. */
const leadingIds = new WeakMap<object, number>();
let nextLeadingId = 1;
function leadingSignature(leading: ReactNode): string | number {
  if (leading === undefined || leading === null) return "";
  if (typeof leading !== "object") return String(leading);
  let id = leadingIds.get(leading);
  if (id === undefined) {
    id = nextLeadingId++;
    leadingIds.set(leading, id);
  }
  return id;
}

function registrationSignature(registration: PaneHeaderTabsRegistration | null): string {
  if (!registration) return "";
  return JSON.stringify([
    registration.tabs.map((tab) => [tab.value, tab.label, tab.remoteLabel, tab.translate, tab.disabled === true, !!tab.onClose, tab.fg ?? "", tab.reorderable !== false, leadingSignature(tab.leading)]),
    registration.activeValue,
    registration.focused === true,
    registration.dense === true,
    registration.keyboardNavigation !== false,
    !!registration.onAdd,
    registration.addLabel ?? "",
    !!registration.onReorder,
    registration.closeMode ?? "",
    registration.paneMenu !== false,
  ]);
}

/** Hands the pane's tab strip to the chrome. */
export function usePaneHeaderTabs(registration: PaneHeaderTabsRegistration | null): boolean {
  const host = useContext(PaneHeaderTabsContext);
  const context = host?.enabled ? host : null;
  const owner = useId();
  const latestRef = useRef(registration);
  latestRef.current = registration;
  const signature = registrationSignature(registration);

  useRegistrationEffect(() => () => context?.clear(owner), [context, owner]);

  useRegistrationEffect(() => {
    if (!context) return;
    const current = latestRef.current;
    if (!current) {
      context.clear(owner);
      return;
    }
    // Callbacks read the latest committed registration, so inline handlers do
    // not re-register the chrome on every render.
    const tab = (value: string) => latestRef.current?.tabs.find((entry) => entry.value === value);
    context.set(owner, {
      ...current,
      tabs: current.tabs.map((entry) => ({
        ...entry,
        onClose: entry.onClose ? (value: string) => tab(value)?.onClose?.(value) : undefined,
        onDoubleClick: entry.onDoubleClick ? (value: string) => tab(value)?.onDoubleClick?.(value) : undefined,
        onContextMenu: entry.onContextMenu ? (value, event) => tab(value)?.onContextMenu?.(value, event) : undefined,
      })),
      onSelect: (value: string) => latestRef.current?.onSelect(value),
      onAdd: current.onAdd ? () => latestRef.current?.onAdd?.() : undefined,
      onReorder: current.onReorder ? (from: string, to: string) => latestRef.current?.onReorder?.(from, to) : undefined,
    });
  }, [context, owner, signature]);

  return context !== null && registration !== null;
}

/** A listing decorates only its own frame. Never write the translated name into a layout. */
export function useHeaderListing(title: string, code: string, name: string | undefined) {
  const setListing = useContext(PaneHeaderTabsContext)?.setListing;
  useLayoutEffect(() => {
    if (!name || !setListing) return;
    // A transition, so a size observer that flushes its own render never commits the name with it: the
    // header would move inside that delivery, a page error in the browser that fails a rendered report.
    startTransition(() => setListing({ title, code, name }));
    return () => setListing(null);
  }, [setListing, title, code, name]);
}
