import type { ChatChannel, ChatMessage } from "../../../../api-client";
import type { NotificationLogEntry } from "../../../../notifications/notification-log";
import { formatChatPaneTitle } from "./channel-labels";
import type { ChannelUnreadPeople } from "./controller/state";
import { chatMessageMentionsUsername, normalizeChatUsername } from "./controller/utils";
import { isMutedConversation, shownUnreadCount } from "./muted";

export const UNREAD_INBOX_PANE_ID = "unread-inbox";
export const UNREAD_INBOX_TEMPLATE_ID = "unread-inbox-pane";

export interface UnreadInboxChannelState {
  channelId: string;
  notificationsEnabled: boolean;
  /** The account's unread count for the channel, as Gloom Cloud keeps it. */
  unreadCount: number;
  /** The read marker: the last message read in the channel. */
  lastViewedMessageId: string | null;
  /** The channel's messages on this device, oldest first. */
  messages: ChatMessage[];
}

export interface UnreadInboxItem {
  channelId: string;
  title: string;
  unreadCount: number;
  /** The newest message known to be unread, a mention of you first; in a muted DM or group the newest that mentions or replies to you. */
  preview: ChatMessage | null;
  mentionsYou: boolean;
}

/** Cached messages after the read marker are unread for certain. */
function knownUnreadMessages(
  state: UnreadInboxChannelState,
  userId: string | null,
): ChatMessage[] {
  if (!state.lastViewedMessageId) return [];
  const markerIndex = state.messages.findIndex((message) => message.id === state.lastViewedMessageId);
  if (markerIndex < 0) return [];
  return state.messages
    .slice(markerIndex + 1)
    .filter((message) => message.user.id !== userId && !message.clientStatus);
}

function messageTime(message: ChatMessage | undefined): number {
  const time = message ? Date.parse(message.createdAt) : Number.NaN;
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/**
 * One row per channel with unread messages, the newest known unread message first; a muted DM or group
 * only for those that mention or reply to you, as the status bar counts them.
 */
export function listUnreadInboxItems(options: {
  channels: ChatChannel[];
  states: UnreadInboxChannelState[];
  unreadPeople: Record<string, ChannelUnreadPeople>;
  user: { id: string; username: string } | null;
}): UnreadInboxItem[] {
  if (!options.user) return [];
  const userId = options.user.id;
  const username = normalizeChatUsername(options.user.username);
  const channelById = new Map(options.channels.map((channel) => [channel.id, channel]));
  const items: Array<UnreadInboxItem & { latestAt: number }> = [];
  for (const state of options.states) {
    const channel = channelById.get(state.channelId);
    const people = options.unreadPeople[state.channelId];
    const unreadCount = shownUnreadCount(channel, state, people);
    if (!channel || unreadCount <= 0) continue;
    const title = formatChatPaneTitle(channel, channel.id);
    if (isMutedConversation(channel, state)) {
      const latest = people?.latestForYou;
      items.push({
        channelId: channel.id,
        title,
        unreadCount,
        preview: state.messages.find((message) => message.id === latest?.messageId) ?? null,
        mentionsYou: true,
        latestAt: latest?.at ?? Number.NEGATIVE_INFINITY,
      });
      continue;
    }
    const unread = knownUnreadMessages(state, userId);
    const mention = username
      ? unread.findLast((message) => chatMessageMentionsUsername(message.content, username)) ?? null
      : null;
    items.push({
      channelId: channel.id,
      title,
      unreadCount,
      preview: mention ?? unread.at(-1) ?? null,
      mentionsYou: !!mention,
      latestAt: messageTime(unread.at(-1)),
    });
  }
  return items
    .sort((left, right) => (
      right.latestAt - left.latestAt
      || right.unreadCount - left.unreadCount
      || left.title.localeCompare(right.title)
    ))
    .map(({ latestAt: _latestAt, ...item }) => item);
}

/**
 * A row of the Unread list: a channel with unread chat, or a missed price,
 * catalyst, economic release or team notice from the device's log, read or not.
 */
export type UnreadListRow =
  | { kind: "chat"; key: string; item: UnreadInboxItem }
  | { kind: "notice"; key: string; notice: NotificationLogEntry };

/** Unread chat first, as listed; then the missed notices, newest first. */
export function buildUnreadListRows(
  chat: readonly UnreadInboxItem[],
  notices: readonly NotificationLogEntry[],
): UnreadListRow[] {
  return [
    ...chat.map((item): UnreadListRow => ({ kind: "chat", key: `chat:${item.channelId}`, item })),
    ...[...notices]
      .sort((left, right) => right.at - left.at)
      .map((notice): UnreadListRow => ({ kind: "notice", key: `notice:${notice.id}`, notice })),
  ];
}
