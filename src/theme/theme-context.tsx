import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import {
  colors,
  getCurrentThemeId,
  getThemeColors,
  syncTheme,
  type ThemeColors,
} from "./colors";
import type { InterfaceStyle, MarketDirectionColors } from "../types/config";
import { syncInterfaceStyle } from "./interface-style";

interface ThemeContextValue {
  themeId: string;
  colors: ThemeColors;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ themeId, marketDirectionColors, interfaceStyle, children }: {
  themeId: string;
  /**
   * The preference as the config has it, undefined for the default. Required, since every palette in the process
   * follows it: a provider that left it out would put the whole app back to the default.
   */
  marketDirectionColors: MarketDirectionColors | undefined;
  /** The style as the config has it, undefined for the default. Required for the same reason. */
  interfaceStyle: InterfaceStyle | undefined;
  children: ReactNode;
}) {
  syncTheme(themeId, marketDirectionColors ?? "theme");
  syncInterfaceStyle(interfaceStyle);
  // Views memoize charts and tints by the palette, so a new preference has to hand them a new one.
  const themeColors = useMemo(() => getThemeColors(themeId), [themeId, marketDirectionColors]);
  const value = useMemo(() => ({ themeId, colors: themeColors }), [themeColors, themeId]);
  const paintedColors = useRef(themeColors);
  useLayoutEffect(() => {
    if (paintedColors.current === themeColors) return;
    paintedColors.current = themeColors;
    // Hover transitions should not interpolate between two theme palettes.
    // Finish just color transitions after this commit's styles have landed,
    // before paint. Motion (including tab reorder and pane drag) is untouched.
    const documentLike = (globalThis as { document?: {
      getAnimations?: () => Array<{ transitionProperty?: string; finish(): void }>;
    } }).document;
    for (const transition of documentLike?.getAnimations?.() ?? []) {
      if (transition.transitionProperty && /color|fill|stroke|shadow/.test(transition.transitionProperty)) transition.finish();
    }
  }, [themeColors]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useThemeId(): string {
  return useContext(ThemeContext)?.themeId ?? getCurrentThemeId();
}

export function useThemeColors(): ThemeColors {
  return useContext(ThemeContext)?.colors ?? colors;
}
