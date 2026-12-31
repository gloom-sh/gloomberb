import {
  apiClient,
  type ChatMessage,
} from "../../../../../api-client";
import {
  MESSAGE_PAGE_SIZE,
  type ChannelRuntimeState,
  type MergeMessagesOptions,
} from "./state";

interface ChatFetchDeps {
  mergeMessages(channelId: string, messages: ChatMessage[], options?: MergeMessagesOptions): void;
  persistChannelState(channelId: string): void;
  /** Who is reading, as the request goes out: the signed-in account's id, or null. */
  readerId?(): string | null;
}

export async function fetchLatestChannelMessages(
  channelId: string,
  channel: ChannelRuntimeState,
  deps: ChatFetchDeps,
): Promise<void> {
  const hasIncrementalCursor = !!channel.lastCursor;
  const hadMessages = channel.messages.length > 0;
  let countIncrementalUnread = hadMessages && hasIncrementalCursor;
  // The first fetch of a session drops the cursor so anything missed while the socket was connected comes back.
  const readerId = deps.readerId?.() ?? null;
  const isCurrentReader = () => !deps.readerId || (deps.readerId() ?? null) === readerId;
  const backfillGaps = !channel.backfilled || channel.backfilledAs !== readerId;

  try {
    const messages = await apiClient.getMessages(channelId, {
      limit: MESSAGE_PAGE_SIZE,
      after: backfillGaps ? undefined : channel.lastCursor ?? undefined,
    });
    if (!isCurrentReader()) return;
    // A full page asked for while this read was out still happens next time.
    if (backfillGaps) {
      channel.backfilled = true;
      channel.backfilledAs = readerId;
      if (channel.unreadCountedByServer) countIncrementalUnread = false;
      channel.unreadCountedByServer = false;
    }
    if ((!hasIncrementalCursor || backfillGaps) && messages.length < MESSAGE_PAGE_SIZE) {
      channel.reachedOldestMessage = true;
    }
    if (messages.length > 0) {
      deps.mergeMessages(channelId, messages, { countUnread: countIncrementalUnread });
      return;
    }
    deps.persistChannelState(channelId);
    return;
  } catch {
    if (!isCurrentReader()) return;
    const messages = await apiClient.getMessages(channelId, { limit: MESSAGE_PAGE_SIZE });
    if (!isCurrentReader()) return;
    channel.backfilled = true;
    channel.backfilledAs = readerId;
    if (messages.length < MESSAGE_PAGE_SIZE) {
      channel.reachedOldestMessage = true;
    }
    if (messages.length > 0) {
      deps.mergeMessages(channelId, messages, { countUnread: false });
      return;
    }
    deps.persistChannelState(channelId);
  }
}

export async function fetchOlderChannelMessages(
  channelId: string,
  before: string,
  channel: ChannelRuntimeState,
  deps: ChatFetchDeps,
): Promise<void> {
  const readerId = deps.readerId?.() ?? null;
  const isCurrentReader = () => !deps.readerId || (deps.readerId() ?? null) === readerId;
  const messages = await apiClient.getMessages(channelId, {
    limit: MESSAGE_PAGE_SIZE,
    before,
  });
  if (!isCurrentReader()) return;
  if (messages.length < MESSAGE_PAGE_SIZE) {
    channel.reachedOldestMessage = true;
  }
  if (messages.length === 0) {
    deps.persistChannelState(channelId);
    return;
  }
  deps.mergeMessages(channelId, messages, { countUnread: false });
}
