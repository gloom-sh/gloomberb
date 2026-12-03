import type { ChatAttachment, ChatMessage } from "../../../../../api-client";
import { toTimestampMillis } from "../../../../../utils/timestamp";
import { isGloomWire } from "../ghost-user";
import type { ChannelRuntimeState, MergeMessagesOptions } from "./state";
import { PENDING_RECONCILE_WINDOW_MS } from "./state";
import { chatMessageMentionsUsername, compareMessages, normalizeChatUsername } from "./utils";

type CurrentChatUser = { id: string; username: string } | null | undefined;

/** The images a message carries, by id in display order, for comparing two copies of it. */
function attachmentKey(message: Pick<ChatMessage, "attachments">): string {
  return (message.attachments ?? []).map((attachment) => attachment.id).join(",");
}

export function hasPendingSend(
  channel: ChannelRuntimeState,
  content: string,
  replyToId?: string,
  attachmentIds: readonly string[] = [],
): boolean {
  const replyToKey = replyToId ?? null;
  const imagesKey = attachmentIds.join(",");
  return channel.pendingMessages.some((message) => (
    message.clientStatus === "sending"
    && message.content === content
    && message.replyToId === replyToKey
    && attachmentKey(message) === imagesKey
  ));
}

/**
 * Whether a live copy of a message says nothing new. A message can come again
 * with its text edited, its images cleared or turned down after review, or
 * taken down; any of those replaces the copy on screen.
 */
export function isSameMessageRevision(current: ChatMessage, incoming: ChatMessage): boolean {
  return current.content === incoming.content
    && (current.editedAt ?? null) === (incoming.editedAt ?? null)
    && (current.attachmentReview ?? null) === (incoming.attachmentReview ?? null)
    && attachmentKey(current) === attachmentKey(incoming);
}

// Both lists are replaced on edits, reactions, pagination and send transitions.
// A draft save, upload progress or presence update changes neither. Keep the
// projection's identity then: subscribers must not redraw the entire transcript.
const visibleMessages = new WeakMap<ChannelRuntimeState, {
  messages: ChatMessage[];
  pending: ChatMessage[];
  visible: ChatMessage[];
}>();

export function getVisibleMessages(channel: ChannelRuntimeState): ChatMessage[] {
  const cached = visibleMessages.get(channel);
  if (cached?.messages === channel.messages && cached.pending === channel.pendingMessages) return cached.visible;
  const visible = [...channel.messages, ...channel.pendingMessages].sort(compareMessages);
  visibleMessages.set(channel, { messages: channel.messages, pending: channel.pendingMessages, visible });
  return visible;
}

function mergeStoredMessages(channel: ChannelRuntimeState, messages: ChatMessage[]): ChatMessage[] {
  const merged = new Map<string, ChatMessage>();
  const incoming = new Map<string, ChatMessage>();
  for (const message of channel.messages) merged.set(message.id, message);
  for (const message of messages) {
    const current = merged.get(message.id);
    if (!current) {
      incoming.set(message.id, message);
    }
    // A live copy (an edit) leaves reactions out; the ones held stay.
    merged.set(
      message.id,
      current?.reactions && message.reactions === undefined ? { ...message, reactions: current.reactions } : message,
    );
  }
  for (const message of messages) {
    for (const [id, current] of merged) {
      if (current.replyToId !== message.id || current.replyTo?.content === message.content) continue;
      merged.set(id, {
        ...current,
        replyTo: current.replyTo
          ? {
            ...current.replyTo,
            content: message.content,
            user: {
              id: message.user.id,
              username: message.user.username ?? current.replyTo.user.username,
            },
          }
          : current.replyTo,
      });
    }
  }
  channel.messages = [...merged.values()]
    .sort(compareMessages);
  channel.lastCursor = channel.messages[channel.messages.length - 1]?.id ?? channel.lastCursor;
  return [...incoming.values()];
}

export function createPendingMessage({
  channelId,
  content,
  replyToId,
  pendingId,
  user,
  visibleMessages,
  attachments = [],
  clientMessageId,
}: {
  channelId: string;
  content: string;
  replyToId?: string;
  pendingId: string;
  user: CurrentChatUser;
  visibleMessages: ChatMessage[];
  /** The uploaded images, shown from their local copies until the server answers. */
  attachments?: ChatAttachment[];
  clientMessageId?: string;
}): ChatMessage {
  const replyToMessage = replyToId
    ? visibleMessages.find((message) => message.id === replyToId) ?? null
    : null;
  return {
    id: pendingId,
    channelId,
    content,
    replyToId: replyToId ?? null,
    createdAt: new Date().toISOString(),
    user: {
      id: user?.id ?? "local",
      username: user?.username ?? "you",
      displayName: user?.username ?? "You",
    },
    replyTo: replyToMessage
      ? {
        content: replyToMessage.content,
        user: { id: replyToMessage.user.id, username: replyToMessage.user.username ?? "unknown" },
        ...(replyToMessage.attachments?.length ? { attachmentCount: replyToMessage.attachments.length } : {}),
      }
      : null,
    ...(attachments.length > 0 ? { attachments } : {}),
    clientStatus: "sending",
    clientError: null,
    ...(clientMessageId ? { clientMessageId } : {}),
  };
}

function reconcilePendingMessages(channel: ChannelRuntimeState, messages: ChatMessage[]): void {
  if (channel.pendingMessages.length === 0 || messages.length === 0) return;

  const remaining = [...channel.pendingMessages];
  for (const incoming of messages) {
    const incomingMs = toTimestampMillis(incoming.createdAt);
    const pendingIndex = remaining.findIndex((pending) => (
      pending.user.id === incoming.user.id
      && pending.content === incoming.content
      && pending.replyToId === incoming.replyToId
      && attachmentKey(pending) === attachmentKey(incoming)
      && Math.abs(toTimestampMillis(pending.createdAt) - incomingMs) <= PENDING_RECONCILE_WINDOW_MS
    ));
    if (pendingIndex >= 0) {
      remaining.splice(pendingIndex, 1);
    }
  }
  channel.pendingMessages = remaining;
}

export function getUnreadMentionMessages(channel: ChannelRuntimeState, user: CurrentChatUser): ChatMessage[] {
  if (!channel.lastViewedMessageId) {
    return getMentionMessages(channel.messages, user);
  }

  const viewedIndex = channel.messages.findIndex((message) => message.id === channel.lastViewedMessageId);
  const unseenMessages = viewedIndex >= 0
    ? channel.messages.slice(viewedIndex + 1)
    : channel.messages;
  return getMentionMessages(unseenMessages, user);
}

function getMentionMessages(messages: ChatMessage[], user: CurrentChatUser): ChatMessage[] {
  const normalizedUsername = normalizeChatUsername(user?.username);
  if (!normalizedUsername || messages.length === 0) return [];

  return messages.filter((message) => (
    message.user.id !== user?.id && chatMessageMentionsUsername(message.content, normalizedUsername)
  ));
}

interface MergeChatMessagesOptions {
  channel: ChannelRuntimeState;
  currentUser?: CurrentChatUser;
  messages: ChatMessage[];
  options?: MergeMessagesOptions;
  viewActive: boolean;
  markViewed: (persist?: boolean) => void;
}

/**
 * New messages from others count as unread, as the server counts them: a
 * Gloom Wire post only when it mentions you.
 */
function countUnread(messages: ChatMessage[], user: CurrentChatUser): number {
  const fromPeople = messages.filter((message) => !isGloomWire(message.user));
  const wireMentions = getMentionMessages(messages.filter((message) => isGloomWire(message.user)), user);
  return fromPeople.length + wireMentions.length;
}

export function mergeChatMessages({
  channel,
  currentUser,
  messages,
  options,
  viewActive,
  markViewed,
}: MergeChatMessagesOptions): void {
  reconcilePendingMessages(channel, messages);
  const freshIncoming = mergeStoredMessages(channel, messages)
    .filter((message) => message.user.id !== currentUser?.id);
  if (viewActive) {
    markViewed(false);
  } else if (freshIncoming.length > 0 && options?.countUnread !== false) {
    channel.unreadCount += countUnread(freshIncoming, currentUser);
  }
}

interface MarkChatChannelViewedOptions {
  channel: ChannelRuntimeState;
  canSyncReadState: boolean;
  persist: boolean;
  persistChannelState: () => void;
  syncReadState: (messageId: string) => void;
}

export function markChatChannelViewedThroughLatestMessage({
  channel,
  canSyncReadState,
  persist,
  persistChannelState,
  syncReadState,
}: MarkChatChannelViewedOptions): boolean {
  const latestMessageId = channel.messages[channel.messages.length - 1]?.id ?? null;
  const previousUnreadCount = channel.unreadCount;
  if (channel.lastViewedMessageId === latestMessageId && previousUnreadCount === 0) {
    return false;
  }
  channel.lastViewedMessageId = latestMessageId;
  channel.unreadCount = 0;
  if (persist) {
    persistChannelState();
  }
  if (latestMessageId && canSyncReadState) {
    syncReadState(latestMessageId);
  }
  return true;
}
