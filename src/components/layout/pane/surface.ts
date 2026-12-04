import { createContext, useContext } from "react";

/** The body color of the pane a component renders in. */
export const PaneSurfaceContext = createContext<string | null>(null);

export function usePaneSurface(): string | null {
  return useContext(PaneSurfaceContext);
}

/**
 * A chart's background: an explicit color wins, except the theme's own background, which callers pass
 * only because it was the default.
 */
export function chartSurfaceBackground(
  requested: string | null | undefined,
  themeBackground: string,
  paneSurface: string | null,
): string {
  if (requested && requested.toLowerCase() !== themeBackground.toLowerCase()) return requested;
  return paneSurface ?? requested ?? themeBackground;
}
