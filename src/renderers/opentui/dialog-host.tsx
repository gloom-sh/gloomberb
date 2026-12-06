/** @jsxImportSource @opentui/react */
import { RGBA, type Renderable } from "@opentui/core";
import { flushSync, useKeyboard, useRenderer } from "@opentui/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { colors } from "../../theme/colors";
import {
  DialogHostProvider,
  type AlertContext,
  type DialogAnchor,
  type DialogApi,
  type DialogOptions,
  type DialogStyle,
  type PromptContext,
} from "../../ui/dialog";
import {
  bridgeDialogContent,
  DialogBridgeRegistrationProvider,
  useDialogBridgeSlot,
  type DialogContentBridge,
} from "../../ui/dialog-bridge";
import { closesOnClickOutside, useDialogStack, type DialogKind } from "../../ui/dialog-stack";

interface DialogRecord {
  id: string;
  content: unknown;
  kind: DialogKind;
  size?: DialogOptions["size"];
  style?: DialogStyle;
  closeOnEscape?: boolean;
  closeOnClickOutside?: DialogOptions["closeOnClickOutside"];
  anchor?: DialogAnchor;
}

/** Rows an anchored dialog needs on its side of the control, else it opens in the middle as any other. */
const ANCHORED_MIN_ROWS = 10;

/**
 * Where a dialog opened from a control at `anchor` sits: under the control, or above it when the rows under it
 * are fewer than above, its left edge at the control's as far as the screen allows. Null without an anchor or
 * room on either side.
 */
export function anchoredDialogPlacement(
  anchor: DialogAnchor | undefined,
  dimensions: { width: number; height: number },
  width: number,
): { left: number; top?: number; bottom?: number; maxHeight: number } | null {
  if (!anchor) return null;
  const below = dimensions.height - anchor.y - 2;
  const above = anchor.y - 1;
  const left = Math.max(0, Math.min(Math.round(anchor.x), dimensions.width - width));
  if (below >= ANCHORED_MIN_ROWS && below >= above) return { left, top: anchor.y + 1, maxHeight: below };
  if (above >= ANCHORED_MIN_ROWS) return { left, bottom: dimensions.height - anchor.y, maxHeight: above };
  return null;
}

function renderDialogContent(content: unknown, context: AlertContext | PromptContext<unknown>): ReactNode {
  return typeof content === "function"
    ? (content as (context: AlertContext | PromptContext<unknown>) => ReactNode)(context)
    : content as ReactNode;
}

function dialogWidth(size: DialogOptions["size"], terminalWidth: number): number {
  const requestedWidth = size === "small"
    ? 40
    : size === "large"
      ? 80
      : size === "full"
        ? terminalWidth - 4
        : 60;
  return Math.max(1, Math.min(requestedWidth, terminalWidth - 2));
}

function backdrop(): RGBA {
  const value = RGBA.fromHex(colors.bg);
  value.a = 0.8;
  return value;
}

function DialogLayer({
  api,
  bridge,
  close,
  dialog,
  dimensions,
  index,
  isTopmost,
}: {
  api: DialogApi;
  bridge: DialogContentBridge | null;
  close(id: string, value?: unknown): void;
  dialog: DialogRecord;
  dimensions: { width: number; height: number };
  index: number;
  isTopmost: boolean;
}) {
  const style = dialog.style ?? {};
  const viewportWidth = Math.max(1, dimensions.width - 2);
  const viewportHeight = Math.max(1, dimensions.height - 2);
  const width = typeof style.width === "number"
    ? Math.max(1, Math.min(style.width, viewportWidth))
    : dialogWidth(dialog.size ?? "medium", dimensions.width);
  const maxWidth = typeof style.maxWidth === "number"
    ? Math.max(1, Math.min(style.maxWidth, viewportWidth))
    : viewportWidth;
  const maxHeight = typeof style.maxHeight === "number"
    ? Math.max(1, Math.min(style.maxHeight, viewportHeight))
    : viewportHeight;
  const closeOnEscape = dialog.closeOnEscape ?? true;
  const zIndex = 9_998 + index * 2;
  const placed = anchoredDialogPlacement(dialog.anchor, dimensions, width);

  useKeyboard((event) => {
    if (!isTopmost || !closeOnEscape || event.name !== "escape") return;
    event.preventDefault?.();
    event.stopPropagation?.();
    close(dialog.id);
  });

  const context = dialog.kind === "prompt"
    ? {
      dialogId: dialog.id,
      dismiss: () => close(dialog.id),
      resolve: (value: unknown) => close(dialog.id, value),
    }
    : {
      dialogId: dialog.id,
      dismiss: () => close(dialog.id),
    };

  return (
    <>
      <box
        position="absolute"
        left={0}
        top={0}
        width={dimensions.width}
        height={dimensions.height}
        zIndex={zIndex}
        backgroundColor={backdrop()}
      />
      <box
        position="absolute"
        left={0}
        top={0}
        width={dimensions.width}
        height={dimensions.height}
        zIndex={zIndex + 1}
        // Beside the control that opened it, where it says (anchoredDialogPlacement); else in the middle.
        alignItems={placed ? "flex-start" : "center"}
        justifyContent={placed ? placed.top != null ? "flex-start" : "flex-end" : "center"}
        paddingLeft={placed?.left ?? 0}
        paddingTop={placed?.top ?? 0}
        paddingBottom={placed?.bottom ?? 0}
        onMouseDown={() => {
          if (isTopmost && closesOnClickOutside(dialog.closeOnClickOutside)) close(dialog.id);
        }}
      >
        <box
          {...style as any}
          width={width}
          maxWidth={maxWidth}
          maxHeight={placed ? Math.min(maxHeight, placed.maxHeight) : maxHeight}
          border={style.border ?? true}
          borderStyle={style.borderStyle ?? "single"}
          borderColor={style.borderColor ?? colors.borderFocused}
          backgroundColor={style.backgroundColor ?? colors.bg}
          paddingX={style.paddingX ?? 2}
          paddingY={style.paddingY ?? 1}
          onMouseDown={(event: { stopPropagation(): void }) => event.stopPropagation()}
        >
          <DialogHostProvider
            dialog={api}
            isOpen={true}
            dialogId={dialog.id}
            keyboardEnabled={isTopmost}
          >
            {bridgeDialogContent(bridge, renderDialogContent(dialog.content, context))}
          </DialogHostProvider>
        </box>
      </box>
    </>
  );
}

export function OpenTuiDialogHostProvider({ children }: { children: ReactNode }) {
  const renderer = useRenderer();
  const [dimensions, setDimensions] = useState(() => ({
    width: renderer.width,
    height: renderer.height,
  }));
  // Focus is saved once when the stack opens and restored when it empties.
  const savedFocusRef = useRef<Renderable | null>(null);
  const { bridge, register } = useDialogBridgeSlot();
  const { dialogs, close, api } = useDialogStack<DialogRecord>({
    idPrefix: "gloom-dialog",
    commit: (update) => flushSync(update),
    createEntry: (id, kind, options, stackWasEmpty) => {
      if (stackWasEmpty) {
        savedFocusRef.current = renderer.currentFocusedRenderable;
        savedFocusRef.current?.blur();
      }
      return {
        id,
        kind,
        content: options.content,
        size: options.size,
        style: options.style,
        closeOnEscape: options.closeOnEscape,
        closeOnClickOutside: options.closeOnClickOutside,
        ...options.anchor ? { anchor: options.anchor } : {},
      };
    },
    onClosed: (_dialog, remaining) => {
      if (remaining.length > 0) return;
      const savedFocus = savedFocusRef.current;
      savedFocusRef.current = null;
      queueMicrotask(() => {
        try {
          savedFocus?.focus();
        } catch {
          // Intentional ignore: the previously focused renderable may have unmounted with the dialog.
        }
      });
    },
  });

  useEffect(() => {
    const updateDimensions = () => {
      setDimensions({ width: renderer.width, height: renderer.height });
    };
    renderer.on("resize", updateDimensions);
    return () => {
      renderer.off("resize", updateDimensions);
    };
  }, [renderer]);

  return (
    <DialogHostProvider dialog={api} isOpen={dialogs.length > 0}>
      <box position="relative" width={dimensions.width} height={dimensions.height}>
        <DialogBridgeRegistrationProvider register={register}>
          {children}
        </DialogBridgeRegistrationProvider>
        {dialogs.map((dialog, index) => (
          <DialogLayer
            key={dialog.id}
            api={api}
            bridge={bridge}
            close={close}
            dialog={dialog}
            dimensions={dimensions}
            index={index}
            isTopmost={index === dialogs.length - 1}
          />
        ))}
      </box>
    </DialogHostProvider>
  );
}
