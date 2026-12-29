import { afterEach, describe, expect, test } from "bun:test";
import {
  applyTheme,
  clearTransientThemePreview,
  colors,
  getCurrentThemeId,
  getThemeColors,
  previewTheme,
  priceColor,
  shownPriceColor,
  syncTheme,
  type ThemeColors,
} from "./colors";
import { fallingBarColor, resolveChartPalette, risingBarColor, staticBarColors } from "../components/chart/core/palette";
import { resolveHeatCellColors, resolveHeatmapTileColors } from "./heat-colors";
import {
  configMarketDirectionColors,
  effectiveMarketDirectionColors,
  storedMarketDirectionColors,
} from "./market-direction-colors";
import { listThemes } from "./themes";
import type { MarketDirectionColors } from "../types/config";

const COLOUR_BLIND_SAFE = ["colorblind", "colorblind-light", "high-contrast"];
const originalTheme = getCurrentThemeId();

/** A theme's palette under a preference, whatever theme is on screen. */
function paletteFor(id: string, preference: MarketDirectionColors): ThemeColors {
  syncTheme(getCurrentThemeId(), preference);
  return getThemeColors(id);
}

afterEach(() => {
  clearTransientThemePreview();
  syncTheme(originalTheme, "theme");
});

describe("market direction colour preference", () => {
  test("a theme draws the market in its own positive and negative by default", () => {
    for (const { id } of listThemes()) {
      const palette = getThemeColors(id);
      expect([palette.marketUp, palette.marketDown], id).toEqual([palette.positive, palette.negative]);
      expect([priceColor(1, palette), priceColor(-1, palette)], id).toEqual([palette.positive, palette.negative]);
      expect([priceColor(0, palette), priceColor(Number.NaN, palette)], id).toEqual([palette.neutral, palette.neutral]);
    }
  });

  test("red up and green down swaps the market's tones and leaves good and bad news alone", () => {
    for (const { id } of listThemes()) {
      const own = paletteFor(id, "theme");
      const palette = paletteFor(id, "red-up-green-down");
      const swapped = !COLOUR_BLIND_SAFE.includes(id);
      expect([palette.marketUp, palette.marketDown], id).toEqual(swapped ? [own.negative, own.positive] : [own.positive, own.negative]);
      expect([palette.positive, palette.negative, palette.neutral], id).toEqual([own.positive, own.negative, own.neutral]);
      expect(effectiveMarketDirectionColors("red-up-green-down", id), id).toBe(swapped ? "red-up-green-down" : "theme");
    }
  });

  test("a spread copy of a palette keeps the tones it was made with, whatever theme is on screen", () => {
    syncTheme("white", "red-up-green-down");
    const safe = { ...getThemeColors("colorblind"), text: "#123456" };
    expect([priceColor(1, safe), priceColor(-1, safe)]).toEqual([safe.positive, safe.negative]);
    const white = { ...getThemeColors("white") };
    applyTheme("colorblind");
    expect([priceColor(1, white), priceColor(-1, white)]).toEqual([white.negative, white.positive]);
  });

  test("switching it repaints the theme on screen, a previewed one included, and comes back", () => {
    applyTheme("white");
    const white = paletteFor("white", "theme");
    syncTheme("white", "red-up-green-down");
    expect([colors.marketUp, colors.marketDown]).toEqual([white.negative, white.positive]);

    previewTheme("colorblind");
    const safe = getThemeColors("colorblind");
    expect([colors.marketUp, colors.marketDown]).toEqual([safe.positive, safe.negative]);
    // The config still says white while the picker shows another theme.
    syncTheme("white", "red-up-green-down");
    expect([colors.bg, colors.marketUp]).toEqual([safe.bg, safe.positive]);

    previewTheme("nord");
    const nord = getThemeColors("nord");
    expect([colors.marketUp, colors.marketDown]).toEqual([nord.negative, nord.positive]);
    syncTheme("white", "theme");
    expect([colors.bg, colors.marketUp, colors.marketDown]).toEqual([nord.bg, nord.positive, nord.negative]);

    clearTransientThemePreview();
    syncTheme("white", "theme");
    expect([colors.marketUp, colors.marketDown]).toEqual([white.positive, white.negative]);
  });

  test("a move that prints as zero is neutral either way round", () => {
    const palette = paletteFor("white", "red-up-green-down");
    expect([-0.004, 0.004, -0.005, 0.005].map((value) => shownPriceColor(value, 2, palette)))
      .toEqual([palette.neutral, palette.neutral, palette.marketDown, palette.marketUp]);
  });

  test("heat colours trade their two ends and keep the flat middle", () => {
    for (const { id } of listThemes()) {
      const own = paletteFor(id, "theme");
      const swapped = paletteFor(id, "red-up-green-down");
      const flip = COLOUR_BLIND_SAFE.includes(id) ? 1 : -1;
      for (const move of [3, 0.8, 0, -0.8, -3]) {
        expect(resolveHeatmapTileColors(move, swapped), `${id} ${move}`).toEqual(resolveHeatmapTileColors(move * flip + 0, own));
      }
    }
    syncTheme("white", "theme");
    const [gain, loss] = [0.7, -0.7].map((value) => resolveHeatCellColors(value));
    syncTheme("white", "red-up-green-down");
    expect([-0.7, 0.7].map((value) => resolveHeatCellColors(value))).toEqual([gain!, loss!]);
  });

  test("a chart's rising and falling bars differ and trade places in every theme, whatever its line shows", () => {
    for (const { id } of listThemes()) {
      const own = getThemeColors(id);
      for (const preference of ["theme", "red-up-green-down"] as const) {
        const palette = paletteFor(id, preference);
        const swapped = preference === "red-up-green-down" && !COLOUR_BLIND_SAFE.includes(id);
        const expected = swapped ? { up: own.negative, down: own.positive } : { up: own.positive, down: own.negative };
        expect(expected.up, id).not.toBe(expected.down);
        for (const trend of [undefined, "positive", "negative", "neutral"] as const) {
          expect(staticBarColors(resolveChartPalette(palette, trend)), `${id} ${preference} ${trend}`).toEqual(expected);
        }
        // A plugin's own bars in `colors.positive`, with or without a falling colour of the theme beside it.
        const bars = [undefined, palette.negative, palette.marketDown].map((down) => ({
          up: risingBarColor(palette.positive, palette), down: fallingBarColor(down, palette),
        }));
        expect(bars, `${id} ${preference}`).toEqual([expected, expected, expected]);
        expect(risingBarColor(palette.marketUp, palette), id).toBe(expected.up);
      }
      syncTheme(getCurrentThemeId(), "theme");
    }
    const palette = paletteFor("white", "red-up-green-down");
    expect([risingBarColor("#123456", palette), fallingBarColor("#654321", palette)]).toEqual(["#123456", "#654321"]);
    expect(staticBarColors({ lineColor: "#123456" })).toEqual({ up: "#123456", down: "#123456" });
  });

  test("a command follows the theme the app shows wherever the config alone says which", () => {
    const answer = (theme: string, dark?: string, light?: string) => configMarketDirectionColors({
      theme, marketDirectionColors: "red-up-green-down", ...(dark && light ? { systemThemes: { dark, light } } : {}),
    });
    expect([answer("white"), answer("colorblind")]).toEqual(["red-up-green-down", "theme"]);
    // The theme last picked is not shown while the app matches the system: both of the pair decide.
    expect([answer("white", "high-contrast", "colorblind-light"), answer("colorblind", "nord", "paper")]).toEqual(["theme", "red-up-green-down"]);
    // One of each: the look is not known here, so the theme last picked decides.
    expect([answer("paper", "colorblind", "paper"), answer("colorblind", "colorblind", "paper")]).toEqual(["red-up-green-down", "theme"]);
    expect(configMarketDirectionColors({ theme: "white" })).toBe("theme");
  });

  test("only the explicit non-default choice is stored", () => {
    expect(storedMarketDirectionColors("red-up-green-down")).toBe("red-up-green-down");
    for (const value of [undefined, null, "theme", "red-up", 1, {}]) {
      expect(storedMarketDirectionColors(value)).toBeUndefined();
    }
  });
});
