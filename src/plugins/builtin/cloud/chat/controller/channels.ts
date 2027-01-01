import {
  apiClient,
  type ChatChannel,
  type ChatChannelState,
  type ChatNotification,
} from "../../../../../api-client";
import {
  DEFAULT_CHAT_CHANNEL_ID,
  normalizeChannelId,
  normalizeChannels,
  type ChannelRuntimeState,
} from "./state";

export function hasPrivateChannelPrefix(channelId: string): boolean {
  return /^(dm|grp|group|team):/i.test(channelId);
}

function isPublicChannel(channel: Pick<ChatChannel, "kind">): boolean {
  return (channel.kind ?? "public") === "public";
}

/**
 * Why a typed channel cannot be opened, with the ones that can: `Unknown chat channel "#general". Channels: #everyone,
 * #help.` Signed out (or unverified), it says chat needs a free sign-in, and that DMs and team channels come with it.
 */
function unknownChatChannelMessage(channelId: string, channels: readonly Pick<ChatChannel, "id" | "kind">[], signedIn: boolean): string {
  // DMs and groups are named by their people, not by an id anyone types; team channels by the team.
  const named = channels.filter(channel => isPublicChannel(channel) || (signedIn && channel.kind === "team"))
    .map(channel => `#${channel.id}`);
  const list = named.length ? ` Channels: ${named.join(", ")}.` : " No channel list could be read.";
  const access = signedIn ? "" : " Reading and posting in chat needs a free Gloom sign-in: open the app (gloom) and log in or sign up from the command bar (Ctrl+P, Log In or Sign Up); DMs and team channels appear after it.";
  // The argument can come from a saved pane or link belonging to a previous account.
  const target = hasPrivateChannelPrefix(channelId) ? "" : ` "#${channelId}"`;
  return `Unknown chat channel${target}.${list}${access}`;
}

interface ChatControllerChannelsOptions {
  canLoadPrivateState: () => boolean;
  ensureChannelState: (channelId: string) => ChannelRuntimeState;
  getChannelStateIds: () => Iterable<string>;
  handleNotification: (notification: ChatNotification, options?: { countUnread?: boolean }) => void;
  ensureOpenChannelConnections: () => void;
  emit: (channelId?: string) => void;
}

export class ChatControllerChannels {
  private channels: ChatChannel[] = [];
  private onlineCount = 0;
  private channelsLoading = false;
  private channelsPromise: Promise<void> | null = null;
  private presencePromise: Promise<void> | null = null;

  constructor(private readonly options: ChatControllerChannelsOptions) {}

  getChannels(): ChatChannel[] {
    // A public refresh can fail while the previous account is still cached.
    // Every lookup, including command errors and fallbacks, uses the same view.
    return this.options.canLoadPrivateState() ? this.channels : this.channels.filter(isPublicChannel);
  }

  getOnlineCount(): number {
    return this.onlineCount;
  }

  setOnlineCount(onlineCount: number): void {
    this.onlineCount = onlineCount;
  }

  clearPrivateChannels(): void {
    this.channels = this.channels.filter(isPublicChannel);
  }

  isLoading(): boolean {
    return this.channelsLoading;
  }

  getChannelStateSnapshots(): ChatChannelState[] {
    const channelIds = new Set<string>([
      ...this.getChannels().map((channel) => channel.id),
      ...this.options.getChannelStateIds(),
    ]);
    return [...channelIds].map((channelId) => {
      const channel = this.options.ensureChannelState(channelId);
      return {
        channelId,
        notificationsEnabled: channel.notificationsEnabled,
        watched: channel.watched,
        lastReadMessageId: channel.lastViewedMessageId,
        unreadCount: channel.unreadCount,
      };
    });
  }

  async refreshChannels(): Promise<void> {
    if (this.channelsPromise) return this.channelsPromise;
    this.channelsLoading = true;
    this.options.emit();

    const request = apiClient.getChannels()
      .then((channels) => {
        // /chat/channels lists public channels only; DMs, groups, and team
        // channels come from /chat/state and survive a public refresh.
        const publicChannels = normalizeChannels(channels.filter(isPublicChannel));
        this.channels = this.options.canLoadPrivateState()
          ? normalizeChannels([
            ...publicChannels,
            ...this.channels.filter((channel) =>
              channel.kind === "direct" || channel.kind === "group" || channel.kind === "team",
            ),
          ])
          : publicChannels;
      })
      .catch(() => {
        // Keep the last backend-provided list if the refresh fails.
      })
      .finally(() => {
        this.channelsLoading = false;
        this.channelsPromise = null;
        this.options.emit();
      });

    this.channelsPromise = request;
    return request;
  }

  /** Single-flight: every open chat pane calls this on mount. */
  async refreshPresence(): Promise<void> {
    if (this.presencePromise) return this.presencePromise;
    const request = apiClient.getChatPresence()
      .then((presence) => {
        this.onlineCount = presence.onlineCount;
        this.options.emit();
      })
      .finally(() => {
        this.presencePromise = null;
      });
    this.presencePromise = request;
    return request;
  }

  async refreshChatState(isCurrent: () => boolean = () => true): Promise<void> {
    if (!this.options.canLoadPrivateState()) {
      await this.refreshPresence();
      return;
    }
    if (!isCurrent()) return;
    const state = await apiClient.getChatState();
    if (!isCurrent() || !this.options.canLoadPrivateState()) return;
    this.channels = normalizeChannels(state.channels);
    this.onlineCount = state.onlineCount;
    for (const entry of state.channelStates) {
      const channel = this.options.ensureChannelState(entry.channelId);
      channel.notificationsEnabled = entry.notificationsEnabled;
      channel.watched = entry.watched ?? entry.notificationsEnabled;
      channel.unreadCount = entry.unreadCount;
      channel.unreadCountedByServer = true;
      channel.lastViewedMessageId = entry.lastReadMessageId ?? channel.lastViewedMessageId;
    }
    for (const notification of state.notifications) {
      this.options.handleNotification(notification, { countUnread: false });
    }
    this.options.ensureOpenChannelConnections();
    this.options.emit();
  }

  async openConversation(request: () => Promise<ChatChannel>, isCurrent: () => boolean): Promise<ChatChannel | null> {
    if (!isCurrent()) return null;
    let channel: ChatChannel;
    try {
      channel = await request();
    } catch (error) {
      if (!isCurrent()) return null;
      throw error;
    }
    if (!isCurrent()) return null;
    const listed = this.channels.some((entry) => entry.id === channel.id);
    this.channels = normalizeChannels([...this.channels, channel]);
    const state = this.options.ensureChannelState(channel.id);
    // A conversation just started notifies, as the server has it, until someone mutes it.
    if (!listed) {
      state.notificationsEnabled = true;
      state.watched = true;
    }
    this.options.ensureOpenChannelConnections();
    if (isCurrent()) this.options.emit();
    return isCurrent() ? channel : null;
  }

  async resolveRequiredChannelId(channelId: string): Promise<string> {
    const normalizedChannelId = normalizeChannelId(channelId);
    const known = this.resolveChannel(normalizedChannelId);
    if (known) return known;
    await this.refreshChannels();
    const refreshed = this.resolveChannel(normalizedChannelId);
    if (refreshed) return refreshed;
    throw new Error(unknownChatChannelMessage(normalizedChannelId, this.getChannels(), this.options.canLoadPrivateState()));
  }

  async resolvePreferredChannelId(channelId: string | null | undefined): Promise<string> {
    const normalizedChannelId = normalizeChannelId(channelId);
    if (this.getChannels().some(channel => channel.id === normalizedChannelId)) return normalizedChannelId;
    await this.refreshChannels();
    const channels = this.getChannels();
    if (channels.some(channel => channel.id === normalizedChannelId)) return normalizedChannelId;
    return channels.find(channel => channel.id === DEFAULT_CHAT_CHANNEL_ID)?.id
      ?? channels[0]?.id ?? DEFAULT_CHAT_CHANNEL_ID;
  }

  /** Links and old commands use stable IDs. Only public names are aliases. */
  private resolveChannel(channelId: string): string | undefined {
    const channels = this.getChannels();
    if (channels.some(channel => channel.id === channelId)) return channelId;
    const name = channelId.toLowerCase().replace(/\s+/g, " ");
    return channels.find(channel => isPublicChannel(channel) && channel.name.toLowerCase() === name)?.id;
  }
}
