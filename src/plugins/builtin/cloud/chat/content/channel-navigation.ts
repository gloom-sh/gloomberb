import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MutableRefObject } from "react";
import type { ChatChannel } from "../../../../../api-client";
import { useThrottledCommitValue } from "../../../../../react/use-throttled-commit-value";
import { teamStore } from "../../../../../team/store";
import type { ConversationActivity } from "../conversation-recency";
import { chatSidebarStore } from "../sidebar-store";
import {
  buildChatSidebarRows,
  orderChatSidebarChannels,
  chatSidebarHeaderKey,
  isChatSidebarHeader,
  type ChatSidebarHeaderRow,
  type ChatSidebarRow,
} from "../sidebar-rows";
import {
  DEFAULT_CHAT_CHANNEL_ID,
  normalizeChannelId,
} from "../channels";

const CHANNEL_NAVIGATION_COMMIT_DELAY_MS = 150;

function isConversationChannelId(channelId: string): boolean {
  return channelId.startsWith("dm:") || channelId.startsWith("grp:") || channelId.startsWith("group:");
}

function toggleSidebarSection(row: ChatSidebarHeaderRow): void {
  if (row.kind === "team-header") teamStore.toggleTeamCollapsed(row.teamId);
  else chatSidebarStore.toggleSectionCollapsed(row.kind === "public-header" ? row.section : "direct");
}

export function useChatChannelNavigation({
  blurInput,
  canCreateConversation = false,
  channelId,
  channelIdRef,
  channels,
  channelsLoading,
  conversationActivity,
  focused,
  inputFocused,
  onChannelChange,
  resetTranscriptSelection,
  channelListVisible,
}: {
  blurInput: () => void;
  /** Whether the sidebar draws a DMs header with no DMs under it yet. */
  canCreateConversation?: boolean;
  channelId: string;
  channelIdRef: MutableRefObject<string>;
  channels: ChatChannel[];
  channelsLoading: boolean;
  /** When each DM and group last had a message, which orders the DMs section. */
  conversationActivity: ConversationActivity;
  focused: boolean;
  inputFocused: boolean;
  onChannelChange?: (channelId: string) => void;
  resetTranscriptSelection: () => void;
  /** The sidebar, or in the narrow stack the list that stands in for the channel. */
  channelListVisible: boolean;
}): {
  cycleChannel: (direction: 1 | -1) => boolean;
  expandDirectSection: () => void;
  focusChannelSidebar: () => boolean;
  focusChatContent: () => boolean;
  moveSidebarChannelSelection: (direction: "up" | "down") => boolean;
  moveSidebarToEdge: (edge: "first" | "last") => boolean;
  selectSidebarChannel: (channelId: string) => void;
  setSidebarFocused: (nextFocused: boolean) => void;
  setSidebarSectionExpanded: (expanded: boolean | "toggle") => boolean;
  sidebarCursorChannelId: string;
  sidebarCursorRow: ChatSidebarRow | null;
  sidebarFocused: boolean;
  sidebarFocusedRef: MutableRefObject<boolean>;
  sidebarHeaderCursor: string | null;
} {
  const [sidebarFocused, setSidebarFocusedState] = useState(false);
  const sidebarFocusedRef = useRef(false);
  const setSidebarFocused = useCallback((nextFocused: boolean) => {
    sidebarFocusedRef.current = nextFocused;
    setSidebarFocusedState((current) => (current === nextFocused ? current : nextFocused));
  }, []);
  const expandDirectSection = useCallback(() => {
    chatSidebarStore.setSectionCollapsed("direct", false);
  }, []);
  const teamSnapshot = useSyncExternalStore(
    (onChange) => teamStore.subscribe(onChange),
    () => teamStore.getSnapshot(),
  );
  const collapsedSections = useSyncExternalStore(
    (onChange) => chatSidebarStore.subscribe(onChange),
    () => chatSidebarStore.getSnapshot().collapsedSections,
  );
  // The sidebar's own rows, headers included, so keyboard navigation lands on
  // exactly what is drawn and never inside a folded section.
  const sidebarRows = useMemo(() => buildChatSidebarRows({
    channels,
    collapsedSections,
    collapsedTeams: teamSnapshot.collapsedTeams,
    canCreateConversation,
    conversationActivity,
    getTeam: (teamId) => teamStore.getTeam(teamId),
  }), [canCreateConversation, channels, collapsedSections, conversationActivity, teamSnapshot.collapsedTeams, teamSnapshot.teams]);
  // Set while the cursor rests on a section header rather than a channel; the
  // channel cursor keeps its place underneath.
  const [sidebarHeaderCursor, setSidebarHeaderCursorState] = useState<string | null>(null);
  const sidebarHeaderCursorRef = useRef<string | null>(null);
  const setSidebarHeaderCursor = useCallback((key: string | null) => {
    sidebarHeaderCursorRef.current = key;
    setSidebarHeaderCursorState((current) => (current === key ? current : key));
  }, []);

  const changeChannel = useCallback((nextChannelId: string) => {
    const normalized = normalizeChannelId(nextChannelId);
    if (normalized === channelIdRef.current) return;
    channelIdRef.current = normalized;
    resetTranscriptSelection();
    onChannelChange?.(normalized);
  }, [channelIdRef, onChannelChange, resetTranscriptSelection]);
  const {
    value: sidebarCursorChannelId,
    valueRef: sidebarCursorChannelIdRef,
    setValue: setSidebarCursorChannelId,
    flushValue: flushSidebarCursorChannelId,
    replaceValue: replaceSidebarCursorChannelId,
  } = useThrottledCommitValue(channelId, changeChannel, CHANNEL_NAVIGATION_COMMIT_DELAY_MS);

  useEffect(() => {
    if (!onChannelChange || channelsLoading || channels.length === 0) return;
    if (channels.some((channel) => channel.id === channelId)) return;
    // DM/group panes can remount before the private channel catalog is refreshed.
    if (isConversationChannelId(channelId)) return;
    const fallbackChannelId = channels.find((channel) => channel.id === DEFAULT_CHAT_CHANNEL_ID)?.id
      ?? channels[0]?.id;
    if (fallbackChannelId) {
      changeChannel(fallbackChannelId);
    }
  }, [changeChannel, channelId, channels, channelsLoading, onChannelChange]);

  useEffect(() => {
    const activeChannel = channels.find((channel) => channel.id === channelId);
    if (activeChannel?.kind === "direct" || activeChannel?.kind === "group") {
      expandDirectSection();
    }
  }, [channelId, channels, expandDirectSection]);

  // Cycling steps through the channels as the sidebar lists them, so the next
  // one is the one drawn below.
  const cycleOrder = useMemo(
    () => orderChatSidebarChannels({ channels, conversationActivity, getTeam: (teamId) => teamStore.getTeam(teamId) }),
    [channels, conversationActivity, teamSnapshot.teams],
  );
  const cycleChannel = useCallback((direction: 1 | -1) => {
    if (cycleOrder.length <= 1 || !onChannelChange) return false;
    const currentIndex = Math.max(0, cycleOrder.findIndex((channel) => channel.id === channelIdRef.current));
    const nextIndex = (currentIndex + direction + cycleOrder.length) % cycleOrder.length;
    const nextChannel = cycleOrder[nextIndex];
    if (!nextChannel) return false;
    setSidebarHeaderCursor(null);
    setSidebarCursorChannelId(nextChannel.id, { immediate: true });
    return true;
  }, [channelIdRef, cycleOrder, onChannelChange, setSidebarCursorChannelId, setSidebarHeaderCursor]);

  const focusChannelSidebar = useCallback(() => {
    if (!channelListVisible || !onChannelChange) return false;
    if (inputFocused) {
      blurInput();
    }
    resetTranscriptSelection();
    replaceSidebarCursorChannelId(channelId);
    // The open channel may sit in a folded section; the cursor then starts on
    // that section's header, which is what the sidebar shows for it.
    const channel = channels.find((entry) => entry.id === channelId);
    const drawn = sidebarRows.some((row) => row.kind === "channel" && row.channel.id === channelId);
    setSidebarHeaderCursor(channel && !drawn ? chatSidebarHeaderKey(channel) : null);
    setSidebarFocused(true);
    return true;
  }, [
    blurInput,
    channelId,
    channels,
    inputFocused,
    onChannelChange,
    replaceSidebarCursorChannelId,
    resetTranscriptSelection,
    setSidebarFocused,
    setSidebarHeaderCursor,
    channelListVisible,
    sidebarRows,
  ]);

  const focusChatContent = useCallback(() => {
    if (!channelListVisible) return false;
    flushSidebarCursorChannelId(sidebarCursorChannelIdRef.current);
    setSidebarHeaderCursor(null);
    setSidebarFocused(false);
    return true;
  }, [channelListVisible, flushSidebarCursorChannelId, setSidebarFocused, setSidebarHeaderCursor, sidebarCursorChannelIdRef]);

  const cursorRowIndex = useCallback(() => {
    const headerKey = sidebarHeaderCursorRef.current;
    return headerKey
      ? sidebarRows.findIndex((row) => row.key === headerKey)
      : sidebarRows.findIndex((row) => row.kind === "channel" && row.channel.id === sidebarCursorChannelIdRef.current);
  }, [sidebarCursorChannelIdRef, sidebarRows]);

  const moveSidebarCursorTo = useCallback((row: ChatSidebarRow) => {
    if (row.kind === "channel") {
      setSidebarHeaderCursor(null);
      setSidebarCursorChannelId(row.channel.id);
    } else {
      setSidebarHeaderCursor(row.key);
    }
  }, [setSidebarCursorChannelId, setSidebarHeaderCursor]);

  const moveSidebarChannelSelection = useCallback((direction: "up" | "down") => {
    if (!channelListVisible || sidebarRows.length <= 1 || !onChannelChange) return false;
    const currentIndex = cursorRowIndex();
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;
    const nextIndex = direction === "down"
      ? Math.min(baseIndex + 1, sidebarRows.length - 1)
      : Math.max(baseIndex - 1, 0);
    const nextRow = sidebarRows[nextIndex];
    if (!nextRow || nextIndex === baseIndex) return true;
    moveSidebarCursorTo(nextRow);
    return true;
  }, [channelListVisible, cursorRowIndex, moveSidebarCursorTo, onChannelChange, sidebarRows]);

  const moveSidebarToEdge = useCallback((edge: "first" | "last") => {
    if (!channelListVisible || !onChannelChange) return false;
    const channelRows = sidebarRows.filter((row) => row.kind === "channel");
    const pool = channelRows.length > 0 ? channelRows : sidebarRows;
    const target = edge === "first" ? pool[0] : pool[pool.length - 1];
    if (target) moveSidebarCursorTo(target);
    return true;
  }, [channelListVisible, moveSidebarCursorTo, onChannelChange, sidebarRows]);

  /** Folds or unfolds the section whose header has the cursor; false when a channel has it. */
  const setSidebarSectionExpanded = useCallback((expanded: boolean | "toggle") => {
    const row = sidebarRows.find((entry) => entry.key === sidebarHeaderCursorRef.current);
    if (!row || !isChatSidebarHeader(row)) return false;
    if (expanded === "toggle" || row.expanded !== expanded) toggleSidebarSection(row);
    return true;
  }, [sidebarRows]);

  const sidebarCursorRow = useMemo(() => (
    sidebarHeaderCursor
      ? sidebarRows.find((row) => row.key === sidebarHeaderCursor) ?? null
      : sidebarRows.find((row) => row.kind === "channel" && row.channel.id === sidebarCursorChannelId) ?? null
  ), [sidebarCursorChannelId, sidebarHeaderCursor, sidebarRows]);

  const selectSidebarChannel = useCallback((nextChannelId: string) => {
    setSidebarHeaderCursor(null);
    setSidebarCursorChannelId(nextChannelId, { immediate: true });
  }, [setSidebarCursorChannelId, setSidebarHeaderCursor]);

  useEffect(() => {
    if (focused && channelListVisible) return;
    setSidebarFocused(false);
    setSidebarHeaderCursor(null);
  }, [channelListVisible, focused, setSidebarFocused, setSidebarHeaderCursor]);

  // A header that stopped being drawn (its team left) cannot hold the cursor.
  useEffect(() => {
    if (sidebarHeaderCursor && !sidebarRows.some((row) => row.key === sidebarHeaderCursor)) {
      setSidebarHeaderCursor(null);
    }
  }, [setSidebarHeaderCursor, sidebarHeaderCursor, sidebarRows]);

  return {
    cycleChannel,
    expandDirectSection,
    focusChannelSidebar,
    focusChatContent,
    moveSidebarChannelSelection,
    moveSidebarToEdge,
    selectSidebarChannel,
    setSidebarFocused,
    setSidebarSectionExpanded,
    sidebarCursorChannelId,
    sidebarCursorRow,
    sidebarFocused,
    sidebarFocusedRef,
    sidebarHeaderCursor,
  };
}
