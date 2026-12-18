import type { MarketDirectionColors } from "../types/config";
import { themeKeysDirection } from "./themes";

/** The colour roles market direction reads; any theme palette satisfies this. */
export interface MarketDirectionPalette {
  readonly positive: string;
  readonly negative: string;
  readonly neutral: string;
}

let runtimePreference: MarketDirectionColors = "theme";

/** The stored value to keep in config.json; the default `"theme"` is omitted. */
export function storedMarketDirectionColors(value: unknown): MarketDirectionColors | undefined {
  return value === "red-up-green-down" ? "red-up-green-down" : undefined;
}

/** Applies the local display preference; invalid or missing values mean "follow the theme". */
export function setRuntimeMarketDirectionColors(preference: unknown): void {
  runtimePreference = storedMarketDirectionColors(preference) ?? "theme";
}

export function runtimeMarketDirectionPreference(): MarketDirectionColors {
  return runtimePreference;
}

/**
 * The convention a theme actually uses for market direction. Colour-blind-safe
 * themes keep their blue and vermilion tones even when the preference asks for
 * red-up/green-down, so a display preference cannot silently make them unsafe.
 */
export function effectiveMarketDirectionColors(
  preference: MarketDirectionColors | undefined,
  themeId: string,
): MarketDirectionColors {
  if (preference !== "red-up-green-down") return "theme";
  return themeKeysDirection(themeId) ? "theme" : "red-up-green-down";
}

/**
 * A move's colour: theme tones by default, swapped for market direction when
 * chosen. Zero stays neutral. This is for market moves only; system state
 * colours continue to read the theme's positive/negative tokens directly.
 */
export function marketDirectionColor(
  value: number,
  palette: MarketDirectionPalette,
  preference: MarketDirectionColors | undefined,
  themeId: string,
): string {
  if (value > 0) {
    return effectiveMarketDirectionColors(preference, themeId) === "red-up-green-down"
      ? palette.negative
      : palette.positive;
  }
  if (value < 0) {
    return effectiveMarketDirectionColors(preference, themeId) === "red-up-green-down"
      ? palette.positive
      : palette.negative;
  }
  return palette.neutral;
}
