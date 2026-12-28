import { getDefaultKeybindings, matchesNavigationKey, type ResolvedKeybindings } from "../../app/keybindings";
import { useThemeColors } from "../../theme/theme-context";
import { Box, ScrollBox, Text, useUiHost, TextAttributes, type ScrollBoxRenderable } from "../../ui";
import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { hoverBg, inactiveSelectedText } from "../../theme/colors";
import { useSelectionFill } from "./selection-fill";
import { t } from "../../i18n";
import { useRemoteUiNode, useRemoteUiScope } from "../../remote/semantic-tree";
import { resolveRemoteListIndex } from "../../remote/semantic-helpers";
import { observeScrollBoxContentSize, observeScrollBoxViewportSize } from "../../renderers/opentui/scrollbox-layout";
import { isPlainKey, type KeyboardModifierEventLike } from "../../utils/keyboard";
import { pageCursorTarget } from "./page-cursor";

export interface ListViewItem {
  /** False for names supplied by the user. */
  translate?: boolean;
  id: string;
  label: string;
  displayLabel?: string;
  description?: string;
  detail?: string;
  category?: string;
  /** `heading` draws a muted group label; pair it with `disabled: true`. */
  kind?: string;
  right?: string;
  checked?: boolean;
  current?: boolean;
  disabled?: boolean;
  /** Tints the label, e.g. a status in its tone; the words carry the meaning. */
  color?: string;
  /** Artwork before the label on the desktop and the web, such as a broker's logo (`LogoMark`). */
  leading?: ReactNode;
}

export interface ListRowState {
  selected: boolean;
  hovered: boolean;
  disabled: boolean;
}

export interface ListViewProps {
  items: ListViewItem[];
  selectedIndex: number;
  scrollIndex?: number;
  onSelect?: (index: number) => void;
  onActivate?: (item: ListViewItem, index: number) => void;
  renderRow?: (item: ListViewItem, state: ListRowState, index: number) => ReactNode;
  getRowBackgroundColor?: (item: ListViewItem, state: ListRowState, index: number) => string | undefined;
  showSelectedDescription?: boolean;
  /**
   * Every row sets its `description` on a second line under its label, and is two rows tall unless
   * `rowHeight` says otherwise.
   */
  rowDescriptions?: boolean;
  emptyMessage?: string;
  bgColor?: string;
  selectedBgColor?: string;
  hoverBgColor?: string;
  rowGap?: number;
  rowHeight?: number;
  surface?: "framed" | "plain";
  /** Desktop and web: how the chosen row shows. */
  selection?: "frame" | "fill";
  height?: number;
  flexGrow?: number;
  scrollable?: boolean;
  /**
   * Terminal: false scrolls without a scrollbar, so each row runs to the list's edge and a press on its
   * last column picks it, as in a short suggestion drawer.
   */
  scrollbar?: boolean;
  selectOnHover?: boolean;
  autoScrollToIndex?: boolean;
  /** The rows are checkboxes (ToggleList), or choices a dialog asks beside its buttons. */
  checkboxRows?: boolean;
  onMouseScroll?: (event: any) => void;
  remoteRole?: string;
  remoteLabel?: string;
  remoteScope?: string;
  remoteItemKind?: string;
  remoteItemCategory?: string;
  remoteMetadata?: Record<string, unknown>;
}

/** Any row object; one with `disabled: true` is stepped over. */
type ListCursorItem = object;

function isDisabledRow(item: ListCursorItem | undefined): boolean {
  return !!item && "disabled" in item && item.disabled === true;
}

/** The row `steps` enabled rows away in `direction`, or the last enabled row before the end. */
export function stepListCursor(
  items: readonly ListCursorItem[],
  index: number,
  direction: -1 | 1,
  steps = 1,
  wrap = false,
): number {
  let found = index;
  let remaining = steps;
  let next = index;
  for (let visited = 0; visited < items.length && remaining > 0; visited += 1) {
    next += direction;
    if (next < 0 || next >= items.length) {
      if (!wrap) break;
      next = next < 0 ? items.length - 1 : 0;
    }
    if (isDisabledRow(items[next])) continue;
    found = next;
    remaining -= 1;
  }
  return found;
}

export type ListCursorMove = (items: readonly ListCursorItem[], index: number) => number;

/**
 * How a key moves a list cursor: up/down and k/j one row, PageUp/PageDown a page, Home/End to the
 * first or last row, always skipping disabled rows.
 */
export function listCursorMove(event: KeyboardModifierEventLike & { targetEditable?: boolean }, pageSize: number, bindings: ResolvedKeybindings = getDefaultKeybindings()): ListCursorMove | null {
  const page = Math.max(1, Math.floor(pageSize));
  const move = (direction: -1 | 1, steps?: number): ListCursorMove => (items, index) => (
    stepListCursor(items, index, direction, steps ?? items.length)
  );
  if (matchesNavigationKey(bindings, "up", event, { allowEditable: true })) return move(-1, 1);
  if (matchesNavigationKey(bindings, "down", event, { allowEditable: true })) return move(1, 1);
  // A page is the rows the list shows, disabled ones among them.
  const pageMove = (direction: -1 | 1): ListCursorMove => (items, index) => (
    pageCursorTarget((row) => !isDisabledRow(items[row]), items.length, index, direction, page)
  );
  if (isPlainKey(event, "pageup")) return pageMove(-1);
  if (isPlainKey(event, "pagedown")) return pageMove(1);
  if (isPlainKey(event, "home")) return move(-1);
  if (isPlainKey(event, "end")) return move(1);
  return null;
}

function DefaultRow({
  item,
  selected,
  lit,
  stacked,
}: {
  item: ListViewItem;
  selected: boolean;
  /** The description on a second line under the label (`rowDescriptions`). */
  stacked: boolean;
  /** The selection is the one the keys move (`useSelectionFill`); off, the row's colours are lifted to read on the quieter fill. */
  lit: boolean;
}) {
  const colors = useThemeColors();
  const ink = (color: string) => (selected && !lit ? inactiveSelectedText(color, colors) : color);
  const shown = (text: string) => item.translate === false ? text : t(text);
  if (item.kind === "heading") return <Text fg={colors.textMuted}>{shown(item.label)}</Text>;
  // The label gives way to the detail: a long label is cut with an ellipsis
  // instead of wrapping under the row or running into the right column.
  const row = (
    <Box flexDirection="row" justifyContent="space-between" width="100%" minWidth={0}>
      <Box flexDirection="row" flexShrink={1} minWidth={0} overflow="hidden">
        <Text fg={selected ? colors.selectedText : colors.textDim} flexShrink={0}>
          {selected ? "\u25b8 " : "  "}
        </Text>
        <Text
          fg={ink(item.color ?? (selected ? colors.text : colors.textDim))}
          attributes={selected ? TextAttributes.BOLD : 0}
          wrapMode="none"
          truncate
          flexShrink={1}
          minWidth={0}
        >
          {item.displayLabel ?? shown(item.label)}
        </Text>
      </Box>
      {item.detail && (
        <Box flexShrink={0} paddingLeft={1}>
          <Text fg={ink(colors.textMuted)}>{shown(item.detail)}</Text>
        </Box>
      )}
    </Box>
  );
  if (!stacked) return row;
  return (
    <Box flexDirection="column" width="100%" minWidth={0}>
      {row}
      <Box height={1} paddingLeft={2} minWidth={0} overflow="hidden">
        <Text fg={ink(colors.textMuted)} wrapMode="none" truncate>{item.description ? shown(item.description) : ""}</Text>
      </Box>
    </Box>
  );
}

export function ListView({
  items,
  selectedIndex,
  scrollIndex,
  onSelect,
  onActivate,
  renderRow,
  getRowBackgroundColor,
  showSelectedDescription = false,
  rowDescriptions,
  emptyMessage = "Nothing to show.",
  bgColor,
  selectedBgColor,
  hoverBgColor,
  rowGap,
  rowHeight,
  surface,
  selection,
  height,
  flexGrow,
  scrollable = false,
  scrollbar = true,
  selectOnHover = false,
  autoScrollToIndex = true,
  checkboxRows,
  onMouseScroll,
  remoteRole = "list",
  remoteLabel,
  remoteScope,
  remoteItemKind,
  remoteItemCategory,
  remoteMetadata,
}: ListViewProps) {
  const colors = useThemeColors();
  const selectionFill = useSelectionFill();
  // Drawn inside a prompt (a dialog that lists a prompt's answers), it carries the prompt's scope.
  const contextScope = useRemoteUiScope();
  useRemoteUiNode({
    role: remoteRole,
    label: remoteLabel ?? emptyMessage,
    actions: {
      select: (input) => {
        const index = resolveRemoteListIndex(input, items);
        if (index >= 0 && !items[index]?.disabled) onSelect?.(index);
      },
      activate: (input) => {
        const index = resolveRemoteListIndex(input, items);
        const item = index >= 0 ? items[index] : undefined;
        if (item && !item.disabled) {
          onSelect?.(index);
          onActivate?.(item, index);
        }
      },
    },
    metadata: {
      ...remoteMetadata,
      scope: remoteScope ?? contextScope ?? undefined,
      selectedIndex,
      items: items.map((item, index) => ({
        index,
        id: item.id,
        label: item.label,
        detail: item.detail,
        category: item.category ?? remoteItemCategory,
        kind: item.kind ?? remoteItemKind,
        right: item.right,
        checked: item.checked,
        current: item.current,
        disabled: item.disabled === true,
      })),
    },
  });
  const HostListView = useUiHost().ListView as ComponentType<ListViewProps> | undefined;
  if (HostListView) {
    return (
      <HostListView
        items={items}
        selectedIndex={selectedIndex}
        scrollIndex={scrollIndex}
        onSelect={onSelect}
        onActivate={onActivate}
        renderRow={renderRow}
        getRowBackgroundColor={getRowBackgroundColor}
        showSelectedDescription={showSelectedDescription}
        rowDescriptions={rowDescriptions}
        emptyMessage={emptyMessage}
        bgColor={bgColor}
        selectedBgColor={selectedBgColor}
        hoverBgColor={hoverBgColor}
        rowGap={rowGap}
        rowHeight={rowHeight}
        surface={surface}
        selection={selection}
        height={height}
        flexGrow={flexGrow}
        scrollable={scrollable}
        selectOnHover={selectOnHover}
        autoScrollToIndex={autoScrollToIndex}
        checkboxRows={checkboxRows}
        onMouseScroll={onMouseScroll}
        remoteRole={remoteRole}
        remoteLabel={remoteLabel}
        remoteScope={remoteScope}
        remoteItemKind={remoteItemKind}
        remoteItemCategory={remoteItemCategory}
        remoteMetadata={remoteMetadata}
      />
    );
  }

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const baseBg = bgColor ?? colors.bg;
  const activeBg = selectedBgColor ?? selectionFill.bg;
  const rowHoverBg = hoverBgColor ?? hoverBg(colors);
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex] : undefined;
  const activeScrollIndex = scrollIndex ?? selectedIndex;
  const headingAboveSelection = items[activeScrollIndex - 1]?.kind === "heading";
  const terminalRowHeight = rowHeight ?? (rowDescriptions ? 2 : 1);
  const terminalRowGap = rowGap ?? 0;
  const rowStride = terminalRowHeight + terminalRowGap;

  const revealActiveRow = useCallback(() => {
    if (!scrollable || !autoScrollToIndex || activeScrollIndex < 0) return;
    const sb = scrollRef.current;
    if (!sb) return;
    const safeIndex = Math.min(activeScrollIndex, items.length - 1);
    const viewportH = Math.max(sb.viewport?.height ?? 1, 1);
    const rowTop = Math.max(0, safeIndex - (headingAboveSelection ? 1 : 0)) * rowStride;
    const rowBottom = safeIndex * rowStride + terminalRowHeight;
    if (rowTop < sb.scrollTop) {
      sb.scrollTo(rowTop);
    } else if (rowBottom > sb.scrollTop + viewportH) {
      sb.scrollTo(rowBottom - viewportH);
    }
  }, [activeScrollIndex, autoScrollToIndex, headingAboveSelection, items.length, rowStride, scrollable, terminalRowHeight]);
  useEffect(revealActiveRow, [revealActiveRow]);
  // A list that opens on a row past the fold has nothing to scroll until its
  // first computed layout sizes the viewport and the rows.
  useEffect(() => observeScrollBoxViewportSize(scrollRef.current, revealActiveRow), [revealActiveRow, scrollable]);
  useEffect(() => observeScrollBoxContentSize(scrollRef.current, revealActiveRow), [revealActiveRow, scrollable]);

  const syncScrollBar = useCallback(() => {
    const sb = scrollRef.current;
    if (!scrollable || !sb?.verticalScrollBar) return;
    sb.verticalScrollBar.visible = scrollbar && items.length * rowStride - terminalRowGap > (sb.viewport?.height ?? 0);
  }, [items.length, rowStride, scrollable, scrollbar, terminalRowGap]);
  useEffect(syncScrollBar, [syncScrollBar, height, flexGrow]);
  // A list that mounts before its first layout has no viewport height to
  // compare yet, which would leave a scroll bar on rows that all fit.
  useEffect(() => observeScrollBoxViewportSize(scrollRef.current, syncScrollBar), [syncScrollBar]);

  if (items.length === 0) {
    return (
      <Box height={1}>
        <Text fg={colors.textDim}>{t(emptyMessage)}</Text>
      </Box>
    );
  }

  const rows = items.map((item, index) => {
    const selected = index === selectedIndex;
    const hovered = index === hoveredIndex && !selected;
    const disabled = item.disabled === true;
    const state = { selected, hovered, disabled };
    const rowBg = getRowBackgroundColor?.(item, state, index)
      ?? (selected ? activeBg : hovered ? rowHoverBg : baseBg);

    return (
      <Box
        key={item.id}
        height={terminalRowHeight}
        cursor={disabled ? "default" : "pointer"}
        backgroundColor={rowBg}
        onMouseOver={() => {
          if (!disabled) {
            setHoveredIndex((current) => (current === index ? current : index));
            if (selectOnHover) onSelect?.(index);
          }
        }}
        {...(onMouseScroll ? { onMouseScroll } : {})}
        onMouseDown={() => {
          if (disabled) return;
          onSelect?.(index);
          onActivate?.(item, index);
        }}
      >
        {renderRow
          ? renderRow(item, state, index)
          : <DefaultRow item={item} selected={selected} stacked={rowDescriptions === true} lit={selectionFill.lit || selectedBgColor !== undefined} />}
      </Box>
    );
  });

  return (
    <Box flexDirection="column" height={height} flexGrow={flexGrow}>
      {scrollable ? (
        <ScrollBox
          ref={scrollRef}
          height={height}
          flexGrow={flexGrow}
          scrollY
          focusable={false}
          {...(scrollbar ? {} : { verticalScrollbarOptions: { visible: false } })}
          {...(onMouseScroll ? { onMouseScroll } : {})}
        >
          <Box flexDirection="column" gap={terminalRowGap}>{rows}</Box>
        </ScrollBox>
      ) : <Box flexDirection="column" gap={terminalRowGap}>{rows}</Box>}

      {showSelectedDescription && selectedItem?.description && (
        <>
          <Box height={1} />
          <Box>
            <Text fg={colors.textDim}>{"    "}{selectedItem.translate === false ? selectedItem.description : t(selectedItem.description)}</Text>
          </Box>
        </>
      )}
    </Box>
  );
}
