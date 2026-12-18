import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import {
  colors,
  getCurrentThemeId,
  getThemeColors,
  syncTheme,
  type ThemeColors,
} from "./colors";
import { effectiveMarketDirectionColors, setRuntimeMarketDirectionColors } from "./market-direction-colors";
import type { MarketDirectionColors } from "../types/config";

interface ThemeContextValue {
  themeId: string;
  colors: ThemeColors;
  marketDirectionColors: MarketDirectionColors;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({
  themeId,
  marketDirectionColors = "theme",
  children,
}: {
  themeId: string;
  marketDirectionColors?: MarketDirectionColors;
  children: ReactNode;
}) {
  syncTheme(themeId);
  setRuntimeMarketDirectionColors(marketDirectionColors);
  const effectiveDirectionColors = effectiveMarketDirectionColors(marketDirectionColors, themeId);
  // Callers memoize colours and chart scales by palette identity. A fresh
  // frozen palette when direction colours change invalidates those caches
  // without making system status tokens follow the market preference.
  const themeColors = useMemo(() => getThemeColors(themeId), [themeId, effectiveDirectionColors]);
  const value = useMemo(
    () => ({ themeId, colors: themeColors, marketDirectionColors: effectiveDirectionColors }),
    [themeColors, themeId, effectiveDirectionColors],
  );
  const paintedTheme = useRef(themeId);
  useLayoutEffect(() => {
    if (paintedTheme.current === themeId) return;
    paintedTheme.current = themeId;
    // Hover transitions should not interpolate between two theme palettes.
    // Finish just color transitions after this commit's styles have landed,
    // before paint. Motion (including tab reorder and pane drag) is untouched.
    const documentLike = (globalThis as { document?: {
      getAnimations?: () => Array<{ transitionProperty?: string; finish(): void }>;
    } }).document;
    for (const transition of documentLike?.getAnimations?.() ?? []) {
      if (transition.transitionProperty && /color|fill|stroke|shadow/.test(transition.transitionProperty)) transition.finish();
    }
  }, [themeId]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useThemeId(): string {
  return useContext(ThemeContext)?.themeId ?? getCurrentThemeId();
}

export function useThemeColors(): ThemeColors {
  return useContext(ThemeContext)?.colors ?? colors;
}
