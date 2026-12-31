import type {
  AppNotificationDelivery,
  AppNotificationRequest,
} from "../../../../../types/plugin";
import { apiClient, type ChatChannel, type ChatMessage, type ChatNotification } from "../../../../../api-client";
import type { ChannelRuntimeState, MergeMessagesOptions } from "./state";
import { formatChatPaneTitle } from "../channel-labels";
import { isPeopleConversation } from "../conversation-recency";
import { isMutedConversation } from "../muted";
import type { ChatStatusPreview } from "../status-preview";
import {
  chatMessageLine,
  formatChannelToast,
  formatMentionToast,
  formatReplyToast,
} from "./utils";

/** How long an app in the background holds a chat banner. */
const BACKGROUND_ALERT_DELAY_MS = 2_000;

type Notify = (notification: AppNotificationRequest) => AppNotificationDelivery | void;

interface ChatNotificationAlertsOptions {
  getAccountId?: () => string | null;
  getAppActive: () => boolean;
  ensureChannelState: (channelId: string) => ChannelRuntimeState;
  mergeMessages: (channelId: string, messages: ChatMessage[], options?: MergeMessagesOptions) => void;
  getChannel: (channelId: string) => ChatChannel | undefined;
  getNotify: () => Notify;
  getOpenMessage: () => ((channelId: string, messageId: string) => void) | undefined;
  /** Where a message for you shows on arrival instead of a toast, while the status bar has room. */
  statusPreview: ChatStatusPreview;
}

/** Whether this window holds the message as read: its read marker is at or after it. */
function isReadHere(channel: ChannelRuntimeState, messageId: string): boolean {
  const viewedId = channel.lastViewedMessageId;
  if (!viewedId) return false;
  if (viewedId === messageId) return true;
  const viewedIndex = channel.messages.findIndex((message) => message.id === viewedId);
  if (viewedIndex < 0) return false;
  const messageIndex = channel.messages.findIndex((message) => message.id === messageId);
  return messageIndex >= 0 && messageIndex <= viewedIndex;
}

/** Tells the server how a notification reached the reader. */
function acknowledge(notification: ChatNotification, seen: boolean): void {
  void apiClient.markChatNotificationsDelivered([notification.id], { seen }).catch(() => {});
}

/** Decides, once per message, whether a chat notification shows in the status bar, as a toast or as a desktop banner. */
export class ChatNotificationAlerts {
  private readonly notifiedMessageIds = new Set<string>();
  private readonly waiting = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeDeliveries = new Set<() => void>();
  private generation = 0;
  private ownerAccountId: string | null = null;
  /** False in a popped-out window: the main window raises the background banners. */
  raisesBackgroundAlerts = true;
  backgroundDelayMs = BACKGROUND_ALERT_DELAY_MS;

  constructor(private readonly options: ChatNotificationAlertsOptions) {}

  handle(notification: ChatNotification, options: { countUnread?: boolean } = {}): void {
    const accountId = this.options.getAccountId?.() ?? null;
    if (this.options.getAccountId && !accountId) return;
    if (this.ownerAccountId !== null && this.ownerAccountId !== accountId) {
      this.clear();
    }
    this.ownerAccountId = accountId;

    this.options.mergeMessages(notification.channelId, [notification.message], { countUnread: options.countUnread });
    if (this.notifiedMessageIds.has(notification.messageId)) {
      // Shown here already; this copy came back on a reconnect.
      acknowledge(notification, false);
      return;
    }
    if (this.waiting.has(notification.id) || this.settledHere(notification)) return;

    if (this.options.getAppActive()) {
      this.present(notification, this.generation, accountId);
      return;
    }
    if (!this.raisesBackgroundAlerts) return;
    const generation = this.generation;
    this.waiting.set(notification.id, setTimeout(() => {
      this.waiting.delete(notification.id);
      if (!this.isCurrentAlert(generation, accountId)) return;
      void this.presentIfUnseen(notification, generation, accountId);
    }, this.backgroundDelayMs));
  }

  /** Drops what is waiting and what was shown, as on sign-out or account change. */
  clear(): void {
    this.generation += 1;
    this.ownerAccountId = null;
    for (const timer of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
    for (const dismiss of [...this.activeDeliveries]) {
      this.activeDeliveries.delete(dismiss);
      try {
        dismiss();
      } catch {
        // Ignore host dismissal failures during account switches or teardown.
      }
    }
    this.notifiedMessageIds.clear();
    this.options.statusPreview.dismiss();
  }

  private isCurrentAlert(generation: number, accountId: string | null): boolean {
    if (generation !== this.generation) return false;
    if (!this.options.getAccountId) return true;
    return accountId !== null && this.options.getAccountId() === accountId;
  }

  /**
   * Nothing to raise: read here or open in front of the reader, which the server hears as seen, or a message
   * in a muted DM or group that neither mentions nor replies to the reader, which it hears as delivered.
   */
  private settledHere(notification: ChatNotification): boolean {
    const channel = this.options.ensureChannelState(notification.channelId);
    const viewing = this.options.getAppActive() && channel.focusedViewCount > 0;
    const seen = viewing || isReadHere(channel, notification.messageId);
    const muted = notification.type === "channel"
      && isMutedConversation(this.options.getChannel(notification.channelId), channel);
    if (!seen && !muted) return false;
    this.notifiedMessageIds.add(notification.messageId);
    acknowledge(notification, seen);
    return true;
  }

  private async presentIfUnseen(
    notification: ChatNotification,
    generation: number,
    accountId: string | null,
  ): Promise<void> {
    if (!this.isCurrentAlert(generation, accountId)) return;
    let unseen = true;
    try {
      const ids = await apiClient.getUnseenChatNotificationIds([notification.id]);
      unseen = ids.includes(notification.id);
    } catch {
      // A server that cannot say (an older one, a dropped request) gets the banner, as before.
    }
    if (!this.isCurrentAlert(generation, accountId) || this.notifiedMessageIds.has(notification.messageId)) return;
    if (!unseen) {
      // Read, or shown in front of the reader, on another device or window.
      this.notifiedMessageIds.add(notification.messageId);
      return;
    }
    if (this.settledHere(notification)) return;
    this.present(notification, generation, accountId);
  }

  /**
   * A DM or group message, a mention or a reply, while the app is in front: the status bar shows it in
   * place of the toast when it has room, and the server hears it was seen, as for a toast.
   */
  private presentInStatusBar(notification: ChatNotification, channel: ChatChannel | undefined): boolean {
    const conversation = !!channel && isPeopleConversation(channel);
    const mentionsYou = notification.type !== "channel";
    if (!this.options.getAppActive() || (!mentionsYou && !conversation)) return false;
    const { message } = notification;
    const sentAt = Date.parse(message.createdAt);
    const shown = this.options.statusPreview.offer({
      channelId: notification.channelId,
      messageId: notification.messageId,
      senderName: message.user.username?.trim() || message.user.displayName,
      direct: conversation && !isMutedConversation(channel, this.options.ensureChannelState(notification.channelId)),
      mentionsYou,
      text: chatMessageLine(message),
      at: Number.isFinite(sentAt) ? sentAt : Date.now(),
    });
    if (!shown) return false;
    this.notifiedMessageIds.add(notification.messageId);
    acknowledge(notification, true);
    return true;
  }

  private present(notification: ChatNotification, generation: number, accountId: string | null): void {
    if (!this.isCurrentAlert(generation, accountId)) return;
    const channel = this.options.getChannel(notification.channelId);
    if (this.presentInStatusBar(notification, channel)) return;
    const body = notification.type === "reply"
      ? formatReplyToast(notification.message)
      : notification.type === "mention"
        ? formatMentionToast(notification.message)
        : formatChannelToast(notification.message, channel?.kind === "direct");
    const openMessage = this.options.getOpenMessage();
    let dismissHandle: (() => void) | undefined;
    let actionDismissed = false;
    const dismissDelivery = () => {
      actionDismissed = true;
      const handle = dismissHandle;
      dismissHandle = undefined;
      if (!handle) return;
      this.activeDeliveries.delete(handle);
      try {
        handle();
      } catch {
        // Ignore host dismissal failures during click or account switches.
      }
    };
    const delivery = this.options.getNotify()({
      title: formatChatPaneTitle(channel, notification.channelId),
      body,
      type: "info",
      desktop: "when-inactive",
      browser: true,
      ...(openMessage ? {
        action: {
          label: "Open",
          onClick: () => {
            dismissDelivery();
            if (!this.isCurrentAlert(generation, accountId)) return;
            openMessage(notification.channelId, notification.messageId);
          },
        },
      } : {}),
    });
    if (typeof delivery?.dismiss === "function") {
      dismissHandle = delivery.dismiss;
      if (actionDismissed || !this.isCurrentAlert(generation, accountId)) {
        dismissDelivery();
        if (!this.isCurrentAlert(generation, accountId)) return;
      } else {
        this.activeDeliveries.add(dismissHandle);
      }
    }
    const toastVisible = !!delivery && delivery.toastVisible;
    // Nothing reached the reader: it stays pending for the email and the next reconnect.
    if (!toastVisible && !(delivery && delivery.desktopRequested)) return;
    this.notifiedMessageIds.add(notification.messageId);
    acknowledge(notification, toastVisible);
  }
}
