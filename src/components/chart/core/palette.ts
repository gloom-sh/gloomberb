import type { ChartColors } from "./types";
import { blendHex } from "../../../theme/color-utils";

interface ChartPaletteInput {
  bg: string;
  border: string;
  borderFocused: string;
  text: string;
  textDim: string;
  positive: string;
  negative: string;
  /** The market tones of `ThemeColors`; a palette without them draws gains in `positive` and losses in `negative`. */
  marketUp?: string;
  marketDown?: string;
}

export interface ResolvedChartPalette extends ChartColors {
  candleUp: string;
  candleDown: string;
  wickUp: string;
  wickDown: string;
}

/**
 * The colours of a static chart. `trend` is for a line that says which way its figure went, and takes the
 * market's tones; without one the line is only a series, and keeps the theme's own colour. Bars that say which
 * way they closed never take the line's colour: they are `candleUp` and `candleDown` (`staticBarColors`).
 */
export function resolveChartPalette(
  baseColors: ChartPaletteInput,
  trend?: "positive" | "negative" | "neutral",
): ResolvedChartPalette {
  const { marketUp = baseColors.positive, marketDown = baseColors.negative } = baseColors;
  const lineColor = trend === "positive" ? marketUp
    : trend === "negative" ? marketDown
      : trend === "neutral" ? baseColors.text
        : baseColors.positive;

  return {
    lineColor,
    fillColor: blendHex(baseColors.bg, lineColor, 0.22),
    volumeUp: blendHex(baseColors.bg, marketUp, 0.35),
    volumeDown: blendHex(baseColors.bg, marketDown, 0.35),
    gridColor: blendHex(baseColors.bg, baseColors.border, 0.55),
    crosshairColor: baseColors.borderFocused,
    bgColor: baseColors.bg,
    axisColor: baseColors.textDim,
    activeRangeColor: baseColors.text,
    inactiveRangeColor: blendHex(baseColors.bg, baseColors.textDim, 0.75),
    preMarketBgColor: blendHex(baseColors.bg, "#8a641f", 0.28),
    postMarketBgColor: blendHex(baseColors.bg, "#7a4624", 0.28),
    candleUp: marketUp,
    candleDown: marketDown,
    wickUp: blendHex(marketUp, baseColors.text, 0.35),
    wickDown: blendHex(marketDown, baseColors.text, 0.35),
  };
}

/** What a static chart draws a rising and a falling bar in: its palette's candle colours, else its one line colour. */
export function staticBarColors(
  colors: Pick<ResolvedChartPalette, "lineColor"> & Partial<Pick<ResolvedChartPalette, "candleUp" | "candleDown">>,
): { up: string; down: string } {
  return { up: colors.candleUp ?? colors.lineColor, down: colors.candleDown ?? colors.lineColor };
}

type MarketPalette = Required<Pick<ChartPaletteInput, "positive" | "negative" | "marketUp" | "marketDown">>;

/**
 * A chart whose bars are given the theme's own `positive` and `negative`, as a plugin older than the market tones
 * gives them, means a rise and a fall by them. Any other colour is the chart's own, and stays.
 */
export function risingBarColor(color: string, theme: MarketPalette): string {
  return color === theme.positive ? theme.marketUp : color;
}

export function fallingBarColor(color: string | undefined, theme: MarketPalette): string {
  return color === undefined || color === theme.negative ? theme.marketDown : color;
}
