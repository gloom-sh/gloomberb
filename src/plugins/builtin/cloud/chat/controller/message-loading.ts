import type { ChatMessage } from "../../../../../api-client";
import {
  BACKGROUND_READ_CONCURRENCY,
  DEFAULT_CHAT_CHANNEL_ID,
  normalizeChannelId,
  type ChannelRuntimeState,
  type MergeMessagesOptions,
} from "./state";
import { BackgroundReads } from "./background-reads";
import {
  fetchLatestChannelMessages,
  fetchOlderChannelMessages,
} from "./fetch";

interface ChatControllerMessageLoadingOptions {
  ensureChannelState: (channelId: string) => ChannelRuntimeState;
  emit: (channelId?: string) => void;
  mergeMessages: (channelId: string, messages: ChatMessage[], options?: MergeMessagesOptions) => void;
  persistChannelState: (channelId: string) => void;
  /** The signed-in account's id, or null. */
  getReaderId?: () => string | null;
}

export class ChatControllerMessageLoading {
  private readonly backgroundReads = new BackgroundReads(BACKGROUND_READ_CONCURRENCY);

  constructor(private readonly options: ChatControllerMessageLoadingOptions) {}

  refreshMessages(): Promise<void> {
    return this.refreshChannelMessages(DEFAULT_CHAT_CHANNEL_ID);
  }

  refreshChannelMessages(channelId: string): Promise<void> {
    return this.runMessagesRefresh(normalizeChannelId(channelId), { showLoading: true });
  }

  /** Reads a channel's latest messages, once at a time per channel. */
  runMessagesRefresh(channelId: string, options: { showLoading: boolean; background?: boolean }): Promise<void> {
    const channel = this.options.ensureChannelState(channelId);
    const background = options.background === true && channel.openViewCount === 0;
    if (channel.refreshMessagesPromise) {
      if (!background) this.backgroundReads.promote(channelId);
      return channel.refreshMessagesPromise;
    }

    channel.messagesError = null;
    channel.lastRefreshedAt = Date.now();
    if (options.showLoading) {
      channel.messagesLoading = true;
      this.options.emit(channelId);
    }

    const readerId = this.options.getReaderId?.() ?? null;
    const isCurrentReader = () => !this.options.getReaderId || (this.options.getReaderId() ?? null) === readerId;
    const read = () => fetchLatestChannelMessages(channelId, channel, {
      mergeMessages: (nextChannelId, messages, mergeOptions) => {
        this.options.mergeMessages(nextChannelId, messages, mergeOptions);
      },
      persistChannelState: (nextChannelId) => {
        this.options.persistChannelState(nextChannelId);
      },
      readerId: () => this.options.getReaderId?.() ?? null,
    });
    const request = (background ? this.backgroundReads.run(channelId, read) : read())
      .catch((error: unknown) => {
        if (!isCurrentReader()) return;
        channel.messagesError = error instanceof Error && error.message.trim()
          ? error.message
          : "Could not load messages.";
        this.options.persistChannelState(channelId);
      })
      .finally(() => {
        if (options.showLoading) {
          channel.messagesLoading = false;
        }
        if (channel.refreshMessagesPromise === request) {
          channel.refreshMessagesPromise = null;
        }
        this.options.emit(channelId);
      });

    channel.refreshMessagesPromise = request;
    return request;
  }

  loadOlderMessages(): Promise<void> {
    return this.loadOlderChannelMessages(DEFAULT_CHAT_CHANNEL_ID);
  }

  loadOlderChannelMessages(channelId: string): Promise<void> {
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.options.ensureChannelState(normalizedChannelId);
    if (channel.loadOlderMessagesPromise) return channel.loadOlderMessagesPromise;
    const before = channel.messages[0]?.id ?? null;
    if (!before || channel.reachedOldestMessage) return Promise.resolve();

    const readerId = this.options.getReaderId?.() ?? null;
    const isCurrentReader = () => !this.options.getReaderId || (this.options.getReaderId() ?? null) === readerId;
    channel.olderMessagesLoading = true;
    this.options.emit(normalizedChannelId);

    const request = fetchOlderChannelMessages(normalizedChannelId, before, channel, {
      mergeMessages: (nextChannelId, messages, mergeOptions) => {
        this.options.mergeMessages(nextChannelId, messages, mergeOptions);
      },
      persistChannelState: (nextChannelId) => {
        this.options.persistChannelState(nextChannelId);
      },
      readerId: () => this.options.getReaderId?.() ?? null,
    })
      .catch(() => {
        if (!isCurrentReader()) return;
        this.options.persistChannelState(normalizedChannelId);
      })
      .finally(() => {
        channel.olderMessagesLoading = false;
        if (channel.loadOlderMessagesPromise === request) {
          channel.loadOlderMessagesPromise = null;
        }
        this.options.emit(normalizedChannelId);
      });

    channel.loadOlderMessagesPromise = request;
    return request;
  }
}
