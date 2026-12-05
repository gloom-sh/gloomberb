import type { ButtonProps } from "../../../components/ui/button";
import { blendHex, colors, type ThemeColors } from "../../../theme/colors";
import { filledButtonForeground } from "../../../theme/tone-contrast";
import { RADIUS, controlBorderColour } from "../../../theme/ui-tokens";

/** Buttons, fields, selects and list cards (docs/pane-conventions.md, "Tokens"). */
export const CONTROL_RADIUS = RADIUS.md;

/** The border of a control and of a floating surface: `--gloom-control-border`. */
export function panelBorder(palette: ThemeColors = colors): string {
  return controlBorderColour(palette);
}

export function panelFill(palette: ThemeColors = colors): string {
  return blendHex(palette.panel, palette.bg, 0.22);
}

export function subtlePanelFill(palette: ThemeColors = colors): string {
  return blendHex(palette.panel, palette.bg, 0.42);
}

export function selectedPanelFill(palette: ThemeColors = colors): string {
  return blendHex(palette.selected, palette.bg, 0.42);
}

/** A control's border: the accent while it has focus or is chosen, the control border otherwise. */
export function controlBorderColor(focused = false, active = false, palette: ThemeColors = colors): string {
  if (active || focused) return palette.borderFocused;
  return controlBorderColour(palette);
}

/** The four buttons. */
export function buttonPalette(
  props: Pick<ButtonProps, "variant" | "active" | "disabled" | "tone">,
  palette: ThemeColors = colors,
) {
  if (props.variant === "quiet") return {
    fg: props.disabled ? palette.textMuted : props.active ? palette.textBright : palette.textDim,
    bg: props.active ? selectedPanelFill(palette) : "transparent",
    border: "transparent",
  };
  if (props.variant === "plain" || props.variant === "ghost") {
    return {
      fg: props.disabled ? palette.textMuted : props.active ? palette.textBright : palette.textDim,
      bg: "transparent",
      border: "transparent",
    };
  }
  if (props.disabled) {
    return {
      fg: palette.textMuted,
      bg: "transparent",
      border: controlBorderColour(palette),
    };
  }
  if (props.tone && props.variant === "primary") return { fg: filledButtonForeground(palette[props.tone], palette), bg: palette[props.tone], border: props.active ? palette.textBright : palette[props.tone] };
  if (props.active) {
    return {
      fg: palette.selectedText,
      bg: palette.selected,
      border: palette.borderFocused,
    };
  }

  switch (props.variant) {
    case "primary":
      return {
        fg: filledButtonForeground(palette.borderFocused, palette),
        bg: palette.borderFocused,
        border: palette.borderFocused,
      };
    case "danger":
      return {
        fg: filledButtonForeground(palette.negative, palette),
        bg: palette.negative,
        border: palette.negative,
      };
    case "secondary":
    default:
      return {
        fg: palette.text,
        bg: "transparent",
        border: controlBorderColour(palette),
      };
  }
}
