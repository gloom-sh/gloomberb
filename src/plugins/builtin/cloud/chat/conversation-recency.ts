import type { ChatChannel } from "../../../../api-client";

/** The recency of a conversation nothing is known about: it sorts after every dated one. */
export const NO_ACTIVITY = Number.NEGATIVE_INFINITY;

export function isPeopleConversation(channel: Pick<ChatChannel, "kind">): boolean {
  return channel.kind === "direct" || channel.kind === "group";
}

function timeOf(value: string | null | undefined): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : NO_ACTIVITY;
}

/**
 * When a conversation last had activity, in ms, or {@link NO_ACTIVITY}: the newest of what the server
 * reported for it and the newest message this device holds, sent or received.
 */
export function conversationActivityAt(
  channel: ChatChannel,
  held: { messageAt?: string | undefined; pendingAt?: string | undefined } = {},
): number {
  const known = Math.max(timeOf(channel.lastMessageAt), timeOf(held.messageAt), timeOf(held.pendingAt));
  if (known !== NO_ACTIVITY) return known;
  return isPeopleConversation(channel) ? timeOf(channel.created_at) : NO_ACTIVITY;
}

/** Newest first; a conversation with no known activity after every other, and equal to another. */
export function compareConversationActivity(left: number, right: number): number {
  const leftKnown = left !== NO_ACTIVITY && !Number.isNaN(left);
  const rightKnown = right !== NO_ACTIVITY && !Number.isNaN(right);
  if (leftKnown && rightKnown) return right - left;
  return Number(rightKnown) - Number(leftKnown);
}

/** The items newest first. */
export function sortByConversationActivity<T>(items: readonly T[], activityOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, at: activityOf(item) }))
    .sort((left, right) => compareConversationActivity(left.at, right.at) || left.index - right.index)
    .map((entry) => entry.item);
}

/** Newest message time (ms) of each direct and group conversation that has one, by channel id. */
export type ConversationActivity = Readonly<Record<string, number>>;

export function activityOfChannel(activity: ConversationActivity, channel: Pick<ChatChannel, "id">): number {
  return activity[channel.id] ?? NO_ACTIVITY;
}
