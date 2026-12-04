import { blendHex, commandBarPanelBg, type ThemeColors } from "../../../theme/colors";
import { RADIUS, SPACE } from "../../../theme/ui-tokens";

/**
 * Desktop metrics for the command surface, which is one control in two boxes: the header input on top,
 * the sheet hanging under it.
 */
export const NATIVE_COMMAND_SURFACE = {
  paddingXPx: SPACE.lg,
  paddingYPx: SPACE.lg,
  radiusPx: RADIUS.lg,
  /** The one elevation every floating surface casts (styles.css `--gloom-elevation`). */
  shadow: "var(--gloom-elevation)",
} as const;

/** Hairline around the surface. */
export function nativeCommandSurfaceBorder(palette: ThemeColors): string {
  return blendHex(commandBarPanelBg(palette), palette.textBright, 0.16);
}
