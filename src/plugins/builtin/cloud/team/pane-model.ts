import type {
  TeamAccentColor,
  TeamActivityItem,
  TeamMember,
  TeamSummary,
} from "../../../../api-client";
import { teamCollectionLocalId } from "../../../../team/collections";
import {
  TEAM_ACCENT_COLORS,
  canInviteToTeam,
  canManageTeam,
  deriveTeamShortName,
  normalizeTeamShortName,
  teamChannelId,
} from "../../../../team/model";
import type { TeamPaneSection } from "../../../../team/pane-request";
import { formatWeekdayDay } from "../../../../utils/datetime-format";
import { parseInstant, readerDate } from "../../../../utils/utc-time";

/** In the order the number keys pick them: 1 is the feed, where the pane opens. */
export const TEAM_PANE_SECTIONS: readonly { value: TeamPaneSection; label: string }[] = [
  { value: "feed", label: "Feed" },
  { value: "members", label: "Members" },
  { value: "invites", label: "Invites" },
  { value: "channels", label: "Channels" },
  { value: "names", label: "Names" },
  { value: "settings", label: "Settings" },
];

/**
 * Where a line of the feed leads: another section of this pane, a pane on the thing itself, or nowhere
 * for what has no pane of its own (a ticker note lives on its ticker, a layout and a view in their own menus) and for a join, which says all there is.
 */
export type TeamActivityTarget =
  | { kind: "section"; section: TeamPaneSection }
  | { kind: "pane"; templateId: string; arg?: string }
  | { kind: "thesis"; thesisId: string };

export function teamActivityTarget(teamId: string, item: TeamActivityItem): TeamActivityTarget | null {
  switch (item.kind) {
    case "name.saved":
      return { kind: "section", section: "names" };
    case "list.created":
    case "list.added":
      return item.ref ? { kind: "pane", templateId: "new-collection-pane", arg: teamCollectionLocalId(teamId, item.ref) } : null;
    case "note.written":
      return item.detail === "quick" ? { kind: "pane", templateId: "new-quick-notes-pane" } : null;
    case "thesis.written":
      return item.ref ? { kind: "thesis", thesisId: item.ref } : null;
    default:
      return null;
  }
}

/**
 * The day a feed line is listed under, on the reader's clock: Today,
 * Yesterday, then the weekday and date, with the year once it is another one.
 */
export function feedDayLabel(at: string, now = Date.now()): string {
  const time = parseInstant(at);
  if (!Number.isFinite(time)) return "Earlier";
  // The reader's days, as the lines' times read (formatClockTime), whatever the host's zone.
  const day = readerDate(time), today = readerDate(now);
  const daysAgo = Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000);
  if (daysAgo <= 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  return formatWeekdayDay(at, { year: day.slice(0, 4) !== today.slice(0, 4) });
}

/** The feed line a control of the ring belongs to: one id per line, by its place. */
export function feedFieldId(index: number): string {
  return `open-feed:${index}`;
}

/** When the team's morning brief is posted, as its setting says it: "08:00 Asia/Hong_Kong". */
export function describeBriefTime(hour: number, timeZone: string): string {
  return `${String(hour).padStart(2, "0")}:00 ${timeZone.replace(/_/g, " ")}`;
}

/** The create form and the settings form share one draft shape. */
export interface TeamDraft {
  name: string;
  shortName: string;
  /** True once the person typed a short name; until then it follows the name. */
  shortNameEdited: boolean;
  accentColor: TeamAccentColor;
  allowMemberInvites: boolean;
}

export function draftFromTeam(team: TeamSummary): TeamDraft {
  return {
    name: team.name,
    shortName: team.shortName,
    shortNameEdited: true,
    accentColor: team.accentColor,
    allowMemberInvites: team.allowMemberInvites,
  };
}

export function emptyTeamDraft(seed = Math.random()): TeamDraft {
  const accent = TEAM_ACCENT_COLORS[Math.floor(seed * TEAM_ACCENT_COLORS.length) % TEAM_ACCENT_COLORS.length] ?? "blue";
  return { name: "", shortName: "", shortNameEdited: false, accentColor: accent, allowMemberInvites: false };
}

/** Typing a name keeps the short name in step until it was edited by hand. */
export function setDraftName(draft: TeamDraft, name: string): TeamDraft {
  return {
    ...draft,
    name,
    shortName: draft.shortNameEdited ? draft.shortName : (name.trim() ? deriveTeamShortName(name) : ""),
  };
}

export function setDraftShortName(draft: TeamDraft, shortName: string): TeamDraft {
  const normalized = normalizeTeamShortName(shortName);
  return { ...draft, shortName: normalized, shortNameEdited: normalized.length > 0 };
}

export function cycleAccent(current: TeamAccentColor, delta: number): TeamAccentColor {
  const index = TEAM_ACCENT_COLORS.indexOf(current);
  const next = (index + delta + TEAM_ACCENT_COLORS.length) % TEAM_ACCENT_COLORS.length;
  return TEAM_ACCENT_COLORS[next] ?? current;
}

export function draftProblem(draft: TeamDraft): string | null {
  if (!draft.name.trim()) return "Give the team a name.";
  if (draft.name.trim().length > 40) return "Team names are at most 40 characters.";
  if (!draft.shortName) return "Pick a short name of 1 to 4 letters or digits.";
  return null;
}

/** Only what changed goes to the server, so a no-op save is a no-op. */
export function draftChanges(team: TeamSummary, draft: TeamDraft): {
  name?: string;
  shortName?: string;
  accentColor?: TeamAccentColor;
  allowMemberInvites?: boolean;
} {
  const changes: ReturnType<typeof draftChanges> = {};
  if (draft.name.trim() !== team.name) changes.name = draft.name.trim();
  if (draft.shortName !== team.shortName) changes.shortName = draft.shortName;
  if (draft.accentColor !== team.accentColor) changes.accentColor = draft.accentColor;
  if (draft.allowMemberInvites !== team.allowMemberInvites) changes.allowMemberInvites = draft.allowMemberInvites;
  return changes;
}

/**
 * The keyboard walks a ring of field ids per section. Buttons, inputs, the
 * accent picker, and the checkbox all take part, in reading order, so Tab and
 * the arrows reach everything a mouse can. Invitations addressed to me sit in
 * banners above every section, so their answers lead the ring.
 */
export function sectionFieldIds(input: {
  section: TeamPaneSection | "create";
  team: TeamSummary | null;
  members: readonly TeamMember[];
  invitationIds: readonly string[];
  linkTokens: readonly string[];
  channelIds: readonly string[];
  selfUserId: string | null;
  receivedInvitationIds?: readonly string[];
  /** The feed lines that lead somewhere, by their place in the feed. */
  feedTargets?: readonly number[];
  /** The private names listed, by key, each with whether it has comps. */
  names?: readonly { key: string; comps: boolean }[];
  /** True while the names form is changing a name rather than adding one. */
  editingName?: boolean;
}): string[] {
  const banners = (input.receivedInvitationIds ?? []).flatMap((id) => [`accept:${id}`, `decline:${id}`]);
  return [...banners, ...sectionControlIds(input)];
}

function sectionControlIds(input: Parameters<typeof sectionFieldIds>[0]): string[] {
  const { section, team } = input;
  if (section === "create") {
    return ["name", "shortName", "accent", "create"];
  }
  if (!team) return [];
  const manage = canManageTeam(team.role);
  if (section === "feed") {
    return (input.feedTargets ?? []).map(feedFieldId);
  }
  if (section === "names") {
    const ids: string[] = [];
    for (const name of input.names ?? []) {
      if (name.comps) ids.push(`comps-name:${name.key}`);
      ids.push(`search-name:${name.key}`, `edit-name:${name.key}`, `remove-name:${name.key}`);
    }
    ids.push("name-name", "name-aliases", "name-comps", "name-save");
    if (input.editingName) ids.push("name-cancel");
    return ids;
  }
  if (section === "members") {
    if (!manage) return [];
    return input.members.flatMap((member) =>
      member.role === "owner" || member.user.id === input.selfUserId
        ? []
        : [`role:${member.id}`, `remove:${member.id}`],
    );
  }
  if (section === "invites") {
    const ids: string[] = [];
    if (canInviteToTeam(team)) {
      for (const token of input.linkTokens) ids.push(`copy-link:${token}`, `revoke-link:${token}`);
      ids.push("new-link");
    }
    if (manage) ids.push(...input.invitationIds.map((id) => `cancel-invitation:${id}`));
    return ids;
  }
  if (section === "channels") {
    const ids: string[] = [];
    for (const channelId of input.channelIds) {
      ids.push(`open-channel:${channelId}`);
      if (manage && channelId !== teamChannelId(team.id)) ids.push(`delete-channel:${channelId}`);
    }
    ids.push("channel-name", "channel-create");
    return ids;
  }
  // settings
  const ids: string[] = [];
  if (manage) ids.push("name", "shortName", "accent", "allowMemberInvites", "save", "brief");
  ids.push(team.role === "owner" ? "delete" : "leave");
  return ids;
}

const TEXT_FIELD_IDS = new Set(["name", "shortName", "channel-name", "name-name", "name-aliases", "name-comps"]);

/** A text input takes every typed letter while it holds the ring. */
export function isTextFieldId(id: string | null): boolean {
  return id !== null && TEXT_FIELD_IDS.has(id);
}

/**
 * Where the ring rests on arrival. A text input there would swallow the pane's
 * letter keys before the person chose to type, so a ring that opens on one
 * rests nowhere until Tab or j reaches it. The create form is for typing and
 * starts in its name.
 */
export function restingFieldId(ids: readonly string[], creating: boolean): string | null {
  const first = ids[0] ?? null;
  if (creating && ids.includes("name")) return "name";
  return isTextFieldId(first) ? null : first;
}

/** The first control after `current` that is not a text input, where Esc leaves a field for. */
export function nextNonTextFieldId(ids: readonly string[], current: string | null): string | null {
  const start = current ? ids.indexOf(current) : -1;
  for (let offset = 1; offset <= ids.length; offset += 1) {
    const candidate = ids[(start + offset) % ids.length];
    if (candidate && !isTextFieldId(candidate)) return candidate;
  }
  return null;
}

export function describeMemberCount(count: number): string {
  return count === 1 ? "1 member" : `${count} members`;
}

export function shortenInviteUrl(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/^www\./, "");
}
