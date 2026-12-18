import { afterEach, describe, expect, test } from "bun:test";
import { applyTheme, colors, getCurrentThemeId, getThemeColors, priceColor, shownPriceColor } from "./colors";
import {
  effectiveMarketDirectionColors,
  setRuntimeMarketDirectionColors,
  storedMarketDirectionColors,
} from "./market-direction-colors";

const originalTheme = getCurrentThemeId();

afterEach(() => {
  setRuntimeMarketDirectionColors("theme");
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

  test("display rounding chooses the sign before applying the preference", () => {
    const palette = getThemeColors("white");
    expect(shownPriceColor(-0.004, 2, palette, "red-up-green-down", "white")).toBe(palette.neutral);
    expect(shownPriceColor(0.004, 2, palette, "red-up-green-down", "white")).toBe(palette.neutral);
    expect(shownPriceColor(-0.005, 2, palette, "red-up-green-down", "white")).toBe(palette.positive);
    expect(shownPriceColor(0.005, 2, palette, "red-up-green-down", "white")).toBe(palette.negative);
  });

  test("the active preference moves market colours without changing system status tokens", () => {
    applyTheme("white");
    const white = getThemeColors("white");
    setRuntimeMarketDirectionColors("red-up-green-down");
    expect(priceColor(1)).toBe(white.negative);
    expect(priceColor(-1)).toBe(white.positive);
    expect(colors.positive).toBe(white.positive);
    expect(colors.negative).toBe(white.negative);

    applyTheme("colorblind");
    const colorblind = getThemeColors("colorblind");
    expect(priceColor(1)).toBe(colorblind.positive);
    expect(priceColor(-1)).toBe(colorblind.negative);

    applyTheme("white");
    setRuntimeMarketDirectionColors("theme");
    expect(priceColor(1)).toBe(white.positive);
    expect(priceColor(-1)).toBe(white.negative);
  });

  test("only the explicit non-default choice is stored", () => {
    expect(storedMarketDirectionColors("red-up-green-down")).toBe("red-up-green-down");
    for (const value of [undefined, null, "theme", "red-up", 1, {}]) {
      expect(storedMarketDirectionColors(value)).toBeUndefined();
    }
  });
});
