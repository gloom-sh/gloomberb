import { serializeKeyChord, useKeybindings } from "../../../app/keybindings";
import { useCallback, useId, useRef, type ReactNode } from "react";
import { useUiCapabilities } from "../../../ui";
import { QueryBar } from "../../ui/query-bar";
import { Tabs, type TabsProps } from "../../ui/tabs";
import { usePaneFooter, usePaneFooterScopeActive, usePaneViewKeys } from "./footer/registration";
import { useNestedTabsDepth, usePaneHeaderTabs } from "./header-tabs";
import { chromeBarRows } from "./sizing";

/** After the view's own hints. */
const VIEW_KEYS_FOOTER_ORDER = 50;

export interface PaneTabsOptions extends TabsProps {
  /**
   * Nested under another title-bar strip on the desktop (a Ticker Research tab), offer the choice as a
   * `QueryBar` view of this width instead of a second tab row.
   */
  queryBarWidth?: number;
}

export interface PaneTabs {
  /** What the body draws first: the `Tabs` row, or null while the chrome draws the strip. */
  strip: ReactNode;
  /** Body rows the strip takes, for content sized in rows: a query bar's taller chrome row on the desktop. */
  rows: number;
}

/** A pane's primary tab strip in one call. */
export function usePaneTabs(options: PaneTabsOptions | null): PaneTabs {
  const inHeader = usePaneHeaderTabs(options);
  const { nativePaneChrome } = useUiCapabilities();
  const depth = useNestedTabsDepth();
  // A pane's own strip drawn in its body (the terminal's) walks with h and l.
  useNestedViewKeys(options && !inHeader && depth > 0 ? options : null);
  if (!options || inHeader) return { strip: null, rows: 0 };
  const { queryBarWidth, ...tabs } = options;
  if (queryBarWidth !== undefined && nativePaneChrome) {
    const view = { value: tabs.activeValue ?? "", options: tabs.tabs, onChange: tabs.onSelect, start: depth === 1 };
    return {
      strip: <QueryBar width={queryBarWidth} view={view} />,
      rows: chromeBarRows(true),
    };
  }
  return { strip: <Tabs {...tabs} />, rows: 1 };
}

/** `{` and `}` on a focused nested strip with choices, cycling past either end. */
function useNestedViewKeys(options: PaneTabsOptions | null) {
  const bindings = useKeybindings();
  const previousKeys = bindings.actionsById.get("navigate-prev-view")?.chords.map(serializeKeyChord) ?? [];
  const nextKeys = bindings.actionsById.get("navigate-next-view")?.chords.map(serializeKeyChord) ?? [];
  const hint = previousKeys.length === 1 && nextKeys.length === 1 && previousKeys[0]!.length === 1 && nextKeys[0]!.length === 1
    ? previousKeys[0]! + nextKeys[0]!
    : [...previousKeys, ...nextKeys].join("/");
  const scopeActive = usePaneFooterScopeActive();
  const choices = options ? options.tabs.filter((tab) => !tab.disabled).length : 0;
  const owns = usePaneViewKeys(!!options?.focused && scopeActive && choices > 1);
  const latest = useRef(options);
  latest.current = options;
  const step = useCallback((direction: -1 | 1) => {
    const current = latest.current;
    const enabled = current?.tabs.filter((tab) => !tab.disabled) ?? [];
    if (!current || enabled.length < 2) return;
    const index = enabled.findIndex((tab) => tab.value === current.activeValue);
    const from = index >= 0 ? index : direction > 0 ? -1 : 0;
    current.onSelect(enabled[(from + direction + enabled.length) % enabled.length]!.value);
  }, []);
  const registrationId = `nested-view-keys:${useId()}`;
  usePaneFooter(registrationId, () => owns ? {
    order: VIEW_KEYS_FOOTER_ORDER,
    hints: hint ? [{ id: "nested-view", key: hint, label: "view", title: nextKeys.length ? "Next View" : "Previous View", onPress: () => step(nextKeys.length ? 1 : -1), besideOthers: true }] : [],
    keys: [
      ...previousKeys.map((key, index) => ({ id: `previous-view:${index}`, key, label: "", title: "Previous View", onPress: () => step(-1) })),
      ...nextKeys.map((key, index) => ({ id: `next-view:${index}`, key, label: "", title: "Next View", onPress: () => step(1) })),
    ],
  } : null, [owns, step, bindings]);
}
