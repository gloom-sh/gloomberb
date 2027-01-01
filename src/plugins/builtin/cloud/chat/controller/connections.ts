import { DEFAULT_CHAT_CHANNEL_ID, SAFETY_REFRESH_BACKGROUND_LIMIT, type ChannelRuntimeState } from "./state";
import type { ChatMessage } from "../../../../../api-client";
import { isSameMessageRevision } from "./messages";

export function countOpenConnections(channelStates: Iterable<ChannelRuntimeState>): number {
  return [...channelStates].filter((channel) => !!channel.wsConnection).length;
}

export function closeAllChannelConnections(channelStates: Iterable<ChannelRuntimeState>): void {
  for (const channel of channelStates) {
    channel.wsConnection?.close();
    channel.wsConnection = null;
    channel.wsConnected = false;
  }
}

/**
 * The channels one safety refresh reads: every channel a view has open, and of
 * the others read live (notifications on, or subscribed on the socket) the
 * SAFETY_REFRESH_BACKGROUND_LIMIT read longest ago, so each still comes round.
 */
export function getSafetyRefreshChannelIds(channelStates: Iterable<[string, ChannelRuntimeState]>): string[] {
  const entries = [...channelStates];
  const open = entries.filter(([, channel]) => channel.openViewCount > 0);
  const live = entries
    .filter(([, channel]) => channel.openViewCount === 0 && (channel.watched || channel.notificationsEnabled || channel.wsConnection))
    .sort(([, a], [, b]) => a.lastRefreshedAt - b.lastRefreshedAt)
    .slice(0, SAFETY_REFRESH_BACKGROUND_LIMIT);
  const active = [...open, ...live].map(([channelId]) => channelId);
  return active.length > 0 ? active : [DEFAULT_CHAT_CHANNEL_ID];
}

/**
 * The channels read live, each marked to read its latest page in full on its
 * next refresh: after the socket was down, what changed on messages already
 * held (reactions, edits, removals) does not come with newer messages.
 */
export function markConnectedChannelsForBackfill(channelStates: Iterable<[string, ChannelRuntimeState]>): string[] {
  const channelIds: string[] = [];
  for (const [channelId, channel] of channelStates) {
    if (!channel.wsConnected) continue;
    channel.backfilled = false;
    channel.unreadCountedByServer = false;
    channelIds.push(channelId);
  }
  return channelIds;
}

/**
 * The channels to read live: open in a view, watched, with notifications on, or a DM or group, whose muted messages
 * come no other way and still move it in the sidebar.
 */
export function getOpenConnectionChannelIds(
  channelStates: Iterable<[string, ChannelRuntimeState]>,
  isConversation: (channelId: string) => boolean,
): Set<string> {
  const channelIds = new Set<string>([DEFAULT_CHAT_CHANNEL_ID]);
  for (const [channelId, channel] of channelStates) {
    if (channel.openViewCount > 0 || channel.watched || channel.notificationsEnabled || isConversation(channelId)) {
      channelIds.add(channelId);
    }
  }
  return channelIds;
}

export function closeInactiveChannelConnections(
  channelStates: Iterable<[string, ChannelRuntimeState]>,
  activeChannelIds: Set<string>,
): void {
  for (const [channelId, channel] of channelStates) {
    if (activeChannelIds.has(channelId) || !channel.wsConnection) continue;
    channel.wsConnection.close();
    channel.wsConnection = null;
    channel.wsConnected = false;
  }
}

interface EnsureChatChannelConnectionOptions {
  channelId: string;
  channel: ChannelRuntimeState;
  canConnect: () => boolean;
  stopSafetyRefresh: () => void;
  startSafetyRefresh: () => void;
  refreshMessages: () => Promise<void>;
  connectChannel: (
    channelId: string,
    onMessage: (message: ChatMessage) => void,
    onDisconnect: () => void,
  ) => NonNullable<ChannelRuntimeState["wsConnection"]>;
  mergeMessages: (messages: ChatMessage[]) => void;
}

export function ensureChatChannelConnection({
  channelId,
  channel,
  canConnect,
  stopSafetyRefresh,
  startSafetyRefresh,
  refreshMessages,
  connectChannel,
  mergeMessages,
}: EnsureChatChannelConnectionOptions): void {
  if (!canConnect()) {
    stopSafetyRefresh();
    return;
  }
  startSafetyRefresh();
  if (channel.wsConnected) return;
  channel.wsConnected = true;

  // Reactions, edits and removals on messages already held while the channel
  // was not read live come only with a full page, not with newer messages.
  channel.backfilled = false;
  void refreshMessages().catch(() => {});

  // Announcing the load can synchronously detach the reader.
  if (!canConnect()) return;
  channel.wsConnection = connectChannel(
    channelId,
    (message) => {
      const known = channel.messages.find((entry) => entry.id === message.id);
      if (known && isSameMessageRevision(known, message)) return;
      mergeMessages([message]);
    },
    () => {
      channel.wsConnected = false;
    },
  );
}
