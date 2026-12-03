import type { ChatChannel, TeamSummary } from "../../../../api-client";
import { sortTeamChannels } from "../../../../team/model";
import {
  activityOfChannel,
  isPeopleConversation,
  sortByConversationActivity,
  type ConversationActivity,
} from "./conversation-recency";
import type { ChatSidebarSection } from "./sidebar-store";

interface SidebarHeaderBase {
  /** Stable row key, also the keyboard cursor's id for a header. */
  key: string;
  channels: ChatChannel[];
  expanded: boolean;
}

export type ChatSidebarRow =
  | (SidebarHeaderBase & { kind: "public-header" })
  | (SidebarHeaderBase & { kind: "team-header"; teamId: string; team: TeamSummary | null })
  | (SidebarHeaderBase & { kind: "direct-header" })
  | { kind: "channel"; key: string; channel: ChatChannel; teamId: string | null };

export type ChatSidebarHeaderRow = Exclude<ChatSidebarRow, { kind: "channel" }>;

export function isChatSidebarHeader(row: ChatSidebarRow): row is ChatSidebarHeaderRow {
  return row.kind !== "channel";
}

/** The key of the section header a channel sits under. */
export function chatSidebarHeaderKey(channel: ChatChannel): string {
  if (channel.kind === "team") return `team-header:${channel.teamId ?? channel.id}`;
  if (isPeopleConversation(channel)) return "direct-header";
  return "public-header";
}

interface ChatSidebarOrderInput {
  channels: readonly ChatChannel[];
  conversationActivity: ConversationActivity;
  getTeam: (teamId: string | undefined) => TeamSummary | null;
}

/**
 * The sidebar's sections, top to bottom: one per team (sorted by team name),
 * since a team's channels are its members' own, then the public channels,
 * then DMs and groups, the newest message first and those with none known
 * last in the order they came.
 */
function chatSidebarSections({ channels, conversationActivity, getTeam }: ChatSidebarOrderInput) {
  const publicChannels = channels.filter((channel) => (channel.kind ?? "public") === "public");
  const conversationChannels = sortByConversationActivity(
    channels.filter(isPeopleConversation),
    (channel) => activityOfChannel(conversationActivity, channel),
  );
  // A channel whose team is not loaded yet still shows, under its own id, so
  // nothing disappears while the team store refreshes.
  const byTeam = new Map<string, { team: TeamSummary | null; channels: ChatChannel[] }>();
  for (const channel of channels) {
    if (channel.kind !== "team") continue;
    const teamId = channel.teamId ?? channel.id;
    const entry = byTeam.get(teamId) ?? { team: getTeam(channel.teamId) ?? null, channels: [] };
    entry.channels.push(channel);
    byTeam.set(teamId, entry);
  }
  const teamSections = [...byTeam.entries()]
    .map(([teamId, entry]) => ({ teamId, team: entry.team, channels: sortTeamChannels(entry.channels) }))
    .sort((a, b) => (a.team?.name ?? "").localeCompare(b.team?.name ?? ""));
  return { teamSections, publicChannels, conversationChannels };
}

/**
 * Every channel in the order the sidebar lists it, the ones in a folded
 * section too: what the keys that step to the next and the previous channel
 * walk, so the next one is the one drawn below.
 */
export function orderChatSidebarChannels(input: ChatSidebarOrderInput): ChatChannel[] {
  const { teamSections, publicChannels, conversationChannels } = chatSidebarSections(input);
  return [...teamSections.flatMap((section) => section.channels), ...publicChannels, ...conversationChannels];
}

/**
 * The rows the channel sidebar draws (chatSidebarSections has their order).
 * The sidebar renders this list and the keyboard cursor walks it, so arrows
 * land exactly on what is drawn, headers included, and never inside a folded
 * section.
 */
export function buildChatSidebarRows({
  channels,
  collapsedSections,
  collapsedTeams,
  canCreateConversation,
  conversationActivity,
  getTeam,
}: ChatSidebarOrderInput & {
  collapsedSections: ReadonlySet<ChatSidebarSection>;
  collapsedTeams: ReadonlySet<string>;
  canCreateConversation: boolean;
}): ChatSidebarRow[] {
  const { teamSections, publicChannels, conversationChannels } = chatSidebarSections({ channels, conversationActivity, getTeam });

  const publicExpanded = !collapsedSections.has("public");
  const directExpanded = !collapsedSections.has("direct");
  const rows: ChatSidebarRow[] = [];
  for (const section of teamSections) {
    const expanded = !collapsedTeams.has(section.teamId);
    rows.push({
      kind: "team-header",
      key: `team-header:${section.teamId}`,
      teamId: section.teamId,
      team: section.team,
      channels: section.channels,
      expanded,
    });
    if (expanded) {
      for (const channel of section.channels) rows.push({ kind: "channel", key: channel.id, channel, teamId: section.teamId });
    }
  }
  if (publicChannels.length > 0) {
    rows.push({ kind: "public-header", key: "public-header", channels: publicChannels, expanded: publicExpanded });
    if (publicExpanded) {
      for (const channel of publicChannels) rows.push({ kind: "channel", key: channel.id, channel, teamId: null });
    }
  }
  if (conversationChannels.length > 0 || canCreateConversation) {
    rows.push({ kind: "direct-header", key: "direct-header", channels: conversationChannels, expanded: directExpanded });
    if (directExpanded) {
      for (const channel of conversationChannels) rows.push({ kind: "channel", key: channel.id, channel, teamId: null });
    }
  }
  return rows;
}
