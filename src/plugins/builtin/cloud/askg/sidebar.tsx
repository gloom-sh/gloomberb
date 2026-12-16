import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getPaneSidebarWidthRange,
  InputSearchBar,
  PaneSidebar,
  PaneSidebarAction,
  PaneSidebarRow,
} from "../../../../components";
import { t } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import { Box, Text, TextAttributes, useUiCapabilities, type InputRenderable } from "../../../../ui";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { displayWidth } from "../../../../utils/format";
import { truncateWithEllipsis } from "../../../../utils/text-wrap";
import {
  askgConversationLabel,
  askgConversationListStore,
} from "./conversation-store";
import type { ASKGConversationListItem, ASKGConversationRunStatus } from "./live-runs";

/** Leading gutter plus the one column active marker every row carries. */
const ROW_INDENT = 2;
/** Width of the delete affordance, so a label truncates clear of it. */
const ROW_ACTION_WIDTH = 3;
/** Narrow sidebars collapse status words to a single glyph. */
const COMPACT_TERMINAL_STATUS_WIDTH = 22;
const COMPACT_DESKTOP_STATUS_WIDTH = 15;

/** A row's text on the desktop and the web gives way to the status badge and action after it, cut in CSS. */
const LABEL_CLIP_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;
const BADGE_STYLE = { flexShrink: 0, fontSize: "var(--gloom-type-caption)" } as const;

export function runStatusDisplay(
  status: ASKGConversationRunStatus | undefined,
  active: boolean,
  compact: boolean,
): { text: string; color: string; aria: string } | null {
  if (!status) return null;
  if (status === "answering") {
    return {
      text: compact ? "…" : `● ${t("answering")}`,
      color: active ? (colors.selectedWarning ?? colors.selectedText) : colors.warning,
      aria: t("answering"),
    };
  }
  if (status === "done") {
    return {
      text: compact ? "✓" : `✓ ${t("done")}`,
      color: active ? (colors.selectedPositive ?? colors.selectedText) : colors.positive,
      aria: t("done"),
    };
  }
  return {
    text: compact ? "!" : t("failed"),
    color: active ? (colors.selectedNegative ?? colors.selectedText) : colors.negative,
    aria: t("failed"),
  };
}

export function ASKGConversationSidebar({
  conversations,
  activeConversationId,
  searchQuery,
  searchFocused,
  searchFocusToken,
  searching,
  width,
  paneWidth,
  height,
  focused,
  keyboardFocused,
  onSearchChange,
  onSearchFocus,
  onSearchBlur,
  onSearchNavigateDown,
  onSelect,
  onFocusRequest,
  onNewConversation,
  onDelete,
}: {
  conversations: readonly ASKGConversationListItem[];
  activeConversationId: string | null;
  searchQuery: string;
  searchFocused: boolean;
  searchFocusToken: number;
  searching: boolean;
  width: number;
  /** Width of the whole pane, which caps how far the sidebar can grow. */
  paneWidth: number;
  height: number;
  focused: boolean;
  keyboardFocused: boolean;
  onSearchChange: (query: string) => void;
  onSearchFocus: () => void;
  onSearchBlur: () => void;
  onSearchNavigateDown: () => void;
  onSelect: (conversationId: string) => void;
  onFocusRequest: () => void;
  onNewConversation: () => void;
  onDelete: (conversationId: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const clip = nativePaneChrome ? LABEL_CLIP_STYLE : undefined;
  const searchInputRef = useRef<InputRenderable | null>(null);
  const snapshot = useSyncExternalStore(
    (onChange) => askgConversationListStore.subscribe(onChange),
    () => askgConversationListStore.getSnapshot(),
    () => askgConversationListStore.getSnapshot(),
  );
  const widthRange = getPaneSidebarWidthRange(paneWidth);

  // Header row + search row take 2 lines; optional status row takes 1.
  const statusRow = !!snapshot.error || searching || (snapshot.loading && focused);
  const capacity = Math.max(1, height - 2 - (statusRow ? 1 : 0));
  const maxStart = Math.max(0, conversations.length - capacity);
  const activeIndex = conversations.findIndex((conversation) => conversation.id === activeConversationId);
  const [scrollStart, setScrollStart] = useState(0);
  useEffect(() => {
    if (activeIndex < 0) {
      setScrollStart(0);
      return;
    }
    setScrollStart((start) => (
      activeIndex < start ? activeIndex : activeIndex >= start + capacity ? activeIndex - capacity + 1 : start
    ));
  }, [activeIndex, capacity]);
  const start = Math.min(Math.max(0, scrollStart), maxStart);
  const visibleConversations = conversations.slice(start, start + capacity);

  return (
    <PaneSidebar
      width={width}
      height={height}
      focused={focused}
      keyboardFocused={keyboardFocused}
      resize={{
        min: widthRange.min,
        max: widthRange.max,
        onResize: (next) => askgConversationListStore.setWidth(next),
        onResizeEnd: (next) => askgConversationListStore.commitWidth(next),
      }}
    >
      {({ backgroundColor, listWidth }) => {
        const compactStatus = listWidth < (nativePaneChrome ? COMPACT_DESKTOP_STATUS_WIDTH : COMPACT_TERMINAL_STATUS_WIDTH);
        const emptyText = searching
          ? t("Searching…")
          : searchQuery.trim()
            ? t("No matches")
            : t("No conversations yet");
        return (
          <>
            <Box
              height={1}
              width={listWidth}
              flexDirection="row"
              backgroundColor={backgroundColor}
            >
              <Text fg={colors.textDim} attributes={TextAttributes.BOLD} style={clip}>
                {` ${nativePaneChrome ? t("Conversations") : truncateWithEllipsis(t("Conversations"), Math.max(1, listWidth - ROW_ACTION_WIDTH - 1))}`}
              </Text>
              <Box flexGrow={1} />
              <PaneSidebarAction
                width={ROW_ACTION_WIDTH}
                ariaLabel={t("New conversation")}
                onPress={onNewConversation}
              >
                {({ foregroundColor, onMouseDown }) => (
                  <Text fg={foregroundColor} selectable={false} onMouseDown={onMouseDown}>
                    +
                  </Text>
                )}
              </PaneSidebarAction>
            </Box>
            <InputSearchBar
              value={searchQuery}
              focused={focused}
              active={searchFocused}
              width={listWidth}
              focusToken={searchFocusToken}
              inputRef={searchInputRef}
              placeholder={[t("Search conversations…"), t("Search…")]}
              debounceMs={0}
              onFocus={() => {
                onFocusRequest();
                onSearchFocus();
              }}
              onBlur={onSearchBlur}
              onQueryChange={onSearchChange}
              onNavigateDown={onSearchNavigateDown}
              onSubmit={onSearchNavigateDown}
            />
            <Box
              flexDirection="column"
              width={listWidth}
              onMouseScroll={(event: { scroll?: { direction?: string } }) => {
                const direction = event.scroll?.direction;
                if (direction !== "up" && direction !== "down") return;
                setScrollStart(Math.min(Math.max(0, start + (direction === "up" ? -3 : 3)), maxStart));
              }}
            >
              {visibleConversations.length === 0 ? (
                <Box height={1} width={listWidth} paddingLeft={1}>
                  <Text fg={colors.textMuted} style={clip}>
                    {nativePaneChrome ? emptyText : truncateWithEllipsis(emptyText, Math.max(1, listWidth - 2))}
                  </Text>
                </Box>
              ) : visibleConversations.map((conversation) => {
                const active = conversation.id === activeConversationId;
                const label = askgConversationLabel(conversation);
                const badge = runStatusDisplay(conversation.runStatus, active, compactStatus);
                const badgeCells = badge ? displayWidth(badge.text) + 1 : 0;
                const labelWidth = Math.max(listWidth - ROW_INDENT - ROW_ACTION_WIDTH - badgeCells, 1);
                return (
                  <PaneSidebarRow
                    key={conversation.id}
                    active={active}
                    ariaLabel={badge ? `${label} (${badge.aria})` : label}
                    onSelect={() => {
                      onFocusRequest();
                      onSelect(conversation.id);
                    }}
                  >
                    {({ foregroundColor, onMouseDown }) => (
                      <>
                        <Text fg={foregroundColor} selectable={false} onMouseDown={onMouseDown}>
                          {active ? " ›" : "  "}
                        </Text>
                        <Text
                          fg={foregroundColor}
                          attributes={active ? TextAttributes.BOLD : 0}
                          selectable={false}
                          onMouseDown={onMouseDown}
                          style={clip}
                        >
                          {nativePaneChrome ? label : truncateWithEllipsis(label, labelWidth)}
                        </Text>
                        <Box flexGrow={1} onMouseDown={onMouseDown} />
                        {badge ? (
                          <Text fg={badge.color} selectable={false} onMouseDown={onMouseDown} style={nativePaneChrome ? BADGE_STYLE : undefined}>
                            {` ${badge.text}`}
                          </Text>
                        ) : null}
                        <PaneSidebarAction
                          width={ROW_ACTION_WIDTH}
                          ariaLabel={`${t("Delete")} ${label}`}
                          highlightOnHover={false}
                          onPress={() => onDelete(conversation.id)}
                        >
                          {({ foregroundColor: actionColor, hovered, onMouseDown: onActionMouseDown }) => (
                            <Text
                              fg={hovered ? colors.negative : actionColor}
                              selectable={false}
                              onMouseDown={onActionMouseDown}
                            >
                              {hovered ? "x" : " "}
                            </Text>
                          )}
                        </PaneSidebarAction>
                      </>
                    )}
                  </PaneSidebarRow>
                );
              })}
            </Box>
            <Box flexGrow={1} />
            {snapshot.error ? (
              <Box height={1} width={listWidth}>
                <Text fg={colors.negative} style={clip}>
                  {` ${nativePaneChrome ? t("List unavailable") : truncateWithEllipsis(t("List unavailable"), Math.max(1, listWidth - 1))}`}
                </Text>
              </Box>
            ) : searching ? (
              <Box height={1} width={listWidth}>
                <Text fg={colors.textDim}>{` ${t("searching")}`}</Text>
              </Box>
            ) : snapshot.loading && focused ? (
              <Box height={1} width={listWidth}>
                <Text fg={colors.textDim}>{` ${t("syncing")}`}</Text>
              </Box>
            ) : null}
          </>
        );
      }}
    </PaneSidebar>
  );
}
