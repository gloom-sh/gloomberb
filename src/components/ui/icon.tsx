import { type ComponentType } from "react";
import { Box, Text, useUiHost } from "../../ui";
import { useThemeColors } from "../../theme/theme-context";
import { useRemoteUiNode, useRemoteUiScope } from "../../remote/semantic-tree";
import { useFocusOwningPane } from "../../state/app/context";
import { t } from "../../i18n";

export type IconName =
  | "open"
  | "more"
  | "help"
  | "info"
  | "close"
  | "zap"
  | "chart"
  | "overview"
  | "quote"
  | "sqrt"
  | "bell"
  | "marker"
  | "lock"
  | "warning"
  | "back"
  | "chevron-down"
  | "chevron-right"
  | "search"
  | "plus"
  | "check"
  | "minimize"
  | "maximize"
  | "restore"
  | "cloud"
  | "sound-on"
  | "sound-off"
  | "play"
  | "pause"
  | "user"
  | "sort-up"
  | "sort-down"
  | "grip"
  | "image"
  | "thumbs-up"
  | "thumbs-down"
  | "ask"
  | "bot"
  | "team"
  | "pro"
  | "clock"
  | "edit"
  | "mail"
  | "reply"
  | "react"
  | "sidebar"
  | "send"
  | "stop";

/** Terminal glyph for each icon; the desktop host draws SVG. */
export const ICON_GLYPHS: Record<IconName, string> = {
  open: "↗",
  more: "...",
  help: "?",
  // What a thing does with your data, said in full on a press.
  info: "i",
  close: "x",
  // Live data, and nothing else: the live-streaming quick setting.
  zap: "⚡",
  chart: "↗",
  overview: "▤",
  quote: "“",
  sqrt: "√",
  // A notice the pane sends you (an alert), and a reading marked over the data (the current IV on a volatility history).
  bell: "⍾",
  marker: "⌖",
  lock: "🔒",
  warning: "⚠",
  back: "←",
  "chevron-down": "▾",
  "chevron-right": "›",
  search: "/",
  plus: "+",
  check: "✓",
  minimize: "_",
  maximize: "□",
  restore: "❐",
  cloud: "☁",
  "sound-on": "◖)",
  "sound-off": "◖·",
  play: "▸",
  pause: "‖",
  user: "@",
  "sort-up": "▲",
  "sort-down": "▼",
  grip: "::",
  image: "▣",
  // Votes rather than emoji: an emoji keeps its own colours, so it could not
  // show which thumb is chosen.
  "thumbs-up": "+1",
  "thumbs-down": "-1",
  // Ask Gloom: a four-point spark.
  ask: "✦",
  // Who someone is in chat: a bot's square face, the Gloom mark (a core in a ring) for the team, a gem for Pro.
  bot: "⍠",
  team: "◉",
  pro: "◊",
  // Time, for data that arrives late (a delayed quote).
  clock: "◷",
  edit: "✎",
  // A message written to you (a DM): text presentation, one cell.
  mail: "✉",
  // Answer a message, and add a reaction to it: the keys that do it, Enter's return symbol and the plus.
  reply: "⏎",
  react: "+",
  // A list beside the page that folds away, and a question's two ends: send it, stop its answer.
  sidebar: "◧",
  send: "↑",
  stop: "■",
};

export interface IconProps {
  name: IconName;
  /** Pixel size on the desktop; the terminal draws one glyph. */
  size?: number;
  color?: string;
  /** Desktop: takes its row's full height and draws in the middle of it. */
  fullHeight?: boolean;
}

/** One glyph from the app's icon set. */
export function Icon({ name, size = 12, color, fullHeight }: IconProps) {
  const colors = useThemeColors();
  const HostIcon = useUiHost().Icon as ComponentType<IconProps> | undefined;
  if (HostIcon) return <HostIcon name={name} size={size} color={color} fullHeight={fullHeight} />;
  return <Text fg={color ?? colors.textDim} selectable={false}>{ICON_GLYPHS[name]}</Text>;
}

/** What a press hands back: where it happened, so a menu can open from the button. */
export interface IconButtonPressEvent {
  target?: unknown;
  pixelX?: number;
  pixelY?: number;
  button?: number;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface IconButtonProps {
  icon: IconName;
  /** Accessible name. Also the tooltip unless `title` is given. */
  label: string;
  /** Tooltip when it should say more than the name (a count, a state). */
  title?: string;
  /** Key that triggers the same action, announced to assistive tech and named in the tooltip. */
  shortcut?: string;
  /** The press opens a menu or dialog. */
  hasPopup?: "menu" | "dialog";
  /** The menu or dialog it opens is open. */
  expanded?: boolean;
  onPress?: (event?: IconButtonPressEvent) => void;
  /** Toggle state for a pressed/unpressed icon (quick settings). */
  pressed?: boolean;
  color?: string;
  disabled?: boolean;
  size?: number;
  /** Keep the press from also reaching a row or header behind the button. */
  stopPropagation?: boolean;
  /** The pointer moved onto or off it. */
  onHoverChange?: (hovered: boolean) => void;
  /** Desktop and web: its tooltip, saying `title`, stayed up long enough to be read, not one a pointer passed over. */
  onTitleRead?: (title: string) => void;
  /**
   * Desktop: while keyboard focus is on it, show its tooltip text beside it in the tooltip surface,
   * since a tooltip shows only under the pointer.
   */
  focusLabel?: boolean;
}

/** Marks a row of icon buttons whose `focusLabel` goes beside the whole row, not over the icons next to the focused one. */
export const ICON_GROUP_ATTRIBUTE = "data-gloom-icon-group";

/** The one icon-only button: pane header actions, footer indicators, dialog close, window controls. */
export function IconButton({
  icon,
  label: rawLabel,
  title,
  shortcut,
  hasPopup,
  expanded,
  onPress,
  pressed,
  color,
  disabled = false,
  size = 12,
  stopPropagation = true,
  onHoverChange,
  onTitleRead,
  focusLabel,
}: IconButtonProps) {
  const colors = useThemeColors();
  const focusOwningPane = useFocusOwningPane();
  const label = t(rawLabel);
  // Of the surface it is drawn in, as a kit Button is: a prompt's dialog's close is that prompt's.
  const remoteScope = useRemoteUiScope();
  useRemoteUiNode({
    role: "button",
    label,
    disabled,
    actions: { press: () => { if (!disabled) onPress?.(); } },
    metadata: { icon, pressed, expanded, ...(remoteScope ? { scope: remoteScope } : {}) },
  });
  const HostIconButton = useUiHost().IconButton as ComponentType<IconButtonProps> | undefined;
  if (HostIconButton) {
    return (
      <HostIconButton
        icon={icon}
        label={label}
        title={title}
        shortcut={shortcut}
        hasPopup={hasPopup}
        expanded={expanded}
        onPress={onPress}
        pressed={pressed}
        color={color}
        disabled={disabled}
        size={size}
        stopPropagation={stopPropagation}
        onHoverChange={onHoverChange}
        onTitleRead={onTitleRead}
        focusLabel={focusLabel}
      />
    );
  }
  return (
    <Box
      height={1}
      flexDirection="row"
      cursor={disabled || !onPress ? "default" : "pointer"}
      data-gloom-interactive={onPress && !disabled ? "true" : undefined}
      onMouseDown={(event: IconButtonPressEvent) => {
        if (stopPropagation) {
          event.preventDefault?.();
          event.stopPropagation?.();
          focusOwningPane();
        }
        if (!disabled) onPress?.(event);
      }}
      {...(onHoverChange ? { onMouseOver: () => onHoverChange(true), onMouseOut: () => onHoverChange(false) } : {})}
    >
      {/* Pressed takes the colour the desktop and the terminal pane header give an active toggle, and the
          brackets a chosen tab takes in the blanks' cells, so a plain copy of the screen says it too. */}
      <Text fg={disabled ? colors.textMuted : color ?? (pressed ? colors.borderFocused : colors.textDim)} selectable={false}>
        {pressed ? `[${ICON_GLYPHS[icon]}]` : ` ${ICON_GLYPHS[icon]} `}
      </Text>
    </Box>
  );
}
