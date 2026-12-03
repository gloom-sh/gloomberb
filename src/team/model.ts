import type {
  TeamAccentColor,
  TeamActivityItem,
  TeamNotification,
  TeamReceivedInvitation,
  TeamRole,
  TeamSummary,
  TeamUser,
} from "../api-client";
import { blendHex, colors } from "../theme/colors";
import { formatShortDate } from "../utils/datetime-format";

const TEAM_CHANNEL_PREFIX = "team:";

/** The text marker for team content on terminals without color: `MD·`. */
export function teamPrefix(team: Pick<TeamSummary, "shortName">): string {
  return `${team.shortName}·`;
}

export const TEAM_ACCENT_COLORS: readonly TeamAccentColor[] = [
  "amber", "blue", "cyan", "green", "magenta", "orange", "red", "violet",
];

/** `team:<teamId>` is #general; other channels append their name. */
export function teamChannelId(teamId: string, channelName?: string): string {
  return channelName && channelName !== "general"
    ? `${TEAM_CHANNEL_PREFIX}${teamId}:${channelName}`
    : `${TEAM_CHANNEL_PREFIX}${teamId}`;
}

export function teamIdFromChannelId(channelId: string): string | null {
  if (!channelId.startsWith(TEAM_CHANNEL_PREFIX)) return null;
  const rest = channelId.slice(TEAM_CHANNEL_PREFIX.length);
  const teamId = rest.split(":")[0];
  return teamId || null;
}

/** The ref a team card's notice carries, so the Unread list keeps it once the toast is gone. */
export function teamNotificationRefId(id: string): string {
  return `team:${id}`;
}

/** #general first, then the rest by name, whatever order the server used. */
export function sortTeamChannels<T extends { id: string; name: string }>(channels: readonly T[]): T[] {
  return [...channels].sort((a, b) => {
    const aGeneral = a.id.split(":").length === 2;
    const bGeneral = b.id.split(":").length === 2;
    if (aGeneral !== bGeneral) return aGeneral ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** What a person types for a channel name, as the server will keep it. */
export function normalizeTeamChannelName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
}

/** Initials for multi-word names, otherwise the first three letters; mirrors the server. */
export function deriveTeamShortName(name: string): string {
  const words = name
    .split(/[\s\-_/]+/)
    .map((word) => word.replace(/[^A-Za-z0-9]/g, ""))
    .filter(Boolean);
  const candidate = words.length >= 2
    ? words.slice(0, 4).map((word) => word[0] ?? "").join("")
    : (words[0] ?? "").slice(0, 3);
  return normalizeTeamShortName(candidate) || "TM";
}

export function normalizeTeamShortName(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 4);
}

export function userHandle(user: TeamUser): string {
  return user.username ? `@${user.username}` : user.displayName;
}

/** A teammate as the team's own lists name them: by name, as colleagues do, the handle only for someone who has none. */
export function teamPersonName(user: TeamUser): string {
  return user.displayName.trim() || userHandle(user);
}

/** "in 6d", "in 3h", or "expired", for invites and links. */
export function describeExpiry(iso: string, now = Date.now()): string {
  const remaining = new Date(iso).getTime() - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return "expired";
  const hours = Math.round(remaining / 3_600_000);
  if (hours < 1) return "in minutes";
  if (hours < 48) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

/**
 * Accent tokens map onto the active theme rather than fixed hexes so a team
 * marker still reads as one of the theme's colors. Positive and negative are
 * avoided as bases for the greens and reds so a team never looks like P&L.
 */
export function teamAccentHex(accent: TeamAccentColor): string {
  switch (accent) {
    case "amber":
      return colors.warning;
    case "blue":
      return colors.borderFocused;
    case "cyan":
      return blendHex(colors.borderFocused, colors.positive, 0.5);
    case "green":
      return blendHex(colors.positive, colors.textBright, 0.3);
    case "magenta":
      return blendHex(colors.negative, colors.borderFocused, 0.45);
    case "orange":
      return blendHex(colors.warning, colors.negative, 0.4);
    case "red":
      return blendHex(colors.negative, colors.textBright, 0.25);
    case "violet":
      return blendHex(colors.borderFocused, colors.negative, 0.35);
    default:
      return colors.text;
  }
}

export function roleLabel(role: TeamRole): string {
  return role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member";
}

export function canManageTeam(role: TeamRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function canInviteToTeam(team: Pick<TeamSummary, "role" | "allowMemberInvites">): boolean {
  return canManageTeam(team.role) || team.allowMemberInvites;
}

function normalizeQuery(value: string): string {
  return value.trim().replace(/^[#@]+/, "").replace(/·$/, "").toLowerCase();
}

/**
 * Resolves what someone typed after `TEAM` or `CHAT` to a team: the id, the
 * short name (`MD`), the slug, or the name. Exact matches win over prefixes so
 * `rat` finds "Rates" without ambiguity when "Rates Desk" also exists.
 */
export function findTeam(
  teams: readonly TeamSummary[],
  query: string,
): TeamSummary | null {
  const needle = normalizeQuery(query);
  if (!needle) return null;
  const exact = teams.find((team) =>
    team.id === query.trim() ||
    team.shortName.toLowerCase() === needle ||
    team.slug.toLowerCase() === needle ||
    team.name.toLowerCase() === needle,
  );
  if (exact) return exact;
  const prefixed = teams.filter((team) =>
    team.name.toLowerCase().startsWith(needle) ||
    team.shortName.toLowerCase().startsWith(needle),
  );
  return prefixed.length === 1 ? prefixed[0]! : null;
}

export function teamLabel(team: Pick<TeamSummary, "name" | "shortName">): string {
  return `${teamPrefix(team)} ${team.name}`;
}

export function describeTeam(team: TeamSummary): string {
  const members = team.memberCount === 1 ? "1 member" : `${team.memberCount} members`;
  return `${roleLabel(team.role)} · ${members}`;
}

/**
 * What a team's plan is, where it is worth a line: "Pro until 1 Mar 2027" for
 * one given for a time, "Pro" or "Free" otherwise. Null from a server that
 * does not say.
 */
export function describeTeamPlan(team: Pick<TeamSummary, "plan" | "planEndsAt">): string | null {
  if (!team.plan) return null;
  if (team.plan !== "pro") return "Free";
  // The day is the server's, in UTC, so every member reads the same one.
  return team.planEndsAt ? `Pro until ${formatShortDate(team.planEndsAt, { utc: true })}` : "Pro";
}

/** Who an invitation is from, as its banner says it: a person, or the team's email domain. */
export function describeInvitationSource(invitation: Pick<TeamReceivedInvitation, "inviter" | "via">): string {
  return invitation.via === "email-domain"
    ? "open to your work email"
    : `${userHandle(invitation.inviter)} invited you`;
}

/** What a line of the team's feed says its person did; `symbols` is how many of a list's additions it names. */
export function describeTeamActivity(item: TeamActivityItem, symbols = 6): string {
  const title = item.title ?? "";
  switch (item.kind) {
    case "member.joined":
      return item.detail === "owner" ? "started the team" : "joined";
    case "list.created":
      return `started the ${item.detail === "portfolio" ? "portfolio" : "watchlist"} ${title}`;
    case "list.added": {
      const named = item.symbols.slice(0, symbols);
      const more = item.count - named.length;
      return `added ${named.join(", ")}${more > 0 ? ` +${more}` : ""} to ${title}`;
    }
    case "note.written":
      return `wrote the note ${title}`;
    case "thesis.written":
      return `wrote the thesis ${title}`;
    case "layout.published":
      // Its revision is the detail: the first is the layout published, a later one a change to it.
      return `${Number(item.detail) > 1 ? "updated" : "published"} the layout ${title}`;
    case "view.saved":
      return `saved the view ${title}`;
    case "name.saved":
      return `saved the private name ${title}`;
    default:
      return title;
  }
}

/** Toast text for the team frames the server sends. */
export function describeTeamNotification(notification: TeamNotification): {
  title: string;
  body: string;
} {
  const data = notification.data;
  // An invitation names its sender by handle, which is theirs alone; a teammate is named as the team's lists name them.
  const handle = (actor: { username: string | null; displayName: string }) =>
    actor.username ? `@${actor.username}` : actor.displayName;
  const who = (actor: { username: string | null; displayName: string }) => actor.displayName.trim() || handle(actor);
  switch (data.kind) {
    case "team-invite":
      return {
        title: teamLabel(data.team),
        body: data.via === "email-domain"
          ? `Your work email is on ${data.team.name}'s domain. Run TEAM to join.`
          : `${handle(data.inviter)} invited you to ${data.team.name}. Run TEAM to accept.`,
      };
    case "team-joined":
      return {
        title: teamLabel(data.team),
        body: `${who(data.member)} joined ${data.team.name}.`,
      };
    case "layout-updated":
      return {
        title: teamLabel(data.team),
        body: `${who(data.author)} ${data.revision > 1 ? "updated" : "published"} the layout ${data.layoutName}.`,
      };
    default:
      return { title: "Team", body: "Team update." };
  }
}

/** Unread counts per team for the status bar: pending invites and layout updates. */
export function countTeamUpdates(
  notifications: readonly TeamNotification[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const notification of notifications) {
    const teamId = notification.data.team.id;
    counts.set(teamId, (counts.get(teamId) ?? 0) + 1);
  }
  return counts;
}
