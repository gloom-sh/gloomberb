/** @jsxImportSource react */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { HostMenuItem, HostMenuProps } from "../../../ui/host";
import { matchesNavigationKey, useKeybindings } from "../../../app/keybindings";
import { toKeyEventLike } from "../input-host";
import { isImeComposing } from "../key-event";
import { CheckboxBox } from "./controls";
import { WebIcon } from "./icons";

const MENU_KEYS = {
  down: new Set(["ArrowDown", "j"]),
  up: new Set(["ArrowUp", "k"]),
  fixed: new Set(["Home", "End", "PageUp", "PageDown", "Enter", " "]),
};

function selectable(item: HostMenuItem): boolean {
  return item.kind !== "divider" && item.kind !== "heading" && !item.disabled;
}

const LEADING_STYLE: CSSProperties = { display: "inline-flex", flex: "none", alignItems: "center" };

/** Desktop Menu: the one list every popover menu in the app renders. */
export function WebMenu({ items, onSelect, selection = "none", title, label, onClose, highlightedId, onHighlight, initialHighlightedId }: HostMenuProps) {
  const navigation = useKeybindings();
  const enabled = useMemo(() => items.filter(selectable), [items]);
  const alignLeading = items.find((item) => item.leading !== undefined)?.leading;
  const controlled = highlightedId !== undefined;
  const [ownHighlighted, setOwnHighlighted] = useState<string | null>(
    () => enabled.find((item) => item.id === initialHighlightedId)?.id ?? enabled.find((item) => item.selected)?.id ?? enabled[0]?.id ?? null,
  );
  const highlighted = controlled ? highlightedId : ownHighlighted;
  const setHighlighted = useCallback((id: string | null) => {
    if (controlled) {
      if (id) onHighlight?.(id);
    } else {
      setOwnHighlighted(id);
    }
  }, [controlled, onHighlight]);
  const listRef = useRef<HTMLDivElement | null>(null);

  const choose = useCallback((id: string) => {
    onSelect(id);
  }, [onSelect]);

  // The popover takes focus when it opens, so its keys arrive at the document.
  // Stop them there or the pane behind the menu moves its cursor too.
  useEffect(() => {
    if (controlled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      // Right opens a submenu's page, Left goes back from it.
      const page = event.key === "ArrowRight" ? items.find((item) => item.id === highlighted && item.opens === "submenu")
        : event.key === "ArrowLeft" ? items.find((item) => item.opens === "parent") : undefined;
      if (page) {
        event.preventDefault();
        event.stopPropagation();
        choose(page.id);
        return;
      }
      const key = toKeyEventLike(event);
      const down = matchesNavigationKey(navigation, "down", key, { defaultMatches: MENU_KEYS.down.has(event.key) });
      const up = matchesNavigationKey(navigation, "up", key, { defaultMatches: MENU_KEYS.up.has(event.key) });
      if (!down && !up && !MENU_KEYS.fixed.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const index = enabled.findIndex((item) => item.id === highlighted);
      if (down) setHighlighted(enabled[Math.min(enabled.length - 1, index + 1)]?.id ?? null);
      else if (up) setHighlighted(enabled[Math.max(0, index - 1)]?.id ?? null);
      else if (event.key === "Home" || event.key === "PageUp") setHighlighted(enabled[0]?.id ?? null);
      else if (event.key === "End" || event.key === "PageDown") setHighlighted(enabled[enabled.length - 1]?.id ?? null);
      else if (highlighted) choose(highlighted);
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [choose, controlled, enabled, highlighted, items, navigation, setHighlighted]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>("[data-highlighted=true]")?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  return (
    <div
      ref={listRef}
      className="gloom-menu"
      role={selection === "none" ? "menu" : "listbox"}
      aria-label={label ?? title}
      aria-multiselectable={selection === "multi" || undefined}
      data-gloom-role="menu"
      onKeyDown={(event) => { if (event.key === "Escape" && !isImeComposing(event.nativeEvent)) onClose?.(); }}
    >
      {title ? <div className="gloom-menu-title">{title}</div> : null}
      {items.map((item) => {
        if (item.kind === "divider") return <div key={item.id} className="gloom-menu-divider" role="separator" />;
        if (item.kind === "heading") return <div key={item.id} className="gloom-menu-title">{item.label}</div>;
        // A plain menu item with a `checked` state is a toggle, like a native menu's.
        const toggle = selection === "none" && item.checked !== undefined;
        const role = selection === "none" ? (toggle ? "menuitemcheckbox" : "menuitem") : "option";
        return (
          <div
            key={item.id}
            role={role}
            aria-checked={toggle ? !!item.checked : undefined}
            aria-selected={selection === "none" ? undefined : selection === "multi" ? !!item.checked : !!item.selected}
            aria-disabled={item.disabled || undefined}
            className="gloom-menu-item"
            data-gloom-interactive={item.disabled ? undefined : "true"}
            data-highlighted={item.id === highlighted ? "true" : undefined}
            data-selected={item.selected ? "true" : undefined}
            onMouseEnter={() => { if (!item.disabled) setHighlighted(item.id); }}
            onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
            onClick={(event) => {
              event.stopPropagation();
              if (!item.disabled) choose(item.id);
            }}
          >
            {(selection === "multi" || toggle) && (
              <CheckboxBox checked={!!item.checked} />
            )}
            {item.leading !== undefined ? (
              <span aria-hidden="true" style={LEADING_STYLE}>{item.leading}</span>
            ) : alignLeading !== undefined ? (
              // The room another item's artwork takes, so every label starts in one column.
              <span aria-hidden="true" style={{ ...LEADING_STYLE, visibility: "hidden" }}>{alignLeading}</span>
            ) : null}
            <span className="gloom-menu-label">
              <span className="gloom-menu-text" style={item.color ? { color: item.color } : undefined}>{item.label}</span>
              {item.description ? <span className="gloom-menu-description">{item.description}</span> : null}
            </span>
            {item.hint ? <span className="gloom-menu-hint">{item.hint}</span> : null}
            {selection === "single" && item.selected ? <span className="gloom-menu-check"><WebIcon name="check" size={11} /></span> : null}
          </div>
        );
      })}
    </div>
  );
}
