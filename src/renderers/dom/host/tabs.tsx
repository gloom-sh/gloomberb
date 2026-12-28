/** @jsxImportSource react */
import { t, tf } from "../../../i18n";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { HostTabsProps } from "../../../ui/host";
import { WEB_CELL_HEIGHT } from "../../../theme/font-scale";
import { WebIcon, WebIconButton } from "../desktop/icons";
import { WebMenu } from "../desktop/menu";
import { WebPopover } from "../desktop/popover";
import { useHorizontalOverflow } from "./overflow-fade";
import { useTightTabs } from "./tab-density";
import { FADE_PX } from "./overflow-fade-px";
import { isLiveResizing, onLiveResizeEnd } from "../../../ui/live-resize";
import { useTopSurfaceColor } from "./top-surface";
import { hideDragShield, showDragShield } from "./drag-shield";

type CssVars = CSSProperties & Record<`--${string}`, string>;

/**
 * Scrolls a strip so `tab` shows. A title-bar strip also keeps it clear of
 * the fades at its edges (overflow-fade.ts), which would fade the active tab's
 * box and let the header's rule show through it; when the tab cannot clear
 * both, its start shows. At either end the fade on that side goes, so the
 * first and last tabs sit at the edge.
 */
function revealTab(list: HTMLElement | null, tab: HTMLElement | null, clearOfFades: boolean): void {
  if (!list || !tab) return;
  if (!clearOfFades) {
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  const box = list.getBoundingClientRect();
  const rect = tab.getBoundingClientRect();
  // How far to scroll right: at least this for the tab's end to clear the
  // end fade, at most that for its start to clear the start fade.
  const atLeast = rect.right - (box.right - FADE_PX);
  const atMost = rect.left - (box.left + FADE_PX);
  const delta = atLeast > 0 ? Math.min(atLeast, atMost) : atMost < 0 ? atMost : 0;
  if (delta !== 0) list.scrollLeft += delta;
}

export function WebTabs({
  tabs,
  activeValue,
  onSelect,
  compact = false,
  dense = false,
  variant = "underline",
  closeMode = "always",
  addLabel = "+",
  onAdd,
  onReorder,
  onDrag,
  focused = false,
  palette,
}: HostTabsProps) {
  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const dragOffsetXRef = useRef(0);
  const dragSourceWidthRef = useRef(0);
  const suppressClickRef = useRef(false);
  const [dragSourceValue, setDragSourceValue] = useState<string | null>(null);
  const [dragTargetValue, setDragTargetValue] = useState<string | null>(null);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const header = variant === "header";
  // A tab bar occupies exactly the one row every caller reserves for it. Any
  // extra pixels here are pixels the pane's children are told they own and the
  // pane then clips, which is how a chart's time axis ends up behind a footer.
  // Title-bar tabs fill the header to its bottom edge, where the active tab's
  // box covers the header's bottom rule and opens into the pane. Every variant
  // draws the one tab look in styles.css: text, the active tab on an accent
  // underline, and title-bar tabs as boxes instead of underlines.
  const listHeight = header ? "100%" : variant === "underline" || compact ? WEB_CELL_HEIGHT : "100%";

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const tight = useTightTabs(tabListRef, header || dense || compact, `${closeMode}|${tabs.map((tab) => tab.label).join("|")}`);
  // A strip wider than its pane scrolls sideways; fade the edge hiding tabs.
  const overflow = useHorizontalOverflow(tabListRef, [tabs, tight]);
  // The fade is set exactly while some tab is out of view.
  const overflowing = overflow.maskStyle.maskImage !== undefined;

  // Again once the overflow chevron appears: it narrows the strip, which would
  // otherwise push the last tab's label past the edge.
  useEffect(() => {
    revealTab(tabListRef.current, activeTabRef.current, header);
  }, [activeValue, tabs, overflowing, header]);
  // A title-bar strip again when it changes width (its pane resized, focus
  // showing the header's buttons), so the active tab stays clear of the fades;
  // after a live resize rather than on every frame of it.
  useEffect(() => {
    const list = tabListRef.current;
    if (!header || !list || typeof ResizeObserver === "undefined") return;
    let width = list.clientWidth;
    let pending = false;
    const reveal = () => revealTab(list, activeTabRef.current, true);
    const observer = new ResizeObserver(() => {
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      if (isLiveResizing()) pending = true;
      else reveal();
    });
    const stopListening = onLiveResizeEnd(() => {
      if (!pending) return;
      pending = false;
      reveal();
    });
    observer.observe(list);
    return () => {
      observer.disconnect();
      stopListening();
    };
  }, [header]);
  useEffect(() => {
    if (!overflowing) setOverflowMenuOpen(false);
  }, [overflowing]);
  // The active title-bar tab opens into the pane, so it takes the colour of
  // whatever is directly under it.
  useTopSurfaceColor(tabListRef, header, [activeValue, tabs]);

  const selectFromOverflowMenu = (value: string) => {
    setOverflowMenuOpen(false);
    onSelect(value);
    // Also when the chosen tab was already active, so the effect above does not run.
    requestAnimationFrame(() => {
      const list = tabListRef.current;
      revealTab(list, list?.querySelector<HTMLElement>(`[data-tab-value="${CSS.escape(value)}"]`) ?? null, header);
    });
  };
  const startReorder = (sourceValue: string, event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    dragCleanupRef.current?.();
    const sourceElement = event.currentTarget;
    const sourceBounds = sourceElement.getBoundingClientRect();
    const startX = event.clientX;
    const targets = [...tabListRef.current?.querySelectorAll<HTMLButtonElement>("[data-reorderable='true']") ?? []]
      .map((button) => ({ value: button.dataset.tabValue ?? "", bounds: button.getBoundingClientRect() }));
    const resolveTarget = (clientX: number) => targets.reduce((closest, target) => {
      const distance = clientX < target.bounds.left
        ? target.bounds.left - clientX
        : clientX > target.bounds.right ? clientX - target.bounds.right : 0;
      return distance < closest.distance ? { value: target.value, distance } : closest;
    }, { value: "", distance: Number.POSITIVE_INFINITY }).value || null;
    let dragged = false;

    const cleanup = () => {
      document.removeEventListener("mousemove", handleMove);
      document.removeEventListener("mouseup", handleUp);
      hideDragShield();
      dragCleanupRef.current = null;
      dragOffsetXRef.current = 0;
      dragSourceWidthRef.current = 0;
      setDragSourceValue(null);
      setDragTargetValue(null);
    };
    const handleMove = (moveEvent: MouseEvent) => {
      const offsetX = moveEvent.clientX - startX;
      if (!dragged && Math.abs(offsetX) < 4) return;
      dragged = true;
      moveEvent.preventDefault();
      dragOffsetXRef.current = offsetX;
      sourceElement.style.transform = `translateX(${offsetX}px) scale(1.03)`;
      showDragShield();
      setDragTargetValue(resolveTarget(sourceBounds.left + offsetX + sourceBounds.width / 2));
    };
    const handleUp = (upEvent: MouseEvent) => {
      const targetValue = resolveTarget(sourceBounds.left + upEvent.clientX - startX + sourceBounds.width / 2);
      suppressClickRef.current = dragged;
      cleanup();
      if (dragged && targetValue && targetValue !== sourceValue) {
        onReorder?.(sourceValue, targetValue);
      }
    };

    dragSourceWidthRef.current = sourceBounds.width;
    setDragSourceValue(sourceValue);
    document.addEventListener("mousemove", handleMove);
    document.addEventListener("mouseup", handleUp);
    dragCleanupRef.current = cleanup;
  };

  // A click selects the tab. A drag moves the window, and the listeners come off
  // before that starts so a native move that swallows mouseup cannot leave them on.
  const startPressDrag = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !onDrag) return;
    dragCleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    let moved = false;
    const cleanup = () => {
      document.removeEventListener("mousemove", handleMove);
      document.removeEventListener("mouseup", handleUp);
      window.removeEventListener("blur", handleUp);
      dragCleanupRef.current = null;
    };
    const handleMove = (moveEvent: MouseEvent) => {
      if (moveEvent.buttons === 0) {
        cleanup();
        return;
      }
      if (moved) return;
      if (Math.abs(moveEvent.clientX - startX) < 4 && Math.abs(moveEvent.clientY - startY) < 4) return;
      moved = true;
      suppressClickRef.current = true;
      cleanup();
      onDrag();
    };
    const handleUp = () => {
      cleanup();
    };
    document.addEventListener("mousemove", handleMove);
    document.addEventListener("mouseup", handleUp);
    window.addEventListener("blur", handleUp);
    dragCleanupRef.current = cleanup;
  };

  const dragSourceIndex = tabs.findIndex((tab) => tab.value === dragSourceValue);
  const dragTargetIndex = tabs.findIndex((tab) => tab.value === dragTargetValue);
  const dragSlotWidth = dragSourceWidthRef.current;

  const tabList = (
    <div
      ref={tabListRef}
      data-gloom-role="tab-list"
      data-gloom-variant={header ? "header" : undefined}
      role="tablist"
      aria-label={t("Tabs")}
      onWheel={overflow.onWheel}
      style={{
        display: "flex",
        flexDirection: "row",
        // Title-bar tabs stand on the header's bottom edge, clear of its top.
        alignItems: header ? "flex-end" : "stretch",
        gap: 0,
        width: "100%",
        height: listHeight,
        // A body strip's first label sits on the pane's inset: tight tabs pad
        // half as much, so the strip makes up the rest.
        paddingInlineStart: !header && tight ? "var(--gloom-space-xs)" : undefined,
        minInlineSize: 0,
        flexShrink: header ? 1 : 0,
        overflowX: "auto",
        overflowY: "hidden",
        boxSizing: "border-box",
        ...overflow.maskStyle,
      }}
    >
      {tabs.map((tab, index) => {
        const active = tab.value === activeValue;
        const disabled = tab.disabled === true;
        const closeVisible = !!tab.onClose && (closeMode === "always" || active);
        const reorderable = !!onReorder && !disabled && tab.reorderable !== false;
        const dragTarget = dragTargetValue === tab.value && dragSourceValue !== tab.value;
        const sourceDragging = dragSourceValue === tab.value && dragTargetValue !== null;
        const dragTranslateX = dragSourceValue === tab.value
          ? dragOffsetXRef.current
          : dragTargetIndex >= 0 && dragSourceIndex < dragTargetIndex && index > dragSourceIndex && index <= dragTargetIndex
            ? -dragSlotWidth
            : dragTargetIndex >= 0 && dragSourceIndex > dragTargetIndex && index >= dragTargetIndex && index < dragSourceIndex
              ? dragSlotWidth
              : 0;
        const tabStyle = {
          // The look is the tab rule in styles.css; only the active colour
          // (bright while the pane is focused) and the drag geometry are set here.
          "--tab-active-fg": header ? "var(--pane-tab-active-fg)" : palette.activeFg,
          flex: "0 0 auto",
          minWidth: 0,
          // A title-bar tab's margins are its look (styles.css): the active one
          // reaches past the header's rule.
          margin: header ? undefined : 0,
          transform: `translateX(${dragTranslateX}px)${sourceDragging ? " scale(1.03)" : ""}`,
          zIndex: dragSourceValue === tab.value ? 2 : undefined,
          willChange: dragSourceValue ? "transform" : undefined,
          // An inactive title-bar tab fades its hover fill in. The active one's
          // box changes with the bar's rule and the body under it, which do not
          // fade, so it does not either.
          transition: `color 110ms ease${header && !active ? ", background-color 110ms ease" : ""}, transform ${dragSourceValue && dragSourceValue !== tab.value ? "var(--tab-reorder-duration, 160ms)" : "0ms"} cubic-bezier(0.77, 0, 0.175, 1)`,
          cursor: disabled ? "default" : dragSourceValue ? "grabbing" : reorderable ? "grab" : "pointer",
          ...(dragTarget ? { color: "var(--gloom-text)" } : {}),
        } satisfies CssVars;

        return (
          <button
            key={tab.value}
            ref={active ? activeTabRef : undefined}
            data-gloom-role="tab-button"
            data-active={active ? "true" : undefined}
            data-dense={tight ? "true" : undefined}
            data-reorderable={reorderable ? "true" : undefined}
            data-drag-target={dragTarget ? "true" : undefined}
            data-tab-value={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            aria-disabled={disabled || undefined}
            disabled={disabled}
            draggable={false}
            aria-grabbed={reorderable && dragSourceValue === tab.value ? true : undefined}
            style={tabStyle}
            onMouseDown={reorderable ? (event) => startReorder(tab.value, event) : onDrag ? startPressDrag : undefined}
            onClick={(event) => {
              if (suppressClickRef.current) {
                suppressClickRef.current = false;
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              if (!disabled) onSelect(tab.value);
            }}
            onDoubleClick={() => {
              if (!disabled) tab.onDoubleClick?.(tab.value);
            }}
            onContextMenu={tab.onContextMenu ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              tab.onContextMenu?.(tab.value, event);
            } : undefined}
          >
            {tab.leading !== undefined && (
              <span data-gloom-role="tab-leading" aria-hidden="true" style={{ display: "flex", flex: "none", alignItems: "center" }}>
                {tab.leading}
              </span>
            )}
            <span
              data-gloom-role="tab-label"
              style={{
                display: "block",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {tab.keyPrefix && tab.label.startsWith(tab.keyPrefix) ? (
                // The label with its key, which a touch screen hides, and
                // without it, which only a touch screen shows (styles.css).
                // Each is one run of text: a label split at its key sets the
                // name a fraction of a pixel off where it was.
                <>
                  <span className="gloom-key-hint">{tab.label}</span>
                  <span className="gloom-without-keys">{tab.label.slice(tab.keyPrefix.length)}</span>
                </>
              ) : tab.label}
            </span>
            {closeVisible && (
              <span
                data-gloom-role="tab-close"
                aria-label={tf("Close {tab}", { tab: tab.label })}
                role="button"
                // The icon button's look (styles.css): a tab's close is a control in its own right.
                style={{
                  marginRight: "calc(-1 * var(--gloom-space-xs))",
                  lineHeight: 1,
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  tab.onClose?.(tab.value);
                }}
              >
                <WebIcon name="close" size={10} />
              </span>
            )}
          </button>
        );
      })}
      {onAdd && (
        <button
          // A plus is the icon button (styles.css, as a tab's close); a worded add is a tab of its own.
          data-gloom-role={addLabel === "+" ? "tab-add" : "tab-button"}
          data-dense={tight ? "true" : undefined}
          type="button"
          style={{ flex: "0 0 auto", margin: 0, cursor: "pointer", ...(addLabel === "+" ? { alignSelf: "center" } : {}) }}
          aria-label={addLabel === "+" ? t("Add tab") : undefined}
          onClick={onAdd}
        >
          {addLabel === "+" ? (
            <WebIcon name="plus" size={11} />
          ) : (
            <span
              data-gloom-role="tab-label"
              style={{
                display: "block",
              }}
            >
              {addLabel}
            </span>
          )}
        </button>
      )}
    </div>
  );

  if (!header) return tabList;

  // Title-bar strips can hold more tabs than the pane is wide (a research
  // pane has two dozen). A chevron after the strip lists every tab.
  return (
    <div data-gloom-role="tab-strip" style={{ display: "flex", flexDirection: "row", width: "100%", height: "100%", minWidth: 0 }}>
      {tabList}
      {overflowing && (
        <div data-gloom-role="tab-overflow" className="gloom-tab-overflow">
          <WebPopover
            open={overflowMenuOpen}
            onOpenChange={setOverflowMenuOpen}
            placement="bottom-end"
            minWidth={170}
            label={t("Tabs")}
            density="menu"
            trigger={(
              <WebIconButton
                icon="chevron-down"
                label={t("All tabs")}
                hasPopup="menu"
                expanded={overflowMenuOpen}
                size={10}
                onPress={() => setOverflowMenuOpen((open) => !open)}
              />
            )}
          >
            <WebMenu
              label={t("Tabs")}
              selection="single"
              items={tabs.map((tab) => ({
                id: tab.value,
                label: tab.label,
                leading: tab.leading,
                disabled: tab.disabled,
                selected: tab.value === activeValue,
              }))}
              onSelect={selectFromOverflowMenu}
              onClose={() => setOverflowMenuOpen(false)}
            />
          </WebPopover>
        </div>
      )}
    </div>
  );
}
