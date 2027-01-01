import type {
  ChatChannel,
  ChatChannelState,
  ChatMessage,
  ChatMentionCandidate,
  PersistedAuthUser,
} from "../../../../../api-client";
import type { ConversationActivity } from "../conversation-recency";
import { createClientMessageId, getLatestMessageId } from "./utils";
import type { ChatDraftAttachment, DraftAttachmentEntry } from "./attachments";

export const SESSION_STATE_KEY = "session";
export const DEFAULT_CHAT_CHANNEL_ID = "everyone";
export const TRANSCRIPT_KIND = "channel-transcript";
export const TRANSCRIPT_SOURCE = "server";
export const MESSAGE_PAGE_SIZE = 50;
export const MAX_CACHED_MESSAGES = 50;
export const SESSION_SCHEMA_VERSION = 1;
export const CHANNEL_SCHEMA_VERSION = 2;
export const TRANSCRIPT_SCHEMA_VERSION = 3;
export const TRANSCRIPT_CACHE_POLICY = {
  staleMs: 30 * 24 * 60 * 60_000,
  expireMs: 90 * 24 * 60 * 60_000,
};
export const DRAFT_SYNC_DEBOUNCE_MS = 250;
/** Typing without a pause this long still saves the draft, so a crash costs seconds of it, not all. */
export const DRAFT_SYNC_MAX_WAIT_MS = 2_000;
export const VERIFICATION_POLL_MS = 5_000;
export const SESSION_RETRY_MS = 30_000;
export const SAFETY_REFRESH_MS = 30_000;
/**
 * Of the channels read live that no view has open (conversations with notifications on), how many each
 * safety refresh reads: the ones read longest ago.
 */
export const SAFETY_REFRESH_BACKGROUND_LIMIT = 4;
/** How many reads of channels no view has open go out at once (BackgroundReads). */
export const BACKGROUND_READ_CONCURRENCY = 2;
export const PENDING_RECONCILE_WINDOW_MS = 2 * 60_000;

export interface PersistedSessionState {
  sessionToken: string | null;
  websocketToken?: string | null;
  user: PersistedAuthUser | null;
}

export interface PersistedChannelState {
  lastCursor: string | null;
  lastViewedMessageId?: string | null;
}

export interface PersistedComposerState {
  draft: string;
  draftClientMessageId: string | null;
  replyToId: string | null;
}

export interface PersistedTranscript {
  accountId: string | null;
  messages: ChatMessage[];
}

/** An unread message for you: who sent it, and when. */
export interface UnreadMessageForYou {
  /** Null for a DM whose unread messages are not on this device: only the sender is known. */
  messageId: string | null;
  senderId: string;
  /** The sender's username, or their name without one. */
  senderName: string;
  /** When it was sent, in ms; zero when not known. */
  at: number;
}

/** Who the unread messages of one channel are from, by account id. */
export interface ChannelUnreadPeople {
  /** Everyone who sent an unread message there. */
  senders: string[];
  /** The ones among them with an unread message that mentions you or replies to you. */
  mentioners: string[];
  /**
   * The newest unread message for you: in a DM or group chat the newest unread message, elsewhere and
   * in one you muted the newest that mentions or replies to you.
   */
  latestForYou: UnreadMessageForYou | null;
  /**
   * How many unread messages are for you: every one in a DM or group chat,
   * the ones known to mention or reply to you elsewhere and in one you muted.
   */
  forYouCount: number;
}

export interface ChatControllerSnapshot {
  channelId: string;
  channels: ChatChannel[];
  channelStates: ChatChannelState[];
  /**
   * When each direct and group conversation last had a message, in ms, by channel id; a conversation
   * with no known activity is left out.
   */
  conversationActivity: ConversationActivity;
  channelsLoading: boolean;
  /** The current reader has received the full membership list from /chat/state. */
  privateChannelsLoaded: boolean;
  loading: boolean;
  /** Last message-load failure for this channel, or null. */
  messagesError: string | null;
  loadingOlderMessages: boolean;
  hasOlderMessages: boolean;
  hasSavedSession: boolean;
  onlineCount: number;
  user: { id: string; username: string; emailVerified: boolean } | null;
  messages: ChatMessage[];
  /** Undefined until the first scoped read, then authoritative even when empty. */
  mentionCandidates?: ChatMentionCandidate[];
  draft: string;
  composerScope: object | null;
  /** Images waiting in the composer for the next message. */
  draftAttachments: ChatDraftAttachment[];
  replyToId: string | null;
  unreadMentionCount: number;
  /** Unread senders by channel, for the status preview and inbox. */
  unreadPeople: Record<string, ChannelUnreadPeople>;
}

type ChatConnection = {
  send: (
    content: string,
    replyToId?: string,
    clientMessageId?: string,
    attachmentIds?: string[],
  ) => Promise<ChatMessage>;
  close: () => void;
};

export type MergeMessagesOptions = { countUnread?: boolean };

export interface ChannelRuntimeState {
  hydrated: boolean;
  messagesLoading: boolean;
  /** Last message-load failure, so an empty transcript is never mistaken for "no messages". */
  messagesError: string | null;
  olderMessagesLoading: boolean;
  refreshMessagesPromise: Promise<void> | null;
  loadOlderMessagesPromise: Promise<void> | null;
  reachedOldestMessage: boolean;
  /** False until this session has fetched a full latest page. */
  backfilled: boolean;
  /** The account that backfill read the channel as (null signed out). */
  backfilledAs: string | null;
  messages: ChatMessage[];
  pendingMessages: ChatMessage[];
  draft: string;
  draftClientMessageId: string | null;
  /** Uploads for the next message. Not persisted: a restart starts the draft without them. */
  draftAttachments: DraftAttachmentEntry[];
  replyToId: string | null;
  lastCursor: string | null;
  lastViewedMessageId: string | null;
  notificationsEnabled: boolean;
  watched: boolean;
  unreadCount: number;
  /** The server counted `unreadCount` after this session last read the channel: the page that catches it up adds nothing. */
  unreadCountedByServer: boolean;
  wsConnection: ChatConnection | null;
  wsConnected: boolean;
  draftSyncTimer: ReturnType<typeof setTimeout> | null;
  draftSyncMaxTimer: ReturnType<typeof setTimeout> | null;
  openViewCount: number;
  focusedViewCount: number;
  /** When this session last asked for the channel's latest messages (0: never), so the safety refresh reads the stalest first. */
  lastRefreshedAt: number;
}

export function channelStateKey(channelId: string, accountId: string | null = null): string {
  return accountId
    ? `channel:${JSON.stringify([accountId, channelId])}`
    : `channel:signed-out:${channelId}`;
}

export function transcriptEntityKey(channelId: string, accountId: string | null = null): string {
  return accountId ? JSON.stringify([accountId, channelId]) : `signed-out:${channelId}`;
}

export function composerStateKey(accountId: string, channelId: string): string {
  return `composer:${JSON.stringify([accountId, channelId])}`;
}

export function normalizeChannelId(channelId: string | null | undefined): string {
  const normalized = channelId?.trim();
  return normalized || DEFAULT_CHAT_CHANNEL_ID;
}

export function createEmptyChannelState(): ChannelRuntimeState {
  return {
    hydrated: false,
    messagesLoading: false,
    messagesError: null,
    olderMessagesLoading: false,
    refreshMessagesPromise: null,
    loadOlderMessagesPromise: null,
    reachedOldestMessage: false,
    backfilled: false,
    backfilledAs: null,
    messages: [],
    pendingMessages: [],
    draft: "",
    draftClientMessageId: null,
    draftAttachments: [],
    replyToId: null,
    lastCursor: null,
    lastViewedMessageId: null,
    notificationsEnabled: false,
    watched: false,
    unreadCount: 0,
    unreadCountedByServer: false,
    wsConnection: null,
    wsConnected: false,
    draftSyncTimer: null,
    draftSyncMaxTimer: null,
    openViewCount: 0,
    focusedViewCount: 0,
    lastRefreshedAt: 0,
  };
}

export function normalizeChannels(channels: ChatChannel[]): ChatChannel[] {
  const byId = new Map<string, ChatChannel>();
  for (const channel of channels) {
    const id = channel.id.trim();
    if (!id) continue;
    byId.set(id, {
      ...channel,
      id,
      name: channel.name.trim() || id,
      kind: channel.kind ?? "public",
    });
  }
  return [...byId.values()];
}

export function hydrateChannelRuntimeState({
  channel,
  messages,
  persistedChannel,
  userId,
}: {
  channel: ChannelRuntimeState;
  messages: ChatMessage[];
  persistedChannel: PersistedChannelState | null;
  userId: string | null;
}): void {
  channel.messages = messages;
  // The cursor follows the cached transcript, so a persisted cursor that ran
  // ahead of the cache is never sent to the server.
  channel.lastCursor = getLatestMessageId(messages);
  channel.lastViewedMessageId = userId
    ? persistedChannel?.lastViewedMessageId ?? getLatestMessageId(messages)
    : null;
}

export function hydrateComposerState(channel: ChannelRuntimeState, saved: PersistedComposerState | null): void {
  channel.draft = saved?.draft ?? "";
  channel.draftClientMessageId = channel.draft.trim() ? saved?.draftClientMessageId ?? createClientMessageId() : null;
  channel.replyToId = saved?.replyToId ?? null;
}
