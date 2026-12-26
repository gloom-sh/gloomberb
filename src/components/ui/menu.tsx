import { matchesNavigationKey, useKeybindings } from "../../app/keybindings";
import { useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Box, ScrollBox, Text, TextAttributes, useUiHost, type BoxRenderable, type HostMenuProps, type HostPopoverProps, type HostMenuItem, type ScrollBoxRenderable } from "../../ui";
import { useThemeColors } from "../../theme/theme-context";
import { useDialogKeyboard } from "../../ui/dialog";
import { keepEscapeFromClosing } from "../../utils/double-escape-close";
import { useRemoteUiNode, useRemoteUiScope } from "../../remote/semantic-tree";
import { remoteMenuItemId } from "../../remote/semantic-helpers";
import { readsAtBodyContrast } from "../../theme/tone-contrast";
import { Popover } from "./popover";
import { afterLayout, revealInScrollBox } from "./reveal-in-scroll-box";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";

export type MenuItem = HostMenuItem;
export type MenuProps = HostMenuProps;

/** The one list of choices used by every menu in the app: filter menus, select fields, multi-selects, the pane menu. */
export function Menu(props: MenuProps) {
  const language = useAppLanguage();
  const accessibleLabel = props.label ?? props.title ?? zhOnlyText("Menu", language);
  const HostMenu = useUiHost().Menu as ComponentType<MenuProps> | undefined;
  // A menu that lists a prompt's answers (a pane's Approve) carries the prompt's scope.
  const scope = useRemoteUiScope();
  useRemoteUiNode({
    role: "menu",
    label: accessibleLabel,
    actions: {
      select: (input) => {
        const id = remoteMenuItemId(input);
        const item = props.items.find((entry) => entry.id === id && entry.kind !== "divider" && entry.kind !== "heading" && !entry.disabled);
        if (item) props.onSelect(item.id);
      },
    },
    metadata: {
      selection: props.selection ?? "none",
      items: props.items.filter((item) => item.kind !== "divider").map((item) => ({ id: item.id, label: item.label, selected: item.selected, checked: item.checked })),
      ...(scope ? { scope } : {}),
    },
  });
  if (HostMenu) return <HostMenu {...props} label={accessibleLabel} />;
  return <TerminalMenu {...props} />;
}

function selectable(item: MenuItem): boolean {
  return item.kind !== "divider" && item.kind !== "heading" && !item.disabled;
}

/** Cell-drawn fallback for the terminal, where menus usually open as dialogs. */
function TerminalMenu({ items, onSelect, selection = "none", title, onClose }: MenuProps) {
  const navigation = useKeybindings();
  const colors = useThemeColors();
  const enabled = useMemo(() => items.filter(selectable), [items]);
  const [highlighted, setHighlighted] = useState<string | null>(
    () => items.find((item) => item.selected)?.id ?? enabled[0]?.id ?? null,
  );
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const rowRefs = useRef(new Map<string, BoxRenderable>());
  useEffect(() => afterLayout(() => revealInScrollBox(scrollRef.current, rowRefs.current.get(highlighted ?? "") ?? null)), [highlighted]);
  const choose = (id: string) => {
    onSelect(id);
    if (selection !== "multi") onClose?.();
  };
  useDialogKeyboard((event) => {
    const index = enabled.findIndex((item) => item.id === highlighted);
    const key = event.name;
    if (matchesNavigationKey(navigation, "down", event, { defaultMatches: key === "down" || key === "j" })) setHighlighted(enabled[Math.min(enabled.length - 1, index + 1)]?.id ?? null);
    else if (matchesNavigationKey(navigation, "up", event, { defaultMatches: key === "up" || key === "k" })) setHighlighted(enabled[Math.max(0, index - 1)]?.id ?? null);
    else if (key === "home" || key === "pageup") setHighlighted(enabled[0]?.id ?? null);
    else if (key === "end" || key === "pagedown") setHighlighted(enabled[enabled.length - 1]?.id ?? null);
    else if ((key === "return" || key === "enter" || key === "space") && highlighted) choose(highlighted);
    else if (key === "escape" && onClose) {
      // Closing the menu is not half of closing the pane under it.
      keepEscapeFromClosing(event);
      onClose?.();
    }
    else return;
    event.preventDefault();
    event.stopPropagation();
  }, { phase: "before" });

  return (
    <ScrollBox ref={scrollRef} height={items.length + (title ? 1 : 0)} flexShrink={1} scrollY focusable={false} verticalScrollbarOptions={{ visible: false }}>
      {title && <Text fg={colors.textMuted}>{title}</Text>}
      {items.map((item) => {
        if (item.kind === "divider") return <Box key={item.id} height={1} />;
        if (item.kind === "heading") return <Text key={item.id} fg={colors.textMuted}>{item.label}</Text>;
        const active = item.id === highlighted;
        const toggle = selection === "none" && item.checked !== undefined;
        const marker = selection === "multi" || toggle ? (item.checked ? "[x] " : "[ ] ") : selection === "single" ? (item.selected ? "✓ " : "  ") : "";
        return (
          <Box
            key={item.id}
            ref={(row: BoxRenderable | null) => {
              if (row) rowRefs.current.set(item.id, row);
              else rowRefs.current.delete(item.id);
            }}
            height={1}
            flexDirection="row"
            backgroundColor={active ? colors.selected : undefined}
            onMouseOver={() => { if (!item.disabled) setHighlighted(item.id); }}
            onMouseDown={(event: { button?: number }) => { if ((event.button ?? 0) === 0 && !item.disabled) choose(item.id); }}
          >
            <Text
              fg={item.disabled ? colors.textMuted : active ? colors.selectedText : colors.text}
              attributes={item.selected ? TextAttributes.BOLD : 0}
            >
              {`${marker}${item.label}`}
            </Text>
            {item.hint && <Box flexGrow={1} />}
            {/* On the selection a light or colour-blind theme draws the hint as the label; dark themes keep it muted. */}
            {item.hint && <Text fg={active && readsAtBodyContrast(colors) ? colors.selectedText : colors.textMuted}>{` ${item.hint}`}</Text>}
          </Box>
        );
      })}
    </ScrollBox>
  );
}

export interface MenuPopoverProps extends Omit<MenuProps, "onClose"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The control the menu opens from. Omit and pass `anchorPoint` for a pointer menu. */
  trigger?: ReactNode;
  anchorPoint?: { x: number; y: number } | null;
  placement?: HostPopoverProps["placement"];
  boundary?: HostPopoverProps["boundary"];
  minWidth?: number | string;
  maxWidth?: number | string;
  /** Close after a choice. Defaults to true except for multi-select. */
  closeOnSelect?: boolean;
  /** See Popover `focusOnOpen`; false for an autocomplete under an input. */
  focusOnOpen?: boolean;
}

/** A Menu in the kit Popover. Every dropdown and pop-up menu is one of these. */
export function MenuPopover({
  open,
  onOpenChange,
  trigger,
  anchorPoint,
  boundary,
  placement,
  minWidth = 170,
  maxWidth,
  closeOnSelect,
  focusOnOpen,
  ...menu
}: MenuPopoverProps) {
  const shouldClose = closeOnSelect ?? (menu.selection ?? "none") !== "multi";
  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      trigger={trigger}
      anchorPoint={anchorPoint}
      boundary={boundary}
      placement={placement}
      minWidth={minWidth}
      maxWidth={maxWidth}
      label={menu.label ?? menu.title}
      density="menu"
      focusOnOpen={focusOnOpen}
    >
      <Menu
        {...menu}
        onSelect={(id) => {
          menu.onSelect(id);
          if (shouldClose) onOpenChange(false);
        }}
        onClose={() => onOpenChange(false)}
      />
    </Popover>
  );
}
