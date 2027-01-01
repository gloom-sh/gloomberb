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
  getReaderId: () => string | null;
  canReadChannel: (channelId: string) => boolean;
}

export class ChatControllerMessageLoading {
  private backgroundReads = new BackgroundReads(BACKGROUND_READ_CONCURRENCY);

  constructor(private readonly options: ChatControllerMessageLoadingOptions) {}

  resetReader(): void {
    // A slow read must not occupy a slot or be promoted by the next account.
    this.backgroundReads = new BackgroundReads(BACKGROUND_READ_CONCURRENCY);
  }

  private captureReader(channelId: string) {
    const readerId = this.options.getReaderId();
    const queue = this.backgroundReads;
    const isCurrentReader = () => queue === this.backgroundReads
      && this.options.getReaderId() === readerId && this.options.canReadChannel(channelId);
    return {
      readerId,
      isCurrentReader,
      mergeMessages: this.options.mergeMessages,
      persistChannelState: this.options.persistChannelState,
    };
  }

  refreshMessages(): Promise<void> {
    return this.refreshChannelMessages(DEFAULT_CHAT_CHANNEL_ID);
  }

  refreshChannelMessages(channelId: string): Promise<void> {
    return this.runMessagesRefresh(normalizeChannelId(channelId), { showLoading: true });
  }

  /** Reads a channel's latest messages, once at a time per channel. */
  runMessagesRefresh(channelId: string, options: { showLoading: boolean; background?: boolean }): Promise<void> {
    const reader = this.captureReader(channelId);
    if (!reader.isCurrentReader()) return Promise.resolve();
    const channel = this.options.ensureChannelState(channelId);
    const background = options.background === true && channel.openViewCount === 0;
    if (channel.refreshMessagesPromise) {
      if (!background) this.backgroundReads.promote(channelId);
      return channel.refreshMessagesPromise;
    }

    channel.messagesError = null;
    channel.lastRefreshedAt = Date.now();
    if (options.showLoading) channel.messagesLoading = true;

    // Background reads may have waited for a slot across an account change.
    const read = () => reader.isCurrentReader()
      ? fetchLatestChannelMessages(channelId, channel, reader)
      : Promise.resolve();
    const request = (background ? this.backgroundReads.run(channelId, read) : read())
      .catch((error: unknown) => {
        if (!reader.isCurrentReader()) return;
        channel.messagesError = error instanceof Error && error.message.trim()
          ? error.message
          : "Could not load messages.";
        this.options.persistChannelState(channelId);
      })
      .finally(() => {
        if (channel.refreshMessagesPromise !== request) return;
        channel.refreshMessagesPromise = null;
        channel.messagesLoading = false;
        this.options.emit(channelId);
      });

    channel.refreshMessagesPromise = request;
    if (options.showLoading) this.options.emit(channelId);
    return request;
  }

  loadOlderMessages(): Promise<void> {
    return this.loadOlderChannelMessages(DEFAULT_CHAT_CHANNEL_ID);
  }

  loadOlderChannelMessages(channelId: string): Promise<void> {
    const normalizedChannelId = normalizeChannelId(channelId);
    const reader = this.captureReader(normalizedChannelId);
    if (!reader.isCurrentReader()) return Promise.resolve();
    const channel = this.options.ensureChannelState(normalizedChannelId);
    if (channel.loadOlderMessagesPromise) return channel.loadOlderMessagesPromise;
    const before = channel.messages[0]?.id ?? null;
    if (!before || channel.reachedOldestMessage) return Promise.resolve();

    channel.olderMessagesLoading = true;
    const request = fetchOlderChannelMessages(normalizedChannelId, before, channel, reader)
      .catch(() => {
        if (!reader.isCurrentReader()) return;
        this.options.persistChannelState(normalizedChannelId);
      })
      .finally(() => {
        if (channel.loadOlderMessagesPromise !== request) return;
        channel.loadOlderMessagesPromise = null;
        channel.olderMessagesLoading = false;
        this.options.emit(normalizedChannelId);
      });

    channel.loadOlderMessagesPromise = request;
    this.options.emit(normalizedChannelId);
    return request;
  }
}
