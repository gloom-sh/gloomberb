import type { AppConfig, MarketDirectionColors } from "../types/config";
import { themeKeysDirection, type Theme } from "./themes";

/**
 * The colours of a market move: `marketUp` for a gain, a buy, a call, a beat, `marketDown` for the other side.
 * They are the theme's `positive` and `negative`, the other way round once a person asks for red up and green
 * down, so `positive` and `negative` themselves always mean good and bad: connected, saved, failed.
 */
export interface MarketTones {
  marketUp: string;
  marketDown: string;
}

/** The stored value to keep in config.json; the default `"theme"` is omitted. */
export function storedMarketDirectionColors(value: unknown): MarketDirectionColors | undefined {
  return value === "red-up-green-down" ? "red-up-green-down" : undefined;
}

/** The config with the preference: `"theme"`, the default, leaves nothing behind. */
export function withMarketDirectionColors(config: AppConfig, preference: MarketDirectionColors): AppConfig {
  const { marketDirectionColors: _previous, ...rest } = config;
  const stored = storedMarketDirectionColors(preference);
  return stored ? { ...rest, marketDirectionColors: stored } : rest;
}

/**
 * The convention a theme draws the market in. The colour-blind-safe themes keep their blue and vermilion: a
 * person who reads red as a gain picked those two apart from red and green, and a chart keys them with ▲▼.
 */
export function effectiveMarketDirectionColors(
  preference: MarketDirectionColors | undefined,
  themeId: string,
): MarketDirectionColors {
  return preference === "red-up-green-down" && !themeKeysDirection(themeId) ? "red-up-green-down" : "theme";
}

/** A theme's market tones under a preference: the one place the two are put together. */
export function marketTones(
  theme: Pick<Theme, "positive" | "negative">,
  themeId: string,
  preference: MarketDirectionColors | undefined,
): MarketTones {
  return effectiveMarketDirectionColors(preference, themeId) === "red-up-green-down"
    ? { marketUp: theme.negative, marketDown: theme.positive }
    : { marketUp: theme.positive, marketDown: theme.negative };
}
