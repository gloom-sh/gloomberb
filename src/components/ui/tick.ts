import type { ThemeColors } from "../../theme/colors";
import { blendHex } from "../../theme/color-utils";

/** Which way a price that just changed moved. */
export type PriceTick = "up" | "down";

/** How long a changed price keeps its wash. */
export const TICK_MS = 500;
const TICK_WASH = 0.32;

/** A figure's background for the moment after it moved: its surface washed in the direction's colour. */
export function tickBg(tick: PriceTick, surface: string, colors: ThemeColors): string {
  return blendHex(surface, tick === "up" ? colors.marketUp : colors.marketDown, TICK_WASH);
}

/** The desktop's wash, which fades to whatever the element's own background is (`gloom-tick` in styles.css). */
export function tickStyle(tick: PriceTick, surface: string, colors: ThemeColors): Record<string, string> {
  return { "--gloom-tick": tickBg(tick, surface, colors), animation: `gloom-tick ${TICK_MS}ms ease-out` };
}

/** The props of a text that shows ticks, over the pane's own background. */
export function tickTextProps(tick: PriceTick | undefined, desktop: boolean, colors: ThemeColors, style?: Record<string, string | number | undefined>) {
  if (desktop) return { style: tick ? { ...style, borderRadius: "var(--gloom-radius-sm)", ...tickStyle(tick, colors.bg, colors) } : style };
  return tick ? { bg: tickBg(tick, colors.bg, colors) } : {};
}
