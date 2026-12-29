import type { ChatChannel, ChatChannelState } from "../../../../api-client";
import type { ChannelUnreadPeople } from "./controller/state";
import { isPeopleConversation } from "./conversation-recency";

/**
 * Whether a DM or group chat is muted: a message there alerts and counts as unread only when it mentions
 * or replies to you. Public and team channels are off until asked for, so off is no mute there.
 */
export function isMutedConversation(
  channel: Pick<ChatChannel, "kind"> | undefined,
  state: Pick<ChatChannelState, "notificationsEnabled"> | undefined,
): boolean {
  return !!channel && isPeopleConversation(channel) && state?.notificationsEnabled === false;
}

/** The unread messages a conversation shows: all of them, or in a muted DM or group the ones that mention or reply to you. */
export function shownUnreadCount(
  channel: Pick<ChatChannel, "kind"> | undefined,
  state: Pick<ChatChannelState, "notificationsEnabled" | "unreadCount">,
  people: ChannelUnreadPeople | undefined,
): number {
  if (state.unreadCount <= 0) return 0;
  return isMutedConversation(channel, state) ? people?.forYouCount ?? 0 : state.unreadCount;
}
