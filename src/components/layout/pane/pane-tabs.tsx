import type { ReactNode } from "react";
import { useUiCapabilities } from "../../../ui";
import { QueryBar } from "../../ui/query-bar";
import { Tabs, type TabsProps } from "../../ui/tabs";
import { useNestedTabsDepth, usePaneHeaderTabs } from "./header-tabs";
import { chromeBarRows } from "./sizing";
import { usePaneViewNavigation } from "./view-keys";

export interface PaneTabsOptions extends TabsProps {
  /**
   * Nested under another title-bar strip on the desktop (a Ticker Research tab), offer the choice as a
   * `QueryBar` view of this width instead of a second tab row.
   */
  queryBarWidth?: number;
  navigationLabel?: string;
}

export interface PaneTabs {
  /** What the body draws first: the `Tabs` row, or null while the chrome draws the strip. */
  strip: ReactNode;
  /** Body rows the strip takes, for content sized in rows: a query bar's taller chrome row on the desktop. */
  rows: number;
}

/** A pane's primary tab strip in one call. */
export function usePaneTabs(options: PaneTabsOptions | null): PaneTabs {
  const inHeader = usePaneHeaderTabs(options?.viewNavigation ? { ...options, keyboardNavigation: false } : options);
  const { nativePaneChrome } = useUiCapabilities();
  const depth = useNestedTabsDepth();
  const nested = !inHeader && (depth > 0 || (nativePaneChrome && options?.queryBarWidth !== undefined));
  usePaneViewNavigation(options?.focused && (nested || options.viewNavigation) ? {
    value: options.activeValue,
    options: options.tabs,
    onChange: options.onSelect,
    label: options.navigationLabel ?? options.viewNavigation,
  } : null, "tabs", true);
  if (!options || inHeader) return { strip: null, rows: 0 };
  const { queryBarWidth, navigationLabel, viewNavigation, ...tabs } = options;
  if (queryBarWidth !== undefined && nativePaneChrome) {
    const view = { value: tabs.activeValue ?? "", options: tabs.tabs, onChange: tabs.onSelect, start: depth === 1, navigation: false as const, label: navigationLabel };
    return {
      strip: <QueryBar width={queryBarWidth} view={view} />,
      rows: chromeBarRows(true),
    };
  }
  return { strip: <Tabs {...tabs} keyboardNavigation={nested || viewNavigation ? false : tabs.keyboardNavigation} />, rows: 1 };
}
