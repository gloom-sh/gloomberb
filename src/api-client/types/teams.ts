const TEAM_ACCENT_COLORS = [
  "amber",
  "blue",
  "cyan",
  "green",
  "magenta",
  "orange",
  "red",
  "violet",
] as const;

export type TeamAccentColor = (typeof TEAM_ACCENT_COLORS)[number];

export type TeamRole = "owner" | "admin" | "member";

export interface TeamSummary {
  id: string;
  name: string;
  slug: string;
  accentColor: TeamAccentColor;
  shortName: string;
  allowMemberInvites: boolean;
  /** Seats the team can fill; a Team plan deal sets it, otherwise 25. */
  memberLimit?: number;
  channelId: string;
  createdAt: string;
  role: TeamRole;
  memberCount: number;
  /** `pro` while the team's plan covers every member. */
  plan?: "free" | "pro";
  /** When a plan given for a time ends; null or absent for one that runs on. */
  planEndsAt?: string | null;
  /** Email domains whose verified accounts are offered the team. */
  emailDomains?: string[];
}

export interface TeamMember {
  id: string;
  role: TeamRole;
  joinedAt: string;
  user: { id: string; username: string | null; displayName: string };
}

export interface TeamInviteLink {
  token: string;
  url: string;
  teamId: string;
  createdBy: string;
  expiresAt: string;
  maxUses: number | null;
  uses: number;
  createdAt: string;
}

/** A Better Auth organization invitation as returned by /auth/organization/* endpoints. */
export interface TeamUser {
  id: string;
  username: string | null;
  displayName: string;
}

/** An invitation addressed to the signed-in person. */
export interface TeamReceivedInvitation {
  id: string;
  role: TeamRole;
  expiresAt: string;
  createdAt: string;
  team: {
    id: string;
    name: string;
    slug: string;
    accentColor: TeamAccentColor;
    shortName: string;
    memberCount: number;
  };
  inviter: TeamUser;
  /** Set when nobody sent it: the person's work email is on the team's domain. */
  via?: "email-domain";
}

/** An invitation a team sent; the invitee is null for addresses without an account. */
export interface TeamSentInvitation {
  id: string;
  status: string;
  role: TeamRole;
  expiresAt: string;
  createdAt: string;
  inviter: TeamUser;
  invitee: TeamUser | null;
}

export type TeamActivityKind =
  | "member.joined"
  | "list.created"
  | "list.added"
  | "note.written"
  | "thesis.written"
  | "layout.published"
  | "view.saved"
  | "name.saved";

/** One line of a team's feed: who did what to which shared thing, and when. */
export interface TeamActivityItem {
  kind: TeamActivityKind;
  at: string;
  actor: TeamUser | null;
  /** The list, note, thesis, layout, view or name; null for a join. */
  title: string | null;
  /** The id to open it by. */
  ref: string | null;
  /** `watchlist` or `portfolio` for a list, `ticker` or `quick` for a note, the revision of a layout. */
  detail: string | null;
  /** For `list.added`: the first symbols added, and how many in all. */
  symbols: string[];
  count: number;
}

export interface TeamUpdatedEvent {
  teamId: string;
  change: "settings" | "members" | "channels" | "deleted";
}

export interface TeamUsernameInvitation {
  id: string;
  status: string;
  expiresAt: string;
  invitee: { id: string; username: string | null; displayName: string };
}

interface TeamActor {
  id: string;
  username: string | null;
  displayName: string;
}

interface TeamNotificationTeam {
  id: string;
  name: string;
  accentColor: TeamAccentColor;
  shortName: string;
}

type TeamNotificationData =
  | {
      kind: "team-invite";
      team: TeamNotificationTeam;
      invitationId: string;
      expiresAt: string;
      inviter: TeamActor;
      /** Set when nobody sent it: the person's work email is on the team's domain. */
      via?: "email-domain";
    }
  | { kind: "team-joined"; team: TeamNotificationTeam; member: TeamActor }
  | {
      kind: "layout-updated";
      team: TeamNotificationTeam;
      layoutId: string;
      layoutName: string;
      revision: number;
      author: TeamActor;
    };

type TeamNotificationType = TeamNotificationData["kind"];

export interface TeamNotification {
  id: string;
  type: TeamNotificationType;
  channelId: string;
  createdAt: string;
  data: TeamNotificationData;
}
