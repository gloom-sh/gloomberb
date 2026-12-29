import { appBadgeLabel } from "../../../../notifications/app-badge";
import type { ChatControllerSnapshot } from "./controller/state";
import { isPeopleConversation } from "./conversation-recency";
import { isMutedConversation } from "./muted";
import type { ChatStatusPreviewItem } from "./status-preview";

type BadgeSnapshot = Pick<ChatControllerSnapshot, "channels" | "channelStates" | "hasSavedSession" | "unreadPeople" | "user">;

/** Each watched room and each unmuted DM partner counts once on both badges. */
export function unreadTotal(snapshot: BadgeSnapshot): number {
  if (!snapshot.user && !snapshot.hasSavedSession) return 0;
  const channels = new Map(snapshot.channels.map((channel) => [channel.id, channel]));
  const unread = new Set<string>();
  for (const state of snapshot.channelStates) {
    if (state.unreadCount <= 0 || !(state.watched ?? state.notificationsEnabled)) continue;
    const channel = channels.get(state.channelId);
    if (!channel) continue;
    unread.add(channel.kind === "direct" ? `dm:${channel.dmUser?.id ?? channel.id}` : `room:${channel.id}`);
  }
  return unread.size;
}

/** The newest unread message for you, and where it is. */
interface LatestUnreadForYou {
  channelId: string;
  /** Null for a DM whose unread messages are not on this device: it opens at the conversation. */
  messageId: string | null;
  senderName: string;
  /** It came in a DM or group chat you have not muted; otherwise it mentions or replies to you. */
  direct: boolean;
}

/** Who appears in the separate sender preview, including mentions and replies. */
export interface UnreadForYou {
  /** The person who wrote to you last; null when nobody wants you. */
  latest: LatestUnreadForYou | null;
  /** Everyone who sent you an unread DM or group message, or mentioned or replied to you, each once; in a DM or group you muted, only the latter. */
  people: number;
}

const NOBODY: UnreadForYou = { latest: null, people: 0 };

/**
 * Everyone who sent you an unread DM or group message, and everyone whose unread message in any other
 * channel, or in a DM or group you muted, mentions or replies to you, each once however many messages they sent or where; with the newest of those messages and how many there are.
 */
export function unreadForYou(snapshot: BadgeSnapshot): UnreadForYou {
  if (!snapshot.user && !snapshot.hasSavedSession) return NOBODY;
  const channels = new Map(snapshot.channels.map((channel) => [channel.id, channel]));
  const states = new Map(snapshot.channelStates.map((state) => [state.channelId, state]));
  const people = new Set<string>();
  let latest: LatestUnreadForYou | null = null;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const [channelId, who] of Object.entries(snapshot.unreadPeople)) {
    const channel = channels.get(channelId);
    const direct = !!channel && isPeopleConversation(channel) && !isMutedConversation(channel, states.get(channelId));
    for (const id of direct ? who.senders : who.mentioners) people.add(id);
    const newest = who.latestForYou;
    if (!newest || newest.at <= latestAt) continue;
    latest = { channelId, messageId: newest.messageId, senderName: newest.senderName, direct };
    latestAt = newest.at;
  }
  return { latest, people: people.size };
}

/**
 * The message on arrival, while the status bar may show it: until its conversation is read, or muted, which
 * leaves only one that mentions or replies to you.
 */
export function arrivingForYou(
  snapshot: Pick<BadgeSnapshot, "channels" | "channelStates">,
  preview: ChatStatusPreviewItem | null,
): ChatStatusPreviewItem | null {
  const state = preview && snapshot.channelStates.find((entry) => entry.channelId === preview.channelId);
  if (!state || state.unreadCount <= 0) return null;
  if (!isMutedConversation(snapshot.channels.find((entry) => entry.id === preview.channelId), state)) return preview;
  return preview.mentionsYou ? { ...preview, direct: false } : null;
}

interface UnreadBadgeOptions {
  controller: {
    subscribe(listener: (snapshot: BadgeSnapshot) => void): () => void;
  };
  setBadge(label: string): void;
}

/**
 * Keeps the app badge on {@link unreadTotal}: one `setBadge` per change of the label, none while
 * it stays the same (past 99 it reads `99+` however many more arrive), and a clear when stopped, as when the plugin is turned off.
 */
export function watchUnreadBadge({ controller, setBadge }: UnreadBadgeOptions): () => void {
  let applied = "";

  const apply = (label: string) => {
    if (label === applied) return;
    applied = label;
    try {
      setBadge(label);
    } catch {
      // The badge is a courtesy; a host that fails must not break chat updates.
    }
  };
  const stopController = controller.subscribe((snapshot) => apply(appBadgeLabel(unreadTotal(snapshot))));
  return () => {
    stopController();
    apply("");
  };
}
