/** @jsxImportSource @opentui/react */
import { useTerminalDimensions } from "@opentui/react";
import { useSyncExternalStore } from "react";
import { colors } from "../../theme/colors";
import { createToastStore, useToastsShown, type ToastHost, type ToastTone } from "../../ui/toast";
import { useActionShortcut } from "../../ui";
import { displayWidth } from "../../utils/format";
import { withoutControlCharacters } from "../../utils/untrusted-text";
import { useAppLanguage } from "../../i18n/react";
import { toastActionLabel } from "../../i18n/toast-display";

const toastStore = createToastStore();

/** The cells beside a toast's text on its first line: border and padding each side, the icon, the close mark and the gaps after and before them. */
const TOAST_CHROME_CELLS = 8;

function toneColor(tone: ToastTone): string {
  if (tone === "success") return colors.positive;
  if (tone === "error") return colors.negative;
  return colors.neutral;
}

function toneIcon(tone: ToastTone): string {
  if (tone === "success") return "✓";
  if (tone === "error") return "!";
  return "i";
}

function ToastViewport({ position = "bottom-right" }: { position?: string }) {
  const dimensions = useTerminalDimensions();
  const language = useAppLanguage();
  const shownToasts = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot, toastStore.getSnapshot);
  useToastsShown(shownToasts);
  const actionShortcut = useActionShortcut("notification-action");
  const maxWidth = Math.max(1, Math.min(60, dimensions.width - 4));
  const placement = position.startsWith("top") ? { top: 1 } : { bottom: 1 };
  const horizontal = position.endsWith("left")
    ? { left: 2 }
    : position.endsWith("center")
      ? { left: Math.max(0, Math.floor((dimensions.width - maxWidth) / 2)) }
      : { right: 2 };

  if (shownToasts.length === 0) return null;
  const newestActionId = shownToasts.findLast((toast) => toast.options?.action)?.id;

  return (
    <box
      position="absolute"
      {...placement}
      {...horizontal}
      width={maxWidth}
      zIndex={9_900}
      flexDirection="column"
      gap={1}
    >
      {shownToasts.map((toast) => {
        const mainActionLabel = toast.options?.action ? toastActionLabel(toast.options.action.label, language) : null;
        const secondaryActionLabel = toast.options?.secondaryAction ? toastActionLabel(toast.options.secondaryAction.label, language) : null;
        const actionLabel = toast.options?.action
          ? toast.id === newestActionId && actionShortcut
            ? `[${mainActionLabel} ${actionShortcut}]`
            : `[${mainActionLabel}]`
          : null;
        const secondaryLabel = toast.options?.secondaryAction ? `[${secondaryActionLabel}]` : null;
        // A chat message or another person's name can be in it, drawn here outside the UI host's text.
        const body = withoutControlCharacters(toast.body);
        const actionCells = [actionLabel, secondaryLabel].reduce((cells, label) => cells + (label ? displayWidth(label) + 1 : 0), 0);
        // Actions sit beside text that fits on one line with them. Beside longer text they would
        // squeeze it into a narrow column, or out of sight, so they go under it and it wraps at full width.
        const inline = actionCells === 0 || displayWidth(body) + actionCells + TOAST_CHROME_CELLS <= maxWidth;
        const actions = (
          <>
            {toast.options?.action && (
              <text
                fg={colors.textBright}
                attributes={1}
                onMouseDown={(event) => {
                  event.stopPropagation();
                  toast.options?.action?.onClick();
                }}
              >
                {actionLabel}
              </text>
            )}
            {toast.options?.secondaryAction && (
              <text
                fg={colors.textMuted}
                onMouseDown={(event) => {
                  event.stopPropagation();
                  toast.options?.secondaryAction?.onClick();
                }}
              >
                {secondaryLabel}
              </text>
            )}
          </>
        );
        return (
          <box
            key={toast.id}
            width="100%"
            border
            borderStyle="single"
            borderColor={toneColor(toast.tone)}
            backgroundColor={colors.panel}
            paddingX={1}
            flexDirection="row"
            gap={1}
          >
            <text fg={toneColor(toast.tone)}>{toneIcon(toast.tone)}</text>
            {inline ? (
              <>
                <text fg={colors.text} flexGrow={1} flexShrink={1} flexBasis={0} wrapMode="word">{body}</text>
                {actions}
              </>
            ) : (
              <box flexGrow={1} flexShrink={1} flexBasis={0} flexDirection="column">
                <text fg={colors.text} wrapMode="word">{body}</text>
                <box flexDirection="row" gap={1}>{actions}</box>
              </box>
            )}
            <text
              fg={colors.textMuted}
              onMouseDown={(event) => {
                event.stopPropagation();
                toastStore.dismiss(toast.id);
              }}
            >
              ×
            </text>
          </box>
        );
      })}
    </box>
  );
}

export const openTuiToastHost: ToastHost = { ...toastStore, Viewport: ToastViewport };
