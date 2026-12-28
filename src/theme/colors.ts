import { blendForContrast, blendForContrastOnSurfaces, blendHex, higherContrast, relativeLuminance } from "./color-utils";
import { getTheme, DEFAULT_THEME, type Theme } from "./themes";
import { marketTones, type MarketTones } from "./market-direction-colors";
import { hoverColour, inactiveSelectionColour, inactiveSelectionTextColour, placeholderColour, themeCssVariables } from "./ui-tokens";
import type { MarketDirectionColors } from "../types/config";

/** A theme as it is drawn: its own colours, and the two a market move takes under the reader's preference. */
export type ThemeColors = Readonly<Omit<Theme, "name" | "description"> & MarketTones>;

/** Which way round every palette puts the market's up and down, until `syncTheme` or `applyMarketDirectionColors` says otherwise. */
let currentMarketDirection: MarketDirectionColors = "theme";

export function getThemeColors(id: string, marketDirection: MarketDirectionColors = currentMarketDirection): ThemeColors {
  const { name: _name, description: _description, ...palette } = getTheme(id);
  return Object.freeze({ ...palette, ...marketTones(palette, id, marketDirection) });
}

/** Soft violet the AI section is tinted with, before per-theme contrast fixup. */
const ASSIST_ACCENT = "#a877ff";

let currentColors = getThemeColors(DEFAULT_THEME);

/** Compatibility facade for non-React formatting and rendering helpers. */
export const colors = new Proxy({ ...currentColors } as ThemeColors, {
  get: (_target, property) => currentColors[property as keyof ThemeColors],
  getOwnPropertyDescriptor: (_target, property) => ({
    configurable: true,
    enumerable: true,
    value: currentColors[property as keyof ThemeColors],
  }),
}) as ThemeColors;

let currentThemeId = DEFAULT_THEME;
let transientPreviewThemeId: string | null = null;
let cssThemeId: string | null = null;
let cssThemeDocument: unknown = null;

export function getCurrentThemeId(): string {
  return currentThemeId;
}

export function applyTheme(id: string): void {
  currentThemeId = id;
  currentColors = getThemeColors(id);
  syncThemeCssVariables();
}

export function previewTheme(id: string): void {
  transientPreviewThemeId = id;
  applyTheme(id);
}

export function clearTransientThemePreview(): void {
  transientPreviewThemeId = null;
}

/** Puts the market's up and down the other way round in the theme on screen, a previewed one included. */
export function applyMarketDirectionColors(marketDirection: MarketDirectionColors): void {
  if (marketDirection === currentMarketDirection) return;
  currentMarketDirection = marketDirection;
  currentColors = getThemeColors(currentThemeId);
}

export function syncTheme(id: string, marketDirection: MarketDirectionColors = currentMarketDirection): void {
  applyMarketDirectionColors(marketDirection);
  if (
    transientPreviewThemeId
    && currentThemeId === transientPreviewThemeId
    && id !== transientPreviewThemeId
  ) {
    syncThemeCssVariables();
    return;
  }
  transientPreviewThemeId = null;
  if (currentThemeId === id) {
    syncThemeCssVariables();
    return;
  }
  applyTheme(id);
}

export { blendHex, parseHex, relativeLuminance } from "./color-utils";

export function getChartIndicatorColor(index: number): string {
  const accent = higherContrast(colors.warning, colors.borderFocused, colors.bg);
  const indicatorColors = [
    colors.warning,
    blendHex(colors.borderFocused, colors.warning, 0.38),
    blendHex(colors.warning, colors.textBright, 0.42),
    blendHex(colors.borderFocused, colors.textBright, 0.38),
    colors.neutral,
    blendHex(colors.warning, colors.neutral, 0.52),
    blendHex(colors.borderFocused, colors.neutral, 0.46),
  ];
  const candidate = indicatorColors[((index % indicatorColors.length) + indicatorColors.length) % indicatorColors.length]!;
  const color = blendForContrast(
    candidate,
    colors.bg,
    higherContrast(accent, colors.textBright, colors.bg),
    3.6,
  );
  if (![colors.positive, colors.negative, colors.text].includes(color)) return color;
  return blendForContrast(blendHex(color, accent, 0.55), colors.bg, colors.textBright, 3.6);
}

/** Returns a hover background color derived from bg and selected */
export function hoverBg(palette: ThemeColors = colors): string {
  return hoverColour(palette);
}

/** The chosen row of a list or table in a pane that is not focused (ui-tokens `inactiveSelectionColour`). */
export function inactiveSelectedBg(palette: ThemeColors = colors): string {
  return inactiveSelectionColour(palette);
}

/**
 * Text on the inactive selection (`inactiveSelectedBg`): the row's own colour,
 * lifted where it would not read there (ui-tokens `inactiveSelectionTextColour`).
 */
export function inactiveSelectedText(color: string, palette: ThemeColors = colors): string {
  return inactiveSelectionTextColour(color, palette);
}

/**
 * Placeholder text in a field (ui-tokens `placeholderColour`); `surface` is
 * what the field sits on when that is not the page or a panel.
 */
export function placeholderText(palette: ThemeColors = colors, surface?: string): string {
  return placeholderColour(palette, surface);
}

/** Body-text contrast, which text on a hovered control keeps whatever the surface. */
const HOVER_TEXT_MIN_CONTRAST = 4.5;

/**
 * Text on a control under the pointer: the theme's bright text, which hovered buttons and table
 * actions light up to, pushed toward black or white only as far as `surface` needs for it to stay readable.
 */
export function hoverText(surface: string, palette: ThemeColors = colors): string {
  return blendForContrast(
    palette.textBright,
    surface,
    higherContrast("#ffffff", "#000000", surface),
    HOVER_TEXT_MIN_CONTRAST,
  );
}

function syncThemeCssVariables(): void {
  const documentLike = (globalThis as {
    document?: { documentElement?: { style?: { setProperty: (name: string, value: string) => void } } };
  }).document;
  const style = documentLike?.documentElement?.style;
  if (!style) return;
  if (cssThemeId === currentThemeId && cssThemeDocument === documentLike) return;
  cssThemeId = currentThemeId;
  cssThemeDocument = documentLike;
  for (const [name, value] of themeCssVariables(currentColors)) style.setProperty(name, value);
}

function isLightPalette(palette: ThemeColors): boolean {
  return relativeLuminance(palette.bg) > relativeLuminance(palette.text);
}

/**
 * How far a raised sheet stands off the page. A dark one lifts by getting lighter; a light one a step
 * darker would only turn grey, so it stays close to the page and lifts by its border and shadow.
 */
function sheetContrast(palette: ThemeColors): number {
  return isLightPalette(palette) ? 1.14 : 1.45;
}

export function commandBarBg(palette: ThemeColors = colors): string {
  const base = higherContrast(palette.commandBg, palette.panel, palette.bg);
  const accent = higherContrast(palette.textBright, palette.borderFocused, base);
  return blendForContrast(base, palette.bg, accent, sheetContrast(palette));
}

export function commandBarPanelBg(palette: ThemeColors = colors): string {
  if (isLightPalette(palette)) return blendHex(palette.bg, "#ffffff", 0.6);
  return blendHex(commandBarBg(palette), palette.panel, 0.28);
}

export function commandBarInputBg(palette: ThemeColors = colors): string {
  return blendHex(commandBarPanelBg(palette), palette.bg, 0.22);
}

export function commandBarSelectedBg(palette: ThemeColors = colors): string {
  const accent = higherContrast(palette.selectedText, palette.textBright, palette.selected);
  // On paper the tables' own selection already stands out.
  if (isLightPalette(palette)) return blendForContrast(palette.selected, commandBarPanelBg(palette), accent, 1.3);
  return blendForContrast(palette.selected, commandBarBg(palette), accent, 1.45);
}

export function commandBarHoverBg(palette: ThemeColors = colors): string {
  return blendHex(commandBarBg(palette), commandBarSelectedBg(palette), isLightPalette(palette) ? 0.3 : 0.45);
}

export function commandBarText(palette: ThemeColors = colors): string {
  const surfaces = [
    commandBarBg(palette),
    commandBarPanelBg(palette),
    commandBarInputBg(palette),
    commandBarHoverBg(palette),
  ] as const;
  const fallback = higherContrast("#ffffff", "#000000", surfaces[0]);
  return blendForContrastOnSurfaces(palette.text, surfaces, fallback, 5.4);
}

export function commandBarHeadingText(palette: ThemeColors = colors): string {
  const surfaces = [commandBarBg(palette), commandBarPanelBg(palette)] as const;
  const fallback = higherContrast("#ffffff", "#000000", surfaces[0]);
  return blendForContrastOnSurfaces(palette.textMuted, surfaces, fallback, 4.5);
}

export function commandBarSubtleText(palette: ThemeColors = colors): string {
  const surfaces = [
    commandBarBg(palette),
    commandBarPanelBg(palette),
    commandBarInputBg(palette),
    commandBarHoverBg(palette),
  ] as const;
  const fallback = higherContrast("#ffffff", "#000000", surfaces[0]);
  return blendForContrastOnSurfaces(palette.textDim, surfaces, fallback, 4.5);
}

/** Accent for the command bar's AI section. */
export function commandBarAccentText(palette: ThemeColors = colors): string {
  const surfaces = [commandBarBg(palette), commandBarPanelBg(palette)] as const;
  return blendForContrastOnSurfaces(
    ASSIST_ACCENT,
    surfaces,
    higherContrast("#000000", "#ffffff", surfaces[0]),
    4.5,
  );
}

/** Matched terms inside a result row's snippet. */
export function commandBarMatchText(palette: ThemeColors = colors): string {
  const surfaces = [
    commandBarBg(palette),
    commandBarPanelBg(palette),
    commandBarHoverBg(palette),
    commandBarSelectedBg(palette),
  ] as const;
  return blendForContrastOnSurfaces(
    palette.warning,
    surfaces,
    higherContrast("#ffffff", "#000000", surfaces[0]),
    4.5,
  );
}

export type CommandBarBadgeTone = "command" | "instrument" | "document" | "assist";

function commandBarBadgeHue(tone: CommandBarBadgeTone, palette: ThemeColors): string {
  if (tone === "instrument") return palette.warning;
  if (tone === "document") return palette.neutral;
  if (tone === "assist") return ASSIST_ACCENT;
  return palette.borderFocused;
}

/** Text-only tag left of a result label. */
export function commandBarBadgeText(tone: CommandBarBadgeTone, palette: ThemeColors = colors): string {
  const surfaces = [
    commandBarBg(palette),
    commandBarPanelBg(palette),
    commandBarHoverBg(palette),
    commandBarSelectedBg(palette),
  ] as const;
  const muted = blendHex(commandBarBadgeHue(tone, palette), commandBarSubtleText(palette), 0.4);
  return blendForContrastOnSurfaces(
    muted,
    surfaces,
    higherContrast("#ffffff", "#000000", surfaces[0]),
    4.5,
  );
}

export function commandBarSelectedText(palette: ThemeColors = colors): string {
  const base = commandBarSelectedBg(palette);
  const preferred = higherContrast(palette.selectedText, palette.text, base);
  const fallback = higherContrast(
    higherContrast(palette.textBright, palette.text, base),
    higherContrast("#ffffff", "#000000", base),
    base,
  );
  return blendForContrast(preferred, base, fallback, 4.5);
}

/**
 * Background for every pane body, docked, floating or popped out: the page itself, the one floor tables,
 * charts and text all sit on. Focus and elevation are the title bar's and the frame's to show, not the body's.
 */
export function paneBg(_focused: boolean, palette: ThemeColors = colors): string {
  return palette.bg;
}

/** @deprecated A floating pane's body is any pane's: use `paneBg`. */
export function floatingPaneBg(focused: boolean, palette: ThemeColors = colors): string {
  return paneBg(focused, palette);
}

/** Background for pane title bars */
export function paneTitleBg(focused: boolean, palette: ThemeColors = colors): string {
  if (focused) return blendHex(palette.bg, palette.borderFocused, 0.22);
  return blendHex(palette.panel, palette.border, 0.15);
}

/** Background for floating pane title bars */
export function floatingPaneTitleBg(focused: boolean, palette: ThemeColors = colors): string {
  if (focused) return blendHex(palette.bg, palette.borderFocused, 0.25);
  return blendHex(palette.panel, palette.border, 0.25);
}

/** Title text color for panes */
export function paneTitleText(focused: boolean, floating = false, palette: ThemeColors = colors): string {
  const background = floating ? floatingPaneTitleBg(focused, palette) : paneTitleBg(focused, palette);
  const preferred = focused
    ? higherContrast(palette.textBright, palette.headerText, background)
    : palette.textDim;
  const fallback = focused
    ? higherContrast(palette.text, "#f2f2f2", background)
    : higherContrast(palette.text, palette.textBright, background);
  return blendForContrast(preferred, background, fallback, focused ? 5.2 : 4.5);
}

/** The market's colour for a move: `marketUp` for a gain, `marketDown` for a loss, neutral for zero. */
export function priceColor(value: number, palette: ThemeColors = colors): string {
  if (value > 0) return palette.marketUp;
  if (value < 0) return palette.marketDown;
  return palette.neutral;
}

/**
 * `priceColor` for a figure as it is printed, to `digits` decimals: a move that
 * rounds to zero (0.00%, never -0.00%) is neutral, not red or green.
 */
export function shownPriceColor(value: number, digits: number, palette: ThemeColors = colors): string {
  return priceColor(Number(value.toFixed(digits)), palette);
}

const TONE_TINT = 0.18;

/** The background a tone tints, such as a ticker badge in its day's move or a price that moved since the user last looked. */
export function toneTintBg(tone: string, strength = 1, palette: ThemeColors = colors): string {
  return blendHex(palette.bg, tone, TONE_TINT * strength);
}

export { SERIES_COLORS, currentThemeColorSet } from "./series-colors";
