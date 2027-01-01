import { registerAccountSession, type ExternalSessionOptions } from "../../../../../account/session";
import type {
  AppNotificationDelivery,
  AppNotificationRequest,
  PluginPersistence,
  PluginResumeState,
} from "../../../../../types/plugin";
import {
  apiClient,
  type ChatAttachmentUpload,
  type ChatChannel,
  type ChatChannelState,
  type ChatMessage,
  type ChatNotification,
  type ChatReaction,
  type ChatReactionsUpdate,
  type PersistedAuthUser,
} from "../../../../../api-client";
import { withOwnReaction } from "../reactions";
import { normalizeSessionUser, type ChatSessionUser } from "./persistence";
import { debugLog } from "../../../../../utils/debug-log";
import {
  getUnreadMentionMessages,
  getVisibleMessages,
  markChatChannelViewedThroughLatestMessage,
  mergeChatMessages,
} from "./messages";
import {
  DEFAULT_CHAT_CHANNEL_ID,
  normalizeChannelId,
  SESSION_RETRY_MS,
  type ChannelRuntimeState,
  type ChatControllerSnapshot,
  type MergeMessagesOptions,
} from "./state";
import {
  attachChatChannelView,
  updateChatChannelDraft,
  updateChatChannelNotifications,
} from "./channel-actions";
import { postImageMessageToChannel, retryChatMessageInChannel, sendChatMessageToChannel } from "./send";
import { describeChatImageError } from "../attachments/model";
import {
  addDraftAttachments,
  discardDraftAttachments,
  publicDraftAttachment,
  retryDraftAttachment,
  type ChatAttachmentUploader,
} from "./attachments";
import {
  clearChatControllerSessionState,
  disposeChatControllerRuntime,
  resetChatControllerRuntime,
} from "./lifecycle";
import {
  closeAllChannelConnections,
  closeInactiveChannelConnections,
  countOpenConnections,
  ensureChatChannelConnection,
  getOpenConnectionChannelIds,
  getSafetyRefreshChannelIds as getChannelIdsForSafetyRefresh,
  markConnectedChannelsForBackfill,
} from "./connections";
import { ChatNotificationAlerts } from "./notifications";
import {
  CHAT_MESSAGE_EDIT_WINDOW_LABEL,
  DISCORD_MESSAGE_EDIT_NOTICE,
  isEditableOnGloom,
  isWithinChatMessageEditWindow,
} from "../edit-window";
import { ChatControllerRealtime } from "./realtime";
import { ChatControllerChannels } from "./channels";
import { ChatControllerUnreadPeople } from "./unread-people";
import { ChatControllerMessageLoading } from "./message-loading";
import { ChatMentionCandidates } from "./mention-candidates";
import { ChatControllerStorage } from "./storage";
import { listUnreadInboxItems } from "../unread-inbox";
import { shownUnreadCount } from "../muted";
import { ChatStatusPreview } from "../status-preview";
import type { ChatConversationList } from "../conversations";
import {
  conversationActivityAt,
  isPeopleConversation,
  NO_ACTIVITY,
  type ConversationActivity,
} from "../conversation-recency";
import {
  applySignedOutChatControllerSession,
  createChatControllerSessionState,
  hydrateChatControllerSession,
  refreshChatControllerSession,
} from "./session-runtime";
import { clearSignedOutSessionChannels, getSessionIdentity } from "./session";

const chatLog = debugLog.createLogger("chat-controller");
const IMAGE_LINK_REFRESH_INTERVAL_MS = 60_000;

/**
 * When a conversation last had a message: the newest one held on this device,
 * sent or received, or what the server reports for it.
 */
function lastConversationActivity(channel: ChatChannel, state: ChannelRuntimeState | undefined, includeLocal: boolean): number {
  return conversationActivityAt(channel, {
    messageAt: state?.messages.at(-1)?.createdAt,
    pendingAt: includeLocal ? state?.pendingMessages.at(-1)?.createdAt : undefined,
  });
}

export type { ChatControllerSnapshot } from "./state";

export class ChatController {
  private appActive = true;
  private activityOfConversations: ConversationActivity = {};
  /** The activity every open view was last told about, to tell when a conversation moved. */
  private announcedActivity: ConversationActivity = this.activityOfConversations;
  private readonly session = createChatControllerSessionState();
  private pendingMessageSeq = 0;
  private draftAttachmentSeq = 0;
  /** How images go up; a test can stand in for the server here. */
  uploadAttachment: ChatAttachmentUploader = (channelId, upload, options) => (
    apiClient.uploadChatAttachment(channelId, upload, options)
  );
  private notifyFn: (notification: AppNotificationRequest) => AppNotificationDelivery | void = () => {};
  private openMessageFn: ((channelId: string, messageId: string) => void) | undefined;
  /** A DM, mention or reply that shows in the status bar on arrival; the status bar widget draws it. */
  readonly statusPreview = new ChatStatusPreview();
  private readonly alerts = new ChatNotificationAlerts({
    getAccountId: () => this.getAlertAccountId(),
    getAppActive: () => this.appActive,
    ensureChannelState: (channelId) => this.ensureChannelState(channelId),
    mergeMessages: (channelId, messages, options) => this.mergeMessages(channelId, messages, options),
    getChannel: (channelId) => this.channelCatalog.getChannels().find((channel) => channel.id === channelId),
    getNotify: () => this.notifyFn,
    getOpenMessage: () => this.openMessageFn,
    statusPreview: this.statusPreview,
  });

  private readonly storage = new ChatControllerStorage({
    emit: (channelId) => this.emit(channelId),
    getUser: () => this.session.user,
  });
  private readonly mentionCandidates = new ChatMentionCandidates({
    userId: () => this.getPrivateReaderId(),
    activeChannels: () => [...this.readableChannelStates()]
      .filter(([, state]) => state.openViewCount > 0)
      .map(([id]) => id),
    fetch: (id) => apiClient.getChatMentionCandidates(id),
    emit: (id) => this.emit(id),
  });
  private readonly channelCatalog = new ChatControllerChannels({
    canLoadPrivateState: () => this.getPrivateReaderId() !== null,
    ensureChannelState: (channelId) => this.ensureChannelState(channelId),
    getChannelStateIds: () => this.options.bindComposerToApiSession ? [] : this.storage.channelStates.keys(),
    handleNotification: (notification, options) => this.handleChatNotification(notification, options),
    ensureOpenChannelConnections: () => this.ensureOpenChannelConnections(),
    emit: (channelId) => this.emit(channelId),
  });
  private readonly listeners = new Set<{ channelId: string; listener: (snapshot: ChatControllerSnapshot) => void }>();
  private readonly unreadPeople = new ChatControllerUnreadPeople({
    getChannels: () => this.channelCatalog.getChannels(),
    getChannelStates: () => this.readableChannelStates(),
    getUser: () => this.getComposerScope() ? this.session.user : null,
    onChange: () => this.emit(),
  });
  private readonly messageLoading = new ChatControllerMessageLoading({
    ensureChannelState: (channelId) => this.ensureChannelState(channelId),
    emit: (channelId) => this.emit(channelId),
    mergeMessages: (channelId, messages, options) => this.mergeMessages(channelId, messages, options),
    persistChannelState: (channelId) => this.storage.persistChannelState(channelId),
    getReaderId: () => this.getPrivateReaderId(),
    canReadChannel: (id) => this.channelCatalog.canReadChannel(id),
  });
  private readonly realtime = new ChatControllerRealtime({
    getAppActive: () => this.appActive,
    hasSession: () => !!this.session.sessionToken || !!this.session.user,
    getUser: () => this.getComposerScope() ? this.session.user : null,
    refreshSession: () => this.refreshSession(),
    handleNotification: (notification) => this.handleChatNotification(notification),
    handleChannelState: (state) => {
      if (!this.getPrivateReaderId()) return;
      this.applyChannelState(state);
      this.emit(state.channelId);
      this.emit();
    },
    handleReactions: (update) => this.applyReactionsUpdate(update),
    setOnlineCount: (onlineCount) => {
      this.channelCatalog.setOnlineCount(onlineCount);
    },
    emit: () => this.emit(),
    getSafetyRefreshChannelIds: () => getChannelIdsForSafetyRefresh(this.readableChannelStates()),
    runSafetyRefresh: (channelId) => this.messageLoading.runMessagesRefresh(channelId, { showLoading: false, background: true }),
    resyncChannels: () => this.resyncConnectedChannels(),
    invalidateMentionCandidates: () => this.mentionCandidates.invalidate(),
  });

  private stopWatchingComposerAccount: (() => void) | undefined;
  private announcedComposerScope: object | null = null;
  private composerSessionGeneration = 0;

  constructor(private readonly options: { bindComposerToApiSession?: boolean } = {}) {}

  getComposerScope(): object | null {
    const account = this.storage.getComposerAccount();
    if (this.options.bindComposerToApiSession && account?.id !== apiClient.getConfirmedDisplayUser()?.id) return null;
    return account;
  }

  captureSessionScope(): () => boolean {
    const account = this.getComposerScope();
    const generation = this.composerSessionGeneration;
    const credential = apiClient.getCredentialGeneration();
    const verified = this.session.user?.emailVerified;
    return () => account !== null && verified === true && this.session.user?.emailVerified === true
      && this.getComposerScope() === account && this.composerSessionGeneration === generation
      && apiClient.getCredentialGeneration() === credential;
  }

  private notifyListeners(channelId?: string): void {
    for (const entry of this.listeners) {
      if (channelId && entry.channelId !== channelId && entry.channelId !== DEFAULT_CHAT_CHANNEL_ID) continue;
      const snapshot = this.getSnapshot(entry.channelId);
      try {
        entry.listener(snapshot);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private getAlertAccountId(): string | null {
    const account = this.storage.getComposerAccount();
    if (!account || this.session.user?.id !== account.id) return null;
    if (this.options.bindComposerToApiSession && apiClient.getConfirmedDisplayUser()?.id !== account.id) return null;
    return account.id;
  }

  private getPrivateReaderId(): string | null {
    return this.session.user?.emailVerified ? this.getAlertAccountId() : null;
  }

  private setSessionUser(user: ChatSessionUser | null): void {
    this.setComposerAccount(user?.id ?? null);
    this.session.user = user;
  }

  private setComposerAccount(accountId: string | null): void {
    const previous = this.storage.getComposerAccount();
    this.storage.setComposerAccount(accountId);
    if (this.storage.getComposerAccount() === previous) return;
    this.messageLoading.resetReader();
    this.imageLinkRefreshAt.clear();
    this.closeAllConnections();
    this.alerts.clear();
    this.unreadPeople.clear();
    this.mentionCandidates.clear();
    this.channelCatalog.clearPrivateChannels();
    this.refusalCheckedAt = null;
  }

  private outgoingScope(scope: object) {
    return {
      isOwned: () => this.storage.getComposerAccount() === scope,
      isCurrent: () => this.getComposerScope() === scope,
    };
  }

  private updateAnnouncedComposerScope(): boolean {
    const scope = this.getComposerScope();
    if (scope === this.announcedComposerScope) return false;
    this.announcedComposerScope = scope;
    this.composerSessionGeneration += 1;
    return true;
  }

  private notifyComposerScopeChanged(): void {
    if (!this.updateAnnouncedComposerScope()) return;
    this.notifyListeners();
    if (this.announcedComposerScope) {
      if (this.channelCatalog.hasPrivateCatalog()) this.ensureOpenChannelConnections();
      this.unreadPeople.sync();
    }
  }

  attachPersistence(persistence: PluginPersistence, resume?: PluginResumeState): void {
    this.storage.attachPersistence(persistence, resume);
    this.hydrate();
    if (this.options.bindComposerToApiSession && !this.stopWatchingComposerAccount) {
      this.stopWatchingComposerAccount = apiClient.subscribeCurrentUser(() => {
        const current = apiClient.getConfirmedDisplayUser();
        if ((this.session.user || this.session.sessionToken) && !apiClient.isSignedIn() && !apiClient.isChangingSession()) {
          this.invalidateSessionRefresh();
          this.applySignedOutSession();
          return;
        }
        if (!current) {
          // A peer can replace the cookie while the last user is still cached.
          this.closeAllConnections();
          this.alerts.clear();
          this.unreadPeople.clear();
          this.mentionCandidates.clear();
        } else if (current.id !== this.session.user?.id) {
          this.setComposerAccount(null);
          const stored = this.storage.readSessionState();
          const apiToken = apiClient.getSessionToken();
          const ownsStaleStoredSession = (this.session.user !== null || this.session.sessionToken !== null)
            && stored !== null
            && stored.user?.id !== current.id
            && (!apiToken || stored.sessionToken !== apiToken)
            && (
              (this.session.user !== null && stored.user?.id === this.session.user.id)
              || (this.session.sessionToken !== null && stored.sessionToken === this.session.sessionToken)
            );
          if (ownsStaleStoredSession) {
            this.storage.deleteSession();
          }
        }
        this.notifyComposerScopeChanged();
      });
    }
    this.notifyComposerScopeChanged();
  }

  /**
   * A popped-out window has its own chat state but leaves background banners
   * to the main window, so one message raises one banner per app.
   */
  setRaisesBackgroundAlerts(raises: boolean): void {
    this.alerts.raisesBackgroundAlerts = raises;
  }

  setNotifier(
    notify: (notification: AppNotificationRequest) => AppNotificationDelivery | void,
    openMessage?: (channelId: string, messageId: string) => void,
  ): void {
    this.notifyFn = notify;
    this.openMessageFn = openMessage;
  }

  private captureAccountScope(): () => boolean {
    const account = this.getComposerScope();
    const userId = this.session.user?.id ?? null;
    const generation = this.composerSessionGeneration;
    const credential = apiClient.getCredentialGeneration();
    return () => account !== null
      && userId !== null
      && this.session.user?.id === userId
      && this.getComposerScope() === account
      && this.composerSessionGeneration === generation
      && apiClient.getCredentialGeneration() === credential;
  }

  /**
   * Mark all read in the Unread list: each unread channel is read through its newest message the way
   * opening it in Chat reads it, and a channel with nothing on this device yet once its latest messages load.
   */
  markAllChannelsRead(): void {
    const isCurrent = this.captureAccountScope();
    if (!isCurrent()) return;
    let changed = false;
    for (const [channelId, channel] of this.storage.channelStates) {
      if (channel.unreadCount <= 0) continue;
      if (channel.messages.length > 0) {
        changed = this.markViewedThroughLatestMessage(channelId) || changed;
        continue;
      }
      void this.refreshChannelMessages(channelId)
        .then(() => {
          if (!isCurrent()) return;
          if (this.ensureChannelState(channelId).messages.length === 0) return;
          if (this.markViewedThroughLatestMessage(channelId)) this.emit(channelId);
        })
        .catch(() => {});
    }
    if (changed) this.emit();
  }

  hydrate(): void {
    hydrateChatControllerSession({
      session: this.session,
      storage: this.storage,
      setComposerAccount: (id) => this.setComposerAccount(id),
      syncVerificationPolling: () => this.realtime.syncVerificationPolling(),
    });
  }

  subscribe(listener: (snapshot: ChatControllerSnapshot) => void): () => void;
  subscribe(channelId: string, listener: (snapshot: ChatControllerSnapshot) => void): () => void;
  subscribe(
    channelIdOrListener: string | ((snapshot: ChatControllerSnapshot) => void),
    maybeListener?: (snapshot: ChatControllerSnapshot) => void,
  ): () => void {
    const channelId = typeof channelIdOrListener === "string"
      ? normalizeChannelId(channelIdOrListener)
      : DEFAULT_CHAT_CHANNEL_ID;
    const listener = typeof channelIdOrListener === "function" ? channelIdOrListener : maybeListener;
    if (!listener) return () => {};
    const entry = { channelId, listener };
    this.listeners.add(entry);
    listener(this.getSnapshot(channelId));
    return () => {
      this.listeners.delete(entry);
    };
  }

  getSnapshot(channelId = DEFAULT_CHAT_CHANNEL_ID): ChatControllerSnapshot {
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    const composerScope = this.getComposerScope();
    const hasSavedSession = !!this.session.sessionToken || !!this.session.user;
    const hideAccount = this.options.bindComposerToApiSession && hasSavedSession && !composerScope;
    const hideChannel = hideAccount || (normalizedChannelId !== DEFAULT_CHAT_CHANNEL_ID
      && !this.channelCatalog.canReadChannel(normalizedChannelId));
    return {
      channelId: normalizedChannelId,
      channels: this.getChannels(),
      channelStates: hideAccount ? [] : this.channelCatalog.getChannelStateSnapshots(),
      conversationActivity: hideAccount ? {} : this.conversationActivity(),
      channelsLoading: this.channelCatalog.isLoading(),
      privateChannelsLoaded: this.channelCatalog.hasPrivateCatalog(),
      loading: !this.session.sessionChecked || (!hideChannel && channel.messagesLoading),
      messagesError: hideChannel ? null : channel.messagesError,
      loadingOlderMessages: !hideChannel && channel.olderMessagesLoading,
      hasOlderMessages: !hideChannel && channel.messages.length > 0 && !channel.reachedOldestMessage,
      hasSavedSession,
      onlineCount: this.channelCatalog.getOnlineCount(),
      user: hideAccount ? null : this.session.user,
      messages: hideChannel ? [] : this.getVisibleMessages(normalizedChannelId),
      composerScope: hideChannel ? null : composerScope,
      draft: composerScope && !hideChannel ? channel.draft : "",
      draftAttachments: composerScope && !hideChannel ? channel.draftAttachments.map(publicDraftAttachment) : [],
      replyToId: composerScope && !hideChannel ? channel.replyToId : null,
      unreadMentionCount: hideChannel ? 0 : this.getUnreadMentionCount(normalizedChannelId),
      unreadPeople: hideAccount ? {} : this.unreadPeople.snapshot(),
      mentionCandidates: hideChannel ? undefined : this.mentionCandidates.get(normalizedChannelId),
    };
  }

  /**
   * Keeps who sent each channel's unread messages (`unreadPeople` in the snapshot) current until the
   * returned stop is called, reading what the device does not hold.
   */
  trackUnreadPeople(): () => void {
    return this.unreadPeople.track();
  }

  /** Channels with unread messages, from the counts and messages already held; no request. */
  listUnreadInbox() {
    if (this.options.bindComposerToApiSession && !this.getComposerScope()) return [];
    return listUnreadInboxItems({
      channels: this.channelCatalog.getChannels(),
      user: this.session.user,
      unreadPeople: this.unreadPeople.snapshot(),
      states: [...this.storage.channelStates.entries()].map(([channelId, channel]) => ({
        channelId,
        notificationsEnabled: channel.notificationsEnabled,
        unreadCount: channel.unreadCount,
        lastViewedMessageId: channel.lastViewedMessageId,
        messages: channel.messages,
      })),
    });
  }

  /**
   * Every conversation the Chat sidebar lists, with the unread count it shows and its last activity, from
   * what this device already holds; no request.
   */
  listConversations(): ChatConversationList | null {
    const user = this.session.user;
    if (!user?.emailVerified) return null;
    const includeLocal = this.getComposerScope() !== null;
    if (this.options.bindComposerToApiSession && !includeLocal) return null;
    const unreadPeople = this.unreadPeople.snapshot();
    return {
      userId: user.id,
      states: this.channelCatalog.getChannels().map((channel) => {
        const state = this.storage.channelStates.get(channel.id);
        return {
          channel,
          unreadCount: state ? shownUnreadCount(channel, state, unreadPeople[channel.id]) : 0,
          lastActivityAt: lastConversationActivity(channel, state, includeLocal),
        };
      }),
    };
  }

  getChannels(): ChatChannel[] {
    return this.channelCatalog.getChannels();
  }

  async refreshChannels(): Promise<void> {
    return this.channelCatalog.refreshChannels();
  }

  async refreshPresence(): Promise<void> {
    return this.channelCatalog.refreshPresence();
  }

  async refreshChatState(): Promise<void> {
    return this.channelCatalog.refreshChatState(this.captureSessionScope());
  }

  async openDirectChannel(target: { userId?: string; username?: string }, isOriginCurrent?: () => boolean): Promise<ChatChannel | null> {
    return this.openConversation(() => apiClient.openDirectChannel(target), isOriginCurrent);
  }

  async openGroupChannel(body: { userIds?: string[]; usernames?: string[]; name?: string }, isOriginCurrent?: () => boolean): Promise<ChatChannel | null> {
    return this.openConversation(() => apiClient.openGroupChannel(body), isOriginCurrent);
  }

  private openConversation(request: () => Promise<ChatChannel>, isOriginCurrent?: () => boolean): Promise<ChatChannel | null> {
    const isSessionCurrent = this.captureSessionScope();
    return this.channelCatalog.openConversation(request, () => isSessionCurrent() && (isOriginCurrent?.() ?? true));
  }

  async resolveRequiredChannelId(channelId: string): Promise<string> {
    return this.channelCatalog.resolveRequiredChannelId(channelId);
  }

  async resolvePreferredChannelId(channelId: string | null | undefined): Promise<string> {
    return this.channelCatalog.resolvePreferredChannelId(channelId);
  }

  private ensureChannelState(channelId: string): ChannelRuntimeState {
    return this.storage.ensureChannelState(channelId);
  }

  /** Reads the signed-in user again. Single-flight: every open chat pane calls this on mount. */
  async refreshSession(options: { reuseCheckWithinMs?: number; afterRefusal?: boolean } = {}): Promise<void> {
    if (options.afterRefusal && !this.mayCheckAfterRefusal()) return;
    if (this.sessionRefreshPromise) return this.sessionRefreshPromise;
    this.realtime.stopSessionRetry();
    const generation = this.sessionRefreshGeneration;
    const isCurrent = () => generation === this.sessionRefreshGeneration;
    const request = this.runSessionRefresh(isCurrent, options.reuseCheckWithinMs)
      .catch((error) => {
        if (isCurrent()) this.realtime.scheduleSessionRetry();
        throw error;
      })
      .finally(() => {
        if (this.sessionRefreshPromise === request) this.sessionRefreshPromise = null;
      });
    this.sessionRefreshPromise = request;
    return request;
  }

  /** Forces a fresh session check after another tab changed the shared browser cookie. */
  refreshExternalSession(): Promise<void> {
    this.invalidateSessionRefresh();
    apiClient.invalidatePendingSessionCheck();
    return this.refreshSession();
  }

  /**
   * Whether a refusal by another service has the session asked about. The first one does, at once. A check that cannot
   * tell whether the session ended gives the account back, and that starts the next sync: if its refusal led straight to
   * another check, the two would go round for as long as the outage lasts. So a check that will be retried is left to
   * its retry, and otherwise the next one waits as long as a retry would. A sync that works in between does not shorten
   * the wait, since a service can refuse only some requests.
   */
  private mayCheckAfterRefusal(): boolean {
    // A refusal that arrives once the session is gone has nothing left to settle.
    if (!apiClient.isSignedIn()) return false;
    const now = Date.now();
    if (!this.sessionRefreshPromise) {
      if (this.realtime.isSessionRetryScheduled()) return false;
      if (this.refusalCheckedAt !== null && Math.abs(now - this.refusalCheckedAt) < SESSION_RETRY_MS) return false;
    }
    this.refusalCheckedAt = now;
    return true;
  }

  /** When a refusal last had this account's session asked about. */
  private refusalCheckedAt: number | null = null;
  private sessionRefreshPromise: Promise<void> | null = null;
  private sessionRefreshGeneration = 0;

  private invalidateSessionRefresh(): void {
    this.mentionCandidates.clear();
    this.sessionRefreshGeneration += 1;
    this.sessionRefreshPromise = null;
  }

  private async runSessionRefresh(isCurrent: () => boolean, reuseCheckWithinMs?: number): Promise<void> {
    return refreshChatControllerSession({
      isCurrent,
      requireConfirmedIdentity: this.options.bindComposerToApiSession ?? false,
      reuseCheckWithinMs,
      applySignedOut: () => this.applySignedOutSession(),
      channelStates: this.storage.channelStates,
      clearPendingAlerts: () => this.alerts.clear(),
      emit: () => this.emit(),
      ensureOpenChannelConnections: () => this.ensureOpenChannelConnections(),
      ensureRealtimeSubscriptions: () => this.realtime.ensureRealtimeSubscriptions(),
      persistChannelState: (channelId) => this.storage.persistChannelState(channelId),
      persistSession: (sessionToken, user) => this.storage.persistSession(sessionToken, user),
      refreshChatState: (isCurrent) => this.channelCatalog.refreshChatState(isCurrent),
      scheduleSessionRetry: () => this.realtime.scheduleSessionRetry(),
      setSessionUser: (user) => this.setSessionUser(user),
      session: this.session,
      stopRealtimeSubscriptions: () => {
        this.realtime.stopRealtimeSubscriptions();
        this.closeAllConnections();
      },
      stopSafetyRefresh: () => this.realtime.stopSafetyRefresh(),
      stopVerificationPolling: () => this.realtime.stopVerificationPolling(),
      syncVerificationPolling: () => this.realtime.syncVerificationPolling(),
    });
  }

  async refreshMessages(): Promise<void> {
    return this.messageLoading.refreshMessages();
  }

  async refreshChannelMessages(channelId: string): Promise<void> {
    return this.messageLoading.refreshChannelMessages(channelId);
  }

  /** Fetches the latest page again in full after an image failed to load. */
  refreshChannelImageLinks(channelId: string): void {
    const normalizedChannelId = normalizeChannelId(channelId);
    const now = Date.now();
    if (now - (this.imageLinkRefreshAt.get(normalizedChannelId) ?? 0) < IMAGE_LINK_REFRESH_INTERVAL_MS) return;
    this.imageLinkRefreshAt.set(normalizedChannelId, now);
    const channel = this.ensureChannelState(normalizedChannelId);
    channel.backfilled = false;
    void this.messageLoading.runMessagesRefresh(normalizedChannelId, { showLoading: false }).catch(() => {});
  }

  private readonly imageLinkRefreshAt = new Map<string, number>();

  async loadOlderMessages(): Promise<void> {
    return this.messageLoading.loadOlderMessages();
  }

  async loadOlderChannelMessages(channelId: string): Promise<void> {
    return this.messageLoading.loadOlderChannelMessages(channelId);
  }

  setDraft(draft: string): void {
    this.setChannelDraft(DEFAULT_CHAT_CHANNEL_ID, draft);
  }

  setChannelDraft(channelId: string, draft: string): void {
    if (!this.getComposerScope()) return;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    if (updateChatChannelDraft(channel, draft)) {
      this.storage.scheduleDraftSync(normalizedChannelId);
    }
  }

  setReplyToId(replyToId: string | null): void {
    this.setChannelReplyToId(DEFAULT_CHAT_CHANNEL_ID, replyToId);
  }

  setChannelReplyToId(channelId: string, replyToId: string | null): void {
    if (!this.getComposerScope()) return;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    channel.replyToId = replyToId;
    this.storage.persistComposer(normalizedChannelId);
    this.emit(normalizedChannelId);
  }

  setChannelNotificationsEnabled(channelId: string, enabled: boolean): void {
    const isCurrent = this.captureSessionScope();
    if (!isCurrent()) return;
    const normalizedChannelId = normalizeChannelId(channelId);
    if (!this.channelCatalog.canReadChannel(normalizedChannelId)) return;
    const channel = this.ensureChannelState(normalizedChannelId);
    updateChatChannelNotifications({
      channelId: normalizedChannelId,
      channel,
      enabled,
      applyChannelState: (state) => this.applyChannelState(state),
      ensureOpenChannelConnections: () => this.ensureOpenChannelConnections(),
      emit: () => this.emit(),
      notify: this.notifyFn,
      isCurrent,
    });
  }

  attachView(focused = true): () => void {
    return this.attachChannelView(DEFAULT_CHAT_CHANNEL_ID, focused);
  }

  attachChannelView(channelId: string, focused = true): () => void {
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    if (this.channelCatalog.canReadChannel(normalizedChannelId)) void this.mentionCandidates.load(normalizedChannelId);
    return attachChatChannelView({
      channel,
      channelId: normalizedChannelId,
      emit: (nextChannelId) => this.emit(nextChannelId),
      flushDraftSync: (nextChannelId) => this.storage.flushDraftSync(nextChannelId),
      focused,
      appActive: this.appActive,
      markViewedThroughLatestMessage: (nextChannelId) => this.markViewedThroughLatestMessage(nextChannelId),
    });
  }

  /**
   * Installs a session obtained outside the cookie-capturing transport (device sign-in hands over a raw
   * token in the response body) the same way boot restoration does, then persists it through the normal session persistence so a restart stays signed in even if a follow-up refresh cannot reach the server.
   */
  adoptSession(sessionToken: string, user: PersistedAuthUser): void {
    this.invalidateSessionRefresh();
    this.setSessionUser(normalizeSessionUser(user));
    this.session.sessionToken = sessionToken;
    this.session.sessionChecked = true;
    apiClient.noteSessionOutcome("signed-in");
    apiClient.setSessionToken(sessionToken);
    apiClient.setWebSocketToken(null);
    apiClient.restoreCachedUser(user);
    this.storage.persistSession(this.session.sessionToken, this.session.user);
    this.emit();
  }

  /**
   * Mirrors a cloud session written or cleared by another window or tab without
   * writing back to persistence, so cross-window sync cannot echo or wipe the
   * stored session.
   */
  applyExternalSession(
    sessionToken: string | null,
    user: PersistedAuthUser | null,
    options?: ExternalSessionOptions,
  ): void {
    const token = typeof sessionToken === "string" && sessionToken.length > 0 ? sessionToken : null;
    const pendingCookieIdentity = !token && options?.pendingCookieIdentity === true;
    const nextUser = token ? normalizeSessionUser(user) : null;
    if (!token) {
      // Fence any in-flight session read even when local auth already looks signed out.
      this.invalidateSessionRefresh();
      apiClient.invalidatePendingSessionCheck();
    }
    const currentUser = this.session.user;
    const apiUser = apiClient.getCurrentUser();
    const sameUser = (currentUser?.id ?? null) === (nextUser?.id ?? null)
      && (currentUser?.username ?? null) === (nextUser?.username ?? null)
      && (currentUser?.emailVerified ?? false) === (nextUser?.emailVerified ?? false)
      && (currentUser?.plan ?? null) === (nextUser?.plan ?? null)
      && (currentUser?.effectivePlan ?? null) === (nextUser?.effectivePlan ?? null)
      && (currentUser?.tier ?? null) === (nextUser?.tier ?? null)
      && (currentUser?.trialEndsAt ?? null) === (nextUser?.trialEndsAt ?? null);
    const sameApi = !apiClient.isChangingSession()
      && apiClient.getSessionToken() === token
      && (apiUser?.id ?? null) === (nextUser?.id ?? null)
      && (apiUser?.emailVerified ?? false) === (nextUser?.emailVerified ?? false)
      && (apiUser?.plan ?? null) === (nextUser?.plan ?? null)
      && (apiUser?.effectivePlan ?? null) === (nextUser?.effectivePlan ?? null)
      && (apiUser?.tier ?? null) === (nextUser?.tier ?? null)
      && (apiUser?.trialEndsAt ?? null) === (nextUser?.trialEndsAt ?? null)
      && (token
        ? (!nextUser || apiClient.getConfirmedDisplayUser()?.id === nextUser.id)
        : pendingCookieIdentity
          ? apiClient.isDisplayScopePending()
          : (!apiClient.isDisplayScopePending() && !apiClient.isCookieIdentityUnresolved()));
    if (this.session.sessionToken === token && sameUser && sameApi) return;

    this.invalidateSessionRefresh();
    apiClient.invalidatePendingSessionCheck();
    if (!token) {
      this.stopRealtime();
      this.closeAllConnections();
      this.setComposerAccount(null);
      this.session.sessionToken = null;
      this.session.user = null;
      this.session.sessionChecked = !pendingCookieIdentity;
      clearSignedOutSessionChannels(this.storage.channelStates.values());
      apiClient.setSessionToken(null, pendingCookieIdentity ? { cookieIdentity: "pending" } : undefined);
      apiClient.setWebSocketToken(null);
      this.emit();
      return;
    }

    const previousIdentity = getSessionIdentity(this.session.user);
    const nextIdentity = getSessionIdentity(nextUser);
    if (previousIdentity && previousIdentity !== nextIdentity) {
      this.stopRealtime();
      this.closeAllConnections();
      clearSignedOutSessionChannels(this.storage.channelStates.values());
    }
    this.setSessionUser(nextUser);
    this.session.sessionToken = token;
    this.session.sessionChecked = true;
    apiClient.setSessionToken(token);
    apiClient.setWebSocketToken(null);
    apiClient.restoreCachedUser(user);
    this.emit();
  }

  clearSession(): void {
    this.invalidateSessionRefresh();
    clearChatControllerSessionState({
      channelStates: this.storage.channelStates.values(),
      clearSessionIdentity: () => {
        this.session.sessionToken = null;
        this.setSessionUser(null);
        this.session.sessionChecked = false;
        this.storage.deleteSession();
        apiClient.setSessionToken(null);
      },
      closeAllConnections: () => this.closeAllConnections(),
      emit: () => this.emit(),
      stopRealtime: () => this.stopRealtime(),
    });
  }

  setAppActive(appActive: boolean): void {
    if (this.appActive === appActive) return;
    this.appActive = appActive;
    if (!appActive) {
      this.realtime.stopVerificationPolling();
      this.realtime.stopSessionRetry();
      return;
    }
    this.markFocusedViewsViewed();
    this.realtime.syncVerificationPolling();
    void this.refreshSession()
      .then(() => {
        if (this.appActive) this.markFocusedViewsViewed();
      })
      .catch(() => {});
  }

  reset(clearSession = false): void {
    this.invalidateSessionRefresh();
    resetChatControllerRuntime({
      channelStates: this.storage.channelStates,
      clearApiSessionToken: () => apiClient.setSessionToken(null),
      clearDraftSyncTimer: (channel) => this.storage.clearDraftSyncTimer(channel),
      clearSessionIdentity: () => {
        this.session.sessionToken = null;
        this.setSessionUser(null);
      },
      closeAllConnections: () => this.closeAllConnections(),
      deleteSession: () => this.storage.deleteSession(),
      deleteTranscript: (channelId) => this.storage.deleteTranscript(channelId),
      emit: () => this.emit(),
      persistChannelState: (channelId) => {
        this.storage.persistChannelState(channelId);
        this.storage.persistComposer(channelId);
      },
      persistSession: () => this.storage.persistSession(this.session.sessionToken, this.session.user),
      shouldClearSession: clearSession,
      stopRealtime: () => this.stopRealtime(),
    });
  }

  dispose(): void {
    this.invalidateSessionRefresh();
    this.stopWatchingComposerAccount?.();
    this.stopWatchingComposerAccount = undefined;
    chatLog.info("dispose controller", {
      listeners: this.listeners.size,
      connections: countOpenConnections(this.storage.channelStates.values()),
    });
    disposeChatControllerRuntime({
      channelStates: this.storage.channelStates,
      clearNotifications: () => this.alerts.clear(),
      clearView: () => this.listeners.clear(),
      closeAllConnections: () => this.closeAllConnections(),
      flushDraftSync: (channelId) => this.storage.flushDraftSync(channelId),
      resetNotifier: () => {
        this.notifyFn = () => {};
        this.openMessageFn = undefined;
      },
      stopRealtime: () => this.stopRealtime(),
    });
  }

  send(content: string, replyToId?: string): boolean {
    return this.sendToChannel(DEFAULT_CHAT_CHANNEL_ID, content, replyToId);
  }

  sendToChannel(channelId: string, content: string, replyToId?: string): boolean {
    const scope = this.getComposerScope();
    if (!scope) return false;
    const normalizedChannelId = normalizeChannelId(channelId);
    if (!this.channelCatalog.canReadChannel(normalizedChannelId)) return false;
    const channel = this.ensureChannelState(normalizedChannelId);
    return sendChatMessageToChannel({
      channelId: normalizedChannelId,
      channel,
      content,
      replyToId,
      user: this.session.user,
      scope: this.outgoingScope(scope),
      ensureConnection: () => this.ensureConnection(normalizedChannelId),
      getVisibleMessages: () => this.getVisibleMessages(normalizedChannelId),
      nextPendingMessageId: () => `local:${Date.now()}:${this.pendingMessageSeq += 1}`,
      persistChannelState: () => this.storage.persistComposer(normalizedChannelId),
      emit: () => this.emit(normalizedChannelId),
      mergeMessages: (messages) => this.mergeMessages(normalizedChannelId, messages),
      notify: this.notifyFn,
    });
  }

  /**
   * Whether the server takes images, so the composer offers them. Until it
   * says so, chat stays text only and an older server never sees an upload.
   */
  attachmentsSupported(): boolean {
    return apiClient.chatAttachmentsSupported();
  }

  subscribeAttachmentSupport(listener: () => void): () => void {
    return apiClient.subscribeChatAttachmentSupport(listener);
  }

  /** Adds images to the channel's next message and starts uploading them; returns how many were taken. */
  attachToChannel(channelId: string, uploads: ChatAttachmentUpload[]): number {
    if (!this.getComposerScope()) return 0;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    if (!this.channelCatalog.canReadChannel(normalizedChannelId) || uploads.length === 0) return 0;
    return addDraftAttachments(
      () => channel.draftAttachments,
      (entries) => { channel.draftAttachments = entries; },
      uploads,
      this.draftAttachmentDeps(normalizedChannelId),
    );
  }

  removeChannelAttachment(channelId: string, localId: string): void {
    if (!this.getComposerScope()) return;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    const removed = channel.draftAttachments.filter((entry) => entry.localId === localId);
    if (removed.length === 0) return;
    discardDraftAttachments(removed);
    channel.draftAttachments = channel.draftAttachments.filter((entry) => entry.localId !== localId);
    this.emit(normalizedChannelId);
  }

  retryChannelAttachment(channelId: string, localId: string): boolean {
    if (!this.getComposerScope()) return false;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    return retryDraftAttachment(() => channel.draftAttachments, localId, this.draftAttachmentDeps(normalizedChannelId));
  }

  private draftAttachmentDeps(channelId: string) {
    return {
      channelId,
      upload: this.uploadAttachment,
      emit: () => this.emit(channelId),
      notify: (notification: AppNotificationRequest) => this.notifyFn(notification),
      nextLocalId: () => `draft-image:${this.draftAttachmentSeq += 1}`,
    };
  }

  /**
   * Posts one picture with an optional caption as the user's own message, as
   * Share to Chat does: uploads it, then sends it, leaving the channel's
   * draft alone. Rejects with a sentence that says what went wrong.
   */
  async postImage(
    channelId: string,
    upload: ChatAttachmentUpload & { previewUrl?: string | null },
    caption: string,
    options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {},
  ): Promise<ChatMessage> {
    const normalizedChannelId = normalizeChannelId(channelId);
    const user = this.session.user;
    const account = this.getComposerScope();
    if (!account || !user?.emailVerified) throw new Error("Sign in with a verified email to post in chat.");
    const scope = this.outgoingScope(account);
    let attachment;
    try {
      attachment = await this.uploadAttachment(normalizedChannelId, upload, {
        signal: options.signal ?? new AbortController().signal,
        onProgress: (fraction) => { if (scope.isCurrent()) options.onProgress?.(fraction); },
      });
    } catch (error) {
      throw new Error(scope.isCurrent() ? describeChatImageError(error) : "The chat session changed.");
    }
    if (!scope.isCurrent()) throw new Error("The chat session changed.");
    const channel = this.ensureChannelState(normalizedChannelId);
    return postImageMessageToChannel({
      channelId: normalizedChannelId,
      channel,
      content: caption,
      attachment,
      previewUrl: upload.previewUrl ?? null,
      user,
      scope,
      getVisibleMessages: () => this.getVisibleMessages(normalizedChannelId),
      nextPendingMessageId: () => `local:${Date.now()}:${this.pendingMessageSeq += 1}`,
      emit: () => this.emit(normalizedChannelId),
      mergeMessages: (messages) => this.mergeMessages(normalizedChannelId, messages),
      send: (content, clientMessageId, attachmentIds) => (
        apiClient.sendMessage(normalizedChannelId, content, undefined, clientMessageId, attachmentIds)
      ),
    });
  }

  /** Sends a failed message again with the same images and idempotency key. */
  retryChannelMessage(channelId: string, messageId: string): boolean {
    const scope = this.getComposerScope();
    if (!scope || !this.session.user?.emailVerified) return false;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    return retryChatMessageInChannel({
      channel,
      messageId,
      scope: this.outgoingScope(scope),
      ensureConnection: () => this.ensureConnection(normalizedChannelId),
      emit: () => this.emit(normalizedChannelId),
      mergeMessages: (messages) => this.mergeMessages(normalizedChannelId, messages),
      notify: this.notifyFn,
    });
  }

  async editChannelMessage(channelId: string, messageId: string, content: string): Promise<boolean> {
    const isCurrent = this.captureSessionScope();
    if (!isCurrent()) return false;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    const messageContent = content.trim();
    const latestOwnMessage = [...getVisibleMessages(channel)]
      .reverse()
      .find((message) => (
        message.user.id === this.session.user?.id
        && !message.clientStatus
      ));
    // The images stay with an edit, so a message that has them may lose its text.
    if (!messageContent && !(latestOwnMessage?.id === messageId && latestOwnMessage.attachments?.length)) return false;
    if (!latestOwnMessage || latestOwnMessage.id !== messageId) {
      this.notifyFn({ body: "Only your latest sent message can be edited.", type: "error" });
      return false;
    }
    if (!isEditableOnGloom(latestOwnMessage)) {
      this.notifyFn({ body: DISCORD_MESSAGE_EDIT_NOTICE, type: "error" });
      return false;
    }
    if (!isWithinChatMessageEditWindow(latestOwnMessage)) {
      this.notifyFn({ body: `Messages can only be edited within ${CHAT_MESSAGE_EDIT_WINDOW_LABEL}.`, type: "error" });
      return false;
    }
    if (latestOwnMessage.content === messageContent) return true;

    try {
      const message = await apiClient.editMessage(normalizedChannelId, messageId, messageContent);
      if (!isCurrent()) return false;
      this.mergeMessages(normalizedChannelId, [message]);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      const errorMessage = error instanceof Error && error.message
        ? error.message
        : "Failed to edit message.";
      this.notifyFn({ body: errorMessage, type: "error" });
      return false;
    }
  }

  /**
   * Adds or takes back your reaction with one emoji. The chip moves at once;
   * the server's answer settles it, and a refusal puts it back and says why.
   */
  async toggleChannelReaction(channelId: string, messageId: string, emoji: string): Promise<boolean> {
    const isCurrent = this.captureSessionScope();
    if (!isCurrent()) return false;
    const normalizedChannelId = normalizeChannelId(channelId);
    const channel = this.ensureChannelState(normalizedChannelId);
    const user = this.session.user;
    if (!user?.emailVerified) return false;
    const message = channel.messages.find((entry) => entry.id === messageId);
    if (!message) return false;
    const reacted = !(message.reactions ?? []).some((reaction) => reaction.emoji === emoji && reaction.me);
    const self = { id: user.id, username: user.username, displayName: user.username };
    this.replaceMessageReactions(normalizedChannelId, messageId, (current) => withOwnReaction(current, emoji, reacted, self));
    try {
      const update = await apiClient.setChatReaction(normalizedChannelId, messageId, emoji, reacted);
      if (!isCurrent()) return false;
      this.replaceMessageReactions(normalizedChannelId, messageId, () => update.reactions);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      // Only this change is undone; what others did meanwhile stays.
      this.replaceMessageReactions(normalizedChannelId, messageId, (current) => withOwnReaction(current, emoji, !reacted, self));
      const body = error instanceof Error && error.message ? error.message : "Failed to react.";
      this.notifyFn({ body, type: "error" });
      return false;
    }
  }

  /** A message's reactions as everyone reading the channel just got them. */
  applyReactionsUpdate(update: ChatReactionsUpdate): void {
    if (this.options.bindComposerToApiSession && !this.getPrivateReaderId()) return;
    this.replaceMessageReactions(normalizeChannelId(update.channelId), update.messageId, () => update.reactions);
  }

  private replaceMessageReactions(
    channelId: string,
    messageId: string,
    next: (current: ChatReaction[]) => ChatReaction[],
  ): void {
    const channel = this.storage.channelStates.get(channelId);
    if (!channel) return;
    const index = channel.messages.findIndex((entry) => entry.id === messageId);
    if (index < 0) return;
    const message = channel.messages[index]!;
    channel.messages = channel.messages.map((entry, entryIndex) => (
      entryIndex === index ? { ...message, reactions: next(message.reactions ?? []) } : entry
    ));
    this.storage.persistTranscript(channelId);
    this.emit(channelId);
  }

  ensureConnection(channelId = DEFAULT_CHAT_CHANNEL_ID): void {
    const normalizedChannelId = normalizeChannelId(channelId);
    if (!this.channelCatalog.canReadChannel(normalizedChannelId)) return;
    const channel = this.ensureChannelState(normalizedChannelId);
    const scope = this.getComposerScope();
    ensureChatChannelConnection({
      channelId: normalizedChannelId,
      channel,
      canConnect: () => this.getComposerScope() === scope && this.channelCatalog.canReadChannel(normalizedChannelId),
      stopSafetyRefresh: () => this.realtime.stopSafetyRefresh(),
      startSafetyRefresh: () => this.realtime.startSafetyRefresh(),
      // Connecting every conversation a session reads live reads each, a few at a time unless a view has it open.
      refreshMessages: () => this.messageLoading.runMessagesRefresh(normalizedChannelId, { showLoading: true, background: true }),
      connectChannel: (nextChannelId, onMessage, onDisconnect) => (
        apiClient.connectChannel(nextChannelId, (message) => {
          if (this.getComposerScope() === scope && this.channelCatalog.canReadChannel(nextChannelId)) onMessage(message);
        }, () => {
          if (this.storage.getComposerAccount() === scope) onDisconnect();
        })
      ),
      mergeMessages: (messages) => this.mergeMessages(normalizedChannelId, messages),
    });
  }

  private emit(channelId?: string): void {
    // A message moves its conversation in every sidebar, not only in the panes
    // reading that channel, so a change of order reaches them all.
    const activity = this.conversationActivity();
    const moved = activity !== this.announcedActivity;
    this.announcedActivity = activity;
    const composerChanged = this.updateAnnouncedComposerScope();
    this.notifyListeners(moved || composerChanged ? undefined : channelId);
    this.unreadPeople.sync();
  }

  /**
   * When each direct and group conversation last had a message, from the
   * messages this device holds and what the server reports. The same object
   * until one of them changes, so a view can tell without comparing.
   */
  private conversationActivity(): ConversationActivity {
    const next: Record<string, number> = {};
    const includeLocal = this.getComposerScope() !== null;
    for (const channel of this.channelCatalog.getChannels()) {
      if (!isPeopleConversation(channel)) continue;
      const at = lastConversationActivity(channel, this.storage.channelStates.get(channel.id), includeLocal);
      if (at !== NO_ACTIVITY) next[channel.id] = at;
    }
    const previous = this.activityOfConversations;
    const ids = Object.keys(next);
    if (ids.length === Object.keys(previous).length && ids.every((id) => previous[id] === next[id])) return previous;
    this.activityOfConversations = next;
    return next;
  }

  private applyChannelState(state: ChatChannelState): void {
    const channel = this.ensureChannelState(state.channelId);
    const wasWatched = channel.watched;
    channel.notificationsEnabled = state.notificationsEnabled;
    channel.watched = state.watched ?? state.notificationsEnabled;
    channel.unreadCount = state.unreadCount;
    channel.lastViewedMessageId = state.lastReadMessageId ?? channel.lastViewedMessageId;
    if (channel.watched !== wasWatched) this.ensureOpenChannelConnections();
  }

  private closeAllConnections(): void {
    closeAllChannelConnections(this.storage.channelStates.values());
  }

  /** Live updates stop, and so do alerts still waiting to go up: nobody signed in reads them. */
  private stopRealtime(): void {
    this.realtime.stopAll();
    this.alerts.clear();
    this.unreadPeople.clear();
  }

  private applySignedOutSession(): void {
    this.setComposerAccount(null);
    applySignedOutChatControllerSession({
      channelStates: this.storage.channelStates.values(),
      closeAllConnections: () => this.closeAllConnections(),
      emit: () => this.emit(),
      deleteSession: () => this.storage.deleteSession(),
      session: this.session,
      stopRealtime: () => this.stopRealtime(),
    });
  }

  // A first DM may arrive before this device knows the channel. Refresh
  // membership and mutes together instead of guessing from the sender.
  private recoverConversations(): void {
    const current = this.captureSessionScope();
    if (!current()) return;
    void this.channelCatalog.refreshChatState(current).catch(() => {
      if (current()) this.realtime.scheduleSessionRetry();
    });
  }

  /** Each channel read live reads its latest page in full, after any read already out. */
  private resyncConnectedChannels(): void {
    const isCurrent = this.captureSessionScope();
    if (!isCurrent()) return;
    this.mentionCandidates.invalidate();
    this.recoverConversations();
    for (const channelId of markConnectedChannelsForBackfill(this.readableChannelStates())) {
      const inFlight = this.ensureChannelState(channelId).refreshMessagesPromise ?? Promise.resolve();
      void inFlight
        .catch(() => {})
        .then(() => {
          if (!isCurrent()) return;
          return this.messageLoading.runMessagesRefresh(channelId, { showLoading: false, background: true });
        })
        .catch(() => {});
    }
  }

  private *readableChannelStates(): IterableIterator<[string, ChannelRuntimeState]> {
    // An open view can outlive its membership. Check the reader once for the whole list.
    const ids = this.channelCatalog.readableChannelIds();
    if (!ids) return;
    for (const entry of this.storage.channelStates) {
      if (ids.has(entry[0])) yield entry;
    }
  }

  private ensureOpenChannelConnections(): void {
    const readable = [...this.readableChannelStates()];
    for (const [id, state] of readable) {
      if (state.openViewCount > 0) void this.mentionCandidates.load(id);
    }
    const conversations = new Set(this.channelCatalog.getChannels().filter(isPeopleConversation).map((channel) => channel.id));
    const channelIds = getOpenConnectionChannelIds(readable, (channelId) => conversations.has(channelId));
    closeInactiveChannelConnections(this.storage.channelStates, channelIds);
    for (const channelId of channelIds) {
      this.ensureConnection(channelId);
    }
  }

  private mergeMessages(
    channelIdOrMessages: string | ChatMessage[],
    maybeMessages?: ChatMessage[] | MergeMessagesOptions,
    maybeOptions?: MergeMessagesOptions,
  ): void {
    const channelId = Array.isArray(channelIdOrMessages) ? DEFAULT_CHAT_CHANNEL_ID : channelIdOrMessages;
    const messages = Array.isArray(channelIdOrMessages)
      ? channelIdOrMessages
      : (maybeMessages as ChatMessage[] | undefined) ?? [];
    const options = Array.isArray(channelIdOrMessages)
      ? maybeMessages as MergeMessagesOptions | undefined
      : maybeOptions;
    const channel = this.ensureChannelState(channelId);
    mergeChatMessages({
      channel,
      currentUser: this.session.user,
      messages,
      options,
      viewActive: this.appActive && channel.focusedViewCount > 0,
      markViewed: (persist) => this.markViewedThroughLatestMessage(channelId, persist),
    });
    this.storage.persistTranscript(channelId);
    const conversation = this.channelCatalog.getChannels().find((entry) => entry.id === channelId);
    if (conversation?.kind === "direct") {
      const latest = channel.messages.at(-1)?.createdAt;
      if (latest) this.mentionCandidates.recordConversation(
        [conversation.dmUser?.id, ...(conversation.members ?? []).map((member) => member.id)]
          .filter((id): id is string => !!id && id !== this.session.user?.id),
        latest,
      );
    }
    this.emit(channelId);
  }

  private handleChatNotification(
    notification: ChatNotification,
    options: { countUnread?: boolean } = {},
  ): void {
    if (!this.getAlertAccountId()) return;
    this.alerts.handle(notification, options);
    if (options.countUnread !== false && !this.channelCatalog.getChannels().some((channel) => channel.id === notification.channelId)) {
      this.recoverConversations();
    }
  }

  private getUnreadMentionCount(channelId: string): number {
    const channel = this.ensureChannelState(channelId);
    return getUnreadMentionMessages(channel, this.session.user).length;
  }

  private markFocusedViewsViewed(): void {
    for (const [channelId, channel] of this.storage.channelStates) {
      if (channel.focusedViewCount === 0) continue;
      if (this.markViewedThroughLatestMessage(channelId)) {
        this.emit(channelId);
      }
    }
  }

  private markViewedThroughLatestMessage(channelId: string, persist = true): boolean {
    if (!this.channelCatalog.canReadChannel(channelId)) return false;
    const channel = this.ensureChannelState(channelId);
    return markChatChannelViewedThroughLatestMessage({
      channel,
      canSyncReadState: !!this.session.user?.emailVerified,
      persist,
      persistChannelState: () => this.storage.persistChannelState(channelId),
      syncReadState: (messageId) => {
        const isCurrent = this.captureSessionScope();
        if (!isCurrent()) return;
        void apiClient.updateChatChannelState(channelId, {
          readThroughMessageId: messageId,
        }).then((state) => {
          if (!isCurrent()) return;
          this.applyChannelState(state);
          this.emit();
        }).catch(() => {});
      },
    });
  }

  private getVisibleMessages(channelId: string): ChatMessage[] {
    const channel = this.ensureChannelState(channelId);
    return this.getComposerScope() ? getVisibleMessages(channel) : channel.messages;
  }
}

export const chatController = new ChatController({ bindComposerToApiSession: true });
registerAccountSession(chatController);
