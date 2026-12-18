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
} from "./colors";
import {
  effectiveMarketDirectionColors,
  storedMarketDirectionColors,
} from "./market-direction-colors";

const originalTheme = getCurrentThemeId();

afterEach(() => {
  applyTheme(originalTheme);
});

describe("market direction colour preference", () => {
  test("the theme convention keeps each theme's directional tones", () => {
    const palette = getThemeColors("white");
    expect(priceColor(1, palette, "theme", "white")).toBe(palette.positive);
    expect(priceColor(-1, palette, "theme", "white")).toBe(palette.negative);
    expect(priceColor(0, palette, "theme", "white")).toBe(palette.neutral);
    expect(priceColor(Number.NaN, palette, "theme", "white")).toBe(palette.neutral);
  });

  test("red-up-green-down swaps the market tones on regular themes", () => {
    for (const id of ["white", "paper", "dracula", "nord"]) {
      const palette = getThemeColors(id);
      expect(priceColor(1, palette, "red-up-green-down", id), `${id} gains`).toBe(palette.negative);
      expect(priceColor(-1, palette, "red-up-green-down", id), `${id} losses`).toBe(palette.positive);
      expect(priceColor(0, palette, "red-up-green-down", id), `${id} zero`).toBe(palette.neutral);
    }
  });

  test("colour-blind-safe themes retain their safe blue and vermilion tones", () => {
    for (const id of ["colorblind", "colorblind-light", "high-contrast"]) {
      const palette = getThemeColors(id);
      expect(effectiveMarketDirectionColors("red-up-green-down", id), id).toBe("theme");
      expect(priceColor(1, palette, "red-up-green-down", id), `${id} gains`).toBe(palette.positive);
      expect(priceColor(-1, palette, "red-up-green-down", id), `${id} losses`).toBe(palette.negative);
    }
    expect(effectiveMarketDirectionColors("red-up-green-down", "white")).toBe("red-up-green-down");
    expect(effectiveMarketDirectionColors("theme", "white")).toBe("theme");
  });

  test("an explicit palette keeps its own theme identity instead of inheriting the active theme", () => {
    applyTheme("white");
    for (const id of ["colorblind", "colorblind-light", "high-contrast"]) {
      const palette = getThemeColors(id);
      expect(priceColor(1, palette, "red-up-green-down"), id).toBe(palette.positive);
      expect(priceColor(-1, palette, "red-up-green-down"), id).toBe(palette.negative);
      expect(shownPriceColor(0.005, 2, palette, "red-up-green-down"), id).toBe(palette.positive);
    }
    const white = getThemeColors("white");
    expect(priceColor(1, white, "red-up-green-down")).toBe(white.negative);
    expect(priceColor(1, getThemeColors("colorblind"), "theme")).toBe(getThemeColors("colorblind").positive);
  });

  test("theme preview, cancel and commit keep colour-blind-safe tones", () => {
    applyTheme("white");

    previewTheme("colorblind");
    const safe = getThemeColors("colorblind");
    expect(priceColor(1, colors, "red-up-green-down")).toBe(safe.positive);
    expect(priceColor(1, safe, "red-up-green-down")).toBe(safe.positive);

    clearTransientThemePreview();
    applyTheme("white");
    const white = getThemeColors("white");
    expect(priceColor(1, colors, "red-up-green-down")).toBe(white.negative);
    expect(priceColor(-1, colors, "red-up-green-down")).toBe(white.positive);

    previewTheme("colorblind-light");
    const safeLight = getThemeColors("colorblind-light");
    expect(priceColor(1, colors, "red-up-green-down")).toBe(safeLight.positive);
    clearTransientThemePreview();
    syncTheme("colorblind-light");
    expect(priceColor(1, colors, "red-up-green-down")).toBe(safeLight.positive);
    expect(priceColor(-1, colors, "red-up-green-down")).toBe(safeLight.negative);
  });

  test("display rounding chooses the sign before applying the preference", () => {
    const palette = getThemeColors("white");
    expect(shownPriceColor(-0.004, 2, palette, "red-up-green-down", "white")).toBe(palette.neutral);
    expect(shownPriceColor(0.004, 2, palette, "red-up-green-down", "white")).toBe(palette.neutral);
    expect(shownPriceColor(-0.005, 2, palette, "red-up-green-down", "white")).toBe(palette.positive);
    expect(shownPriceColor(0.005, 2, palette, "red-up-green-down", "white")).toBe(palette.negative);
  });

  test("unadopted callers keep the theme convention until a surface opts in", () => {
    applyTheme("white");
    const white = getThemeColors("white");
    expect(priceColor(1)).toBe(white.positive);
    expect(priceColor(-1)).toBe(white.negative);
    expect(shownPriceColor(0.005, 2)).toBe(white.positive);
    expect(effectiveMarketDirectionColors("red-up-green-down", "white")).toBe("red-up-green-down");
    expect(priceColor(1, white, "red-up-green-down", "white")).toBe(white.negative);
    expect(colors.positive).toBe(white.positive);
    expect(colors.negative).toBe(white.negative);
  });

  test("only the explicit non-default choice is stored", () => {
    expect(storedMarketDirectionColors("red-up-green-down")).toBe("red-up-green-down");
    for (const value of [undefined, null, "theme", "red-up", 1, {}]) {
      expect(storedMarketDirectionColors(value)).toBeUndefined();
    }
  });
});
