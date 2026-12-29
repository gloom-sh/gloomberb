import type { ChatChannel, ChatMessage, ChatUserSummary } from "../../../../api-client";

/** A person on the Gloom Discord with no linked Gloom account. */
export function isDiscordGhost(user: Pick<ChatUserSummary, "accountType"> | null | undefined): boolean {
  return user?.accountType === "discord";
}

/** A managed assistant (Gloombot, Gloom Wire, the AI desk personas): an account Gloom runs, not a person. */
export function isManagedBot(user: Pick<ChatUserSummary, "accountType"> | null | undefined): boolean {
  return user?.accountType === "managed_llm";
}

/** Only the bot members of a private group where the reader is the sole person. */
export function privateGroupBotIds(
  channel: ChatChannel | undefined,
  viewerId: string | undefined,
): ReadonlySet<string> | null {
  if (channel?.kind !== "group" || !viewerId || !channel.members) return null;
  const bots = new Set<string>();
  let viewerPresent = false;
  for (const member of channel.members) {
    if (member.id === viewerId && member.accountType === "human") viewerPresent = true;
    else if (isManagedBot(member)) bots.add(member.id);
    else return null;
  }
  return viewerPresent && bots.size > 0 ? bots : null;
}

/** Gloom Wire: the account that posts headlines, the day's calendar and pull requests into the topic channels. */
const GLOOM_WIRE_USER_ID = "managed-llm-gloomwire";

/** A Gloom Wire post: there to read, so unread only when it mentions you. */
export function isGloomWire(user: Pick<ChatUserSummary, "id"> | null | undefined): boolean {
  return user?.id === GLOOM_WIRE_USER_ID;
}

/**
 * A reply quotes its author by name only, so whether that author is a managed assistant comes from the
 * users the pane has seen.
 */
export function isQuotedAuthorManagedBot(
  quoted: { user: { username?: string | null } },
  userByUsername: ReadonlyMap<string, ChatUserSummary>,
  /** The quoted message, when the pane holds it. */
  findQuoted?: () => Pick<ChatMessage, "announcement"> | null | undefined,
): boolean {
  const username = quoted.user.username?.toLowerCase();
  return !!username && isManagedBot(userByUsername.get(username)) && !findQuoted?.()?.announcement;
}

/** A message among those the pane holds, by id. */
export function heldMessage(messages: readonly ChatMessage[], id: string | null | undefined): ChatMessage | null {
  return id ? messages.find((message) => message.id === id) ?? null : null;
}

/** The name a message is signed with: the username, or for a ghost that has none the Discord name it carries. */
export function chatAuthorName(user: Pick<ChatUserSummary, "username" | "displayName" | "accountType">): string {
  return user.username ?? ((isDiscordGhost(user) && user.displayName?.trim()) || "anon");
}
