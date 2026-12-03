import type {
  ChatChannel,
  TeamActivityItem,
  TeamInviteLink,
  TeamMember,
  TeamSentInvitation,
  TeamSummary,
} from "../../../../api-client";
import { Button, Notice, loadingText } from "../../../../components";
import { colors } from "../../../../theme/colors";
import { Box, Span, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { WallTeaser } from "../../shared/wall-teaser";
import {
  canInviteToTeam,
  canManageTeam,
  describeExpiry,
  describeTeamActivity,
  describeTeamPlan,
  normalizeTeamChannelName,
  roleLabel,
  teamAccentHex,
  teamChannelId,
  teamPersonName,
  teamPrefix,
  userHandle,
} from "../../../../team/model";
import { teamNameProblem, type TeamNameDraft, type TeamPrivateName } from "../../../../team/names";
import { formatClockTime } from "../../../../utils/datetime-format";
import {
  describeBriefTime,
  draftProblem,
  feedDayLabel,
  feedFieldId,
  setDraftName,
  setDraftShortName,
  shortenInviteUrl,
  teamActivityTarget,
  type TeamActivityTarget,
  type TeamDraft,
} from "./pane-model";
import {
  AccentPicker,
  AccentRow,
  ConfirmAction,
  Muted,
  PaneButton,
  PaneCheckbox,
  PaneField,
  RowStatus,
  SectionTitle,
  type TeamRowState,
} from "./pane-ui";

const LABEL_WIDTH = 12;
/** The comps a private name's row has room for, before "+3". */
const COMPS_ON_ROW = 3;
/** The cells a ghost button takes with the gap before it: its label and a cell each side. */
const buttonRoom = (label: string) => label.length + 3;
/** The gap a row's spacer costs though it has no cells of its own. */
const SPACER_ROOM = 1;
/** Fewer cells than this and a private name's other names say too little to show. */
const MIN_ALIASES_ROOM = 12;
/** A clock time, "14:05". */
const CLOCK_WIDTH = 5;

/** What the pane's work on one row shows, by the row's key (`member:<id>`, `invitation:<id>`, `link:<token>`, `channel:<id>`). */
export type TeamRowStates = (row: string) => TeamRowState | undefined;

/** The columns the widest status among `rows` takes with its gap, so the fixed columns give it room and the buttons stay in view. */
function statusRoom(rowState: TeamRowStates, rows: readonly string[]): number {
  return rows.reduce((room, row) => {
    const text = rowState(row)?.status?.text;
    return text ? Math.max(room, text.length + 1) : room;
  }, 0);
}

/** What stopped a form (invite, a new link or channel) from going through, right under its field or button. */
function FormError({ text, width, indent = LABEL_WIDTH + 1 }: { text: string | null | undefined; width: number; indent?: number }) {
  if (!text) return null;
  return (
    <Box paddingLeft={indent} width={width}>
      <Text fg={colors.negative} wrapText width={Math.max(8, width - indent)}>{text}</Text>
    </Box>
  );
}

/** A column's text on the desktop and the web, cut in CSS where its width ends. */
const CELL_CLIP_STYLE = NATIVE_CLIP_STYLE;
/**
 * A row's one text of no fixed width on the desktop and the web: it gives way,
 * cut in CSS, to the columns and buttons beside it. The desktop never shrinks
 * a line of text by itself, so without this a long one pushes the row's
 * buttons out of the pane.
 */
const SHRINK_CLIP_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;

function truncate(value: string, width: number): string {
  if (width <= 0) return "";
  if (value.length <= width) return value;
  return width <= 1 ? value.slice(0, width) : `${value.slice(0, width - 1)}…`;
}

/**
 * The team's feed, newest first and day by day: who joined and what was
 * shared. A line that has a pane of its own (a list, the notes, a thesis) or a
 * section here opens it, from its button or a press anywhere on it; the rest
 * only say what happened.
 */
export function FeedSection({
  team,
  items,
  loading,
  error,
  width,
  onOpen,
}: {
  team: TeamSummary;
  items: readonly TeamActivityItem[];
  loading: boolean;
  error: string | null;
  width: number;
  onOpen: (target: TeamActivityTarget) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const clip = nativePaneChrome ? CELL_CLIP_STYLE : undefined;
  const accent = teamAccentHex(team.accentColor);
  if (items.length === 0) {
    if (error) return <Notice tone="negative">{error}</Notice>;
    return (
      <Muted width={width}>
        {loading
          ? loadingText()
          : "Nothing shared yet. Lists, notes, theses, layouts, views and private names show here as the team adds them."}
      </Muted>
    );
  }
  const lines = items.map((item, index) => ({
    item,
    index,
    day: feedDayLabel(item.at),
    who: item.actor ? teamPersonName(item.actor) : "Someone",
    target: teamActivityTarget(team.id, item),
  }));
  // One block per day, in the order the feed came in.
  const days: { label: string; lines: typeof lines }[] = [];
  for (const line of lines) {
    const last = days[days.length - 1];
    if (last && last.label === line.day) last.lines.push(line);
    else days.push({ label: line.day, lines: [line] });
  }
  // The name column as wide as its longest on screen, up to what a narrow pane can give.
  const whoWidth = Math.min(width < 64 ? 12 : 18, lines.reduce((room, line) => Math.max(room, line.who.length), 4));
  // What is left once the dot, the columns and an Open button have their cells.
  const textWidth = Math.max(8, width - 2 - CLOCK_WIDTH - 1 - whoWidth - 1 - SPACER_ROOM - (lines.some((line) => line.target) ? buttonRoom("Open") : 0));
  const symbols = width < 90 ? 4 : 6;
  return (
    <Box flexDirection="column" gap={1} width={width}>
      {error ? <Notice tone="negative">{error}</Notice> : null}
      {days.map((day) => (
        <Box key={`${day.label}:${day.lines[0]?.index}`} flexDirection="column" width={width}>
          <SectionTitle>{day.label}</SectionTitle>
          {day.lines.map(({ item, index, who, target }) => {
            const text = describeTeamActivity(item, symbols);
            return (
              <AccentRow
                key={`${item.kind}:${item.ref ?? ""}:${item.at}:${index}`}
                accent={item.kind === "member.joined" ? accent : colors.textMuted}
                width={width}
                onPress={target ? () => onOpen(target) : undefined}
              >
                <Text width={CLOCK_WIDTH} flexShrink={0} fg={colors.textDim}>{formatClockTime(item.at)}</Text>
                <Text width={whoWidth} flexShrink={0} fg={colors.textBright} style={clip}>
                  {nativePaneChrome ? who : truncate(who, whoWidth)}
                </Text>
                <Text fg={colors.text} wrapMode="none" flexShrink={1} minWidth={0} style={nativePaneChrome ? SHRINK_CLIP_STYLE : undefined}>
                  {nativePaneChrome ? text : truncate(text, textWidth)}
                </Text>
                <Box flexGrow={1} />
                {target ? <PaneButton id={feedFieldId(index)} label="Open" variant="ghost" onPress={() => onOpen(target)} /> : null}
              </AccentRow>
            );
          })}
        </Box>
      ))}
    </Box>
  );
}

/**
 * The team's private names: companies and funds with no ticker. Each opens a
 * search on what is written about it and a comparison of the listed companies
 * it is set against; every member adds, changes and removes them.
 */
export function NamesSection({
  names,
  loading,
  error,
  draft,
  width,
  busy,
  rowState,
  formError,
  onDraftChange,
  onSave,
  onCancelEdit,
  onSearch,
  onComps,
  onEdit,
  onRemove,
}: {
  names: readonly TeamPrivateName[];
  loading: boolean;
  /** Set when the list did not load: it shows the error, not an empty list. */
  error: string | null;
  draft: TeamNameDraft;
  width: number;
  busy: string | null;
  rowState: TeamRowStates;
  /** What stopped the save. */
  formError: string | null;
  /** One field's new text. A patch, never the whole draft: a field reports its text when the draft is set from outside too. */
  onDraftChange: (patch: Partial<TeamNameDraft>) => void;
  onSave: () => void;
  onCancelEdit: () => void;
  onSearch: (name: TeamPrivateName) => void;
  onComps: (name: TeamPrivateName) => void;
  onEdit: (name: TeamPrivateName) => void;
  onRemove: (name: TeamPrivateName) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const clip = nativePaneChrome ? CELL_CLIP_STYLE : undefined;
  const editing = names.find((entry) => entry.key === draft.key) ?? null;
  const typed = !!(draft.name.trim() || draft.aliases.trim() || draft.comps.trim());
  const problem = teamNameProblem(draft, names);
  const saving = busy === "name";
  // The name column as wide as its longest on screen, up to what a narrow pane can give.
  const nameWidth = Math.min(width < 80 ? 22 : 28, names.reduce((room, name) => Math.max(room, name.name.length), 12));
  // The comps and the other names give up their cells to a row's status first, for every row alike.
  const room = statusRoom(rowState, names.map((name) => `name:${name.key}`));
  const fieldWidth = Math.min(width, 64);
  return (
    <Box flexDirection="column" gap={1} width={width}>
      <SectionTitle detail={names.length === 0 && !error ? (loading ? loadingText() : "none yet") : undefined}>Private names</SectionTitle>
      {error ? <Notice tone="negative">{error}</Notice> : null}
      {names.length === 0 && !error && !loading ? (
        <Muted width={width}>
          Companies and funds with no ticker: a portfolio company, a fund, a target. Search opens what is written about one, Comps the listed companies it is set against.
        </Muted>
      ) : null}
      {names.length > 0 ? (
        <Box flexDirection="column">
          {names.map((name) => {
            const state = rowState(`name:${name.key}`);
            const more = name.comps.length - COMPS_ON_ROW;
            const compsText = name.comps.length > 0 ? `${name.comps.slice(0, COMPS_ON_ROW).join(" ")}${more > 0 ? ` +${more}` : ""}` : "";
            const aliases = name.aliases.join(", ");
            // Search, Edit and Remove end every row, so they stand in three columns; Comps comes before them, beside its comps.
            const buttons = (name.comps.length > 0 ? buttonRoom("Comps") : 0) + buttonRoom("Search") + buttonRoom("Edit") + buttonRoom("Remove");
            const free = width - 2 - nameWidth - SPACER_ROOM - buttons - room;
            // The first comps before the other names: they are short, and they say what Comps opens.
            const showComps = !!compsText && free >= compsText.length + 1;
            const aliasesRoom = free - (showComps ? compsText.length + 1 : 0) - 1;
            return (
              <AccentRow key={name.key} accent={colors.textMuted} width={width} state={state}>
                <Text width={nameWidth} flexShrink={0} fg={colors.textBright} style={clip}>
                  {nativePaneChrome ? name.name : truncate(name.name, nameWidth)}
                </Text>
                {aliases && aliasesRoom >= MIN_ALIASES_ROOM ? (
                  <Text fg={colors.textDim} wrapMode="none" flexShrink={1} minWidth={0} style={nativePaneChrome ? SHRINK_CLIP_STYLE : undefined}>
                    {nativePaneChrome ? aliases : truncate(aliases, aliasesRoom)}
                  </Text>
                ) : null}
                <Box flexGrow={1} />
                {showComps ? <Text fg={colors.textDim} flexShrink={0}>{compsText}</Text> : null}
                <RowStatus state={state} />
                {name.comps.length > 0 ? (
                  <PaneButton id={`comps-name:${name.key}`} label="Comps" variant="ghost" onPress={() => onComps(name)} />
                ) : null}
                <PaneButton id={`search-name:${name.key}`} label="Search" variant="ghost" onPress={() => onSearch(name)} />
                <PaneButton id={`edit-name:${name.key}`} label="Edit" variant="ghost" onPress={() => onEdit(name)} />
                <ConfirmAction
                  id={`remove-name:${name.key}`}
                  label="Remove"
                  question="Remove?"
                  confirmLabel="Remove"
                  busy={busy === `name:${name.key}`}
                  onConfirm={() => onRemove(name)}
                />
              </AccentRow>
            );
          })}
        </Box>
      ) : null}
      <Box flexDirection="column" gap={1}>
        <SectionTitle>{editing ? `Change ${editing.name}` : "Add a name"}</SectionTitle>
        <Box flexDirection="column">
          <PaneField
            id="name-name"
            label="Name"
            value={draft.name}
            placeholder="Acme Robotics"
            width={fieldWidth}
            labelWidth={LABEL_WIDTH}
            onChange={(name) => onDraftChange({ name })}
            onSubmit={onSave}
          />
          <PaneField
            id="name-aliases"
            label="Aliases"
            value={draft.aliases}
            placeholder="Acme, Project Falcon"
            width={fieldWidth}
            labelWidth={LABEL_WIDTH}
            onChange={(aliases) => onDraftChange({ aliases })}
            onSubmit={onSave}
          />
          <PaneField
            id="name-comps"
            label="Comps"
            value={draft.comps}
            placeholder="ROK, ABB, 6954:TSE"
            width={fieldWidth}
            labelWidth={LABEL_WIDTH}
            onChange={(comps) => onDraftChange({ comps })}
            onSubmit={onSave}
          />
        </Box>
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1} alignItems="center">
            <PaneButton
              id="name-save"
              label={saving ? "Saving…" : editing ? "Save name" : "Add name"}
              variant="primary"
              disabled={saving || !typed || !!problem}
              onPress={onSave}
            />
            {editing ? <PaneButton id="name-cancel" label="Cancel" variant="ghost" onPress={onCancelEdit} /> : null}
            {problem && typed ? <Text fg={colors.negative}>{problem}</Text> : null}
          </Box>
          <FormError text={formError} width={width} indent={0} />
        </Box>
      </Box>
    </Box>
  );
}

export function MembersSection({
  team,
  members,
  selfUserId,
  width,
  busyId,
  rowState,
  onChangeRole,
  onRemove,
}: {
  team: TeamSummary;
  members: readonly TeamMember[];
  selfUserId: string | null;
  width: number;
  busyId: string | null;
  rowState: TeamRowStates;
  onChangeRole: (member: TeamMember, role: "admin" | "member") => void;
  onRemove: (member: TeamMember) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const clip = nativePaneChrome ? CELL_CLIP_STYLE : undefined;
  const manage = canManageTeam(team.role);
  const accent = teamAccentHex(team.accentColor);
  const compact = width < 64;
  // The name column as wide as its longest on screen, up to what a narrow pane can give.
  const nameWidth = Math.min(compact ? 16 : 22, members.reduce((cells, member) => Math.max(cells, teamPersonName(member.user).length), 8));
  // The handle gives up its columns to a row's status first, for every row alike.
  const room = statusRoom(rowState, members.map((member) => `member:${member.id}`));
  const longestHandle = members.reduce((cells, member) => Math.max(cells, member.user.username ? userHandle(member.user).length : 0), 0);
  const handleWidth = compact ? 0 : Math.max(0, Math.min(18, longestHandle, width - nameWidth - 40 - room));
  return (
    <Box flexDirection="column" gap={1} width={width}>
      <SectionTitle detail={[`${members.length} of ${team.memberLimit ?? 25}`, ...(team.plan === "pro" && team.planEndsAt ? [describeTeamPlan(team)] : [])].join(" · ")}>Members</SectionTitle>
      <Box flexDirection="column">
        {members.map((member) => {
          const self = member.user.id === selfUserId;
          const editable = manage && member.role !== "owner" && !self;
          const busy = busyId === member.id;
          const state = rowState(`member:${member.id}`);
          const person = teamPersonName(member.user);
          // The handle is how chat mentions them; someone without one is named once.
          const handle = member.user.username ? userHandle(member.user) : "";
          return (
            <AccentRow key={member.id} accent={member.role === "owner" ? accent : colors.textMuted} width={width} state={state}>
              <Text width={nameWidth} flexShrink={0} fg={self ? colors.textBright : colors.text} attributes={self ? TextAttributes.BOLD : 0} style={clip}>
                {nativePaneChrome ? person : truncate(person, nameWidth)}
              </Text>
              {handleWidth > 0 ? (
                <Text width={handleWidth} fg={colors.textDim} style={clip}>
                  {nativePaneChrome ? handle : truncate(handle, handleWidth)}
                </Text>
              ) : null}
              <Text width={7} fg={member.role === "owner" ? accent : colors.textDim}>
                {roleLabel(member.role)}
              </Text>
              {self ? <Text fg={colors.textMuted}>you</Text> : null}
              <Box flexGrow={1} />
              <RowStatus state={state} />
              {editable ? (
                <Box flexDirection="row" gap={1}>
                  <PaneButton
                    id={`role:${member.id}`}
                    label={member.role === "admin" ? "Make member" : "Make admin"}
                    variant="ghost"
                    disabled={busy}
                    onPress={() => onChangeRole(member, member.role === "admin" ? "member" : "admin")}
                  />
                  <ConfirmAction
                    id={`remove:${member.id}`}
                    label="Remove"
                    question={`Remove ${person}?`}
                    confirmLabel="Remove"
                    busy={busy}
                    onConfirm={() => onRemove(member)}
                  />
                </Box>
              ) : null}
            </AccentRow>
          );
        })}
      </Box>
    </Box>
  );
}

/**
 * How people get in: an invite link to send, the team's work email where it
 * has one, and what is left of invitations sent to one person, which the
 * server no longer makes and which can still be cancelled.
 */
export function InvitesSection({
  team,
  invitations,
  links,
  invitationsError,
  linksError,
  width,
  busy,
  rowState,
  formError,
  onCancelInvitation,
  onNewLink,
  onCopyLink,
  onRevokeLink,
}: {
  team: TeamSummary;
  invitations: readonly TeamSentInvitation[];
  links: readonly TeamInviteLink[];
  /** Set when that list did not load: it shows the error, not an empty list. */
  invitationsError: string | null;
  linksError: string | null;
  width: number;
  busy: string | null;
  rowState: TeamRowStates;
  /** What stopped a new link. */
  formError: string | null;
  onCancelInvitation: (invitation: TeamSentInvitation) => void;
  onNewLink: () => void;
  onCopyLink: (link: TeamInviteLink) => void;
  onRevokeLink: (link: TeamInviteLink) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const clip = nativePaneChrome ? CELL_CLIP_STYLE : undefined;
  const manage = canManageTeam(team.role);
  const canLink = canInviteToTeam(team);
  // The link gives up its columns to a row's status first, for every link alike.
  const linkStatusRoom = statusRoom(rowState, links.map((link) => `link:${link.token}`));
  return (
    <Box flexDirection="column" gap={1} width={width}>
      <Box flexDirection="column" gap={1}>
        <SectionTitle detail={canLink && !linksError ? `${links.length} of 10 active` : undefined}>Invite links</SectionTitle>
        {canLink ? (
          <>
            {linksError ? <Notice tone="negative">{linksError}</Notice> : null}
            {links.length === 0 && !linksError ? (
              <Muted width={width}>{`Anyone with a link joins ${team.name} as a member. Send it in a message, revoke it here.`}</Muted>
            ) : null}
            {links.length > 0 ? (
              <Box flexDirection="column">
                {links.map((link) => {
                  const uses = link.maxUses === null ? `${link.uses} uses` : `${link.uses}/${link.maxUses} uses`;
                  const state = rowState(`link:${link.token}`);
                  return (
                    <AccentRow key={link.token} accent={colors.textMuted} width={width} state={state}>
                      <Text fg={colors.text} flexShrink={0} style={nativePaneChrome ? SHRINK_CLIP_STYLE : undefined}>
                        {nativePaneChrome ? shortenInviteUrl(link.url) : truncate(shortenInviteUrl(link.url), Math.max(12, width - 44 - linkStatusRoom))}
                      </Text>
                      <Text fg={colors.textDim} truncate wrapMode="none" flexShrink={1} minWidth={0}>{`· ${uses} · ${describeExpiry(link.expiresAt)}`}</Text>
                      <Box flexGrow={1} />
                      <RowStatus state={state} />
                      <PaneButton id={`copy-link:${link.token}`} label="Copy" variant="ghost" onPress={() => onCopyLink(link)} />
                      <ConfirmAction
                        id={`revoke-link:${link.token}`}
                        label="Revoke"
                        question="Revoke?"
                        confirmLabel="Revoke"
                        busy={busy === link.token}
                        onConfirm={() => onRevokeLink(link)}
                      />
                    </AccentRow>
                  );
                })}
              </Box>
            ) : null}
            <Box flexDirection="column">
              {/* In a row, so the button is as wide as its words. */}
              <Box flexDirection="row">
                <PaneButton
                  id="new-link"
                  label={busy === "link" ? "Creating…" : "New link"}
                  variant={links.length === 0 ? "primary" : "secondary"}
                  disabled={busy === "link"}
                  onPress={onNewLink}
                />
              </Box>
              <FormError text={formError} width={width} indent={0} />
            </Box>
          </>
        ) : (
          <Muted width={width}>
            {`Only owners and admins of ${team.name} can share invite links. An admin can allow every member to in Settings.`}
          </Muted>
        )}
      </Box>

      {team.emailDomains?.length ? (
        <Box flexDirection="column" gap={1}>
          <SectionTitle detail={team.emailDomains.map((domain) => `@${domain}`).join(", ")}>Work email</SectionTitle>
          <Muted width={width}>Anyone who signs in with a verified address there is offered a seat, with no invitation.</Muted>
        </Box>
      ) : null}

      {manage && (invitations.length > 0 || invitationsError) ? (
        <Box flexDirection="column" gap={1}>
          <SectionTitle>Pending</SectionTitle>
          {invitationsError ? <Notice tone="negative">{invitationsError}</Notice> : null}
          <Box flexDirection="column">
            {invitations.map((invitation) => {
              const state = rowState(`invitation:${invitation.id}`);
              const invitee = invitation.invitee ? userHandle(invitation.invitee) : "someone by email";
              return (
                <AccentRow key={invitation.id} accent={colors.textMuted} width={width} state={state}>
                  <Text width={18} fg={colors.text} style={clip}>
                    {nativePaneChrome ? invitee : truncate(invitee, 18)}
                  </Text>
                  <Text fg={colors.textDim} truncate wrapMode="none" flexShrink={1} minWidth={0}>{`from ${teamPersonName(invitation.inviter)} · expires ${describeExpiry(invitation.expiresAt)}`}</Text>
                  <Box flexGrow={1} />
                  <RowStatus state={state} />
                  <PaneButton
                    id={`cancel-invitation:${invitation.id}`}
                    label="Cancel"
                    variant="ghost"
                    disabled={busy === invitation.id}
                    onPress={() => onCancelInvitation(invitation)}
                  />
                </AccentRow>
              );
            })}
          </Box>
        </Box>
      ) : null}
    </Box>
  );
}

export function ChannelsSection({
  team,
  channels,
  unreadByChannel,
  channelName,
  width,
  busy,
  rowState,
  formError,
  onChannelNameChange,
  onCreate,
  onOpen,
  onDelete,
}: {
  team: TeamSummary;
  channels: readonly ChatChannel[];
  unreadByChannel: ReadonlyMap<string, number>;
  channelName: string;
  width: number;
  busy: string | null;
  rowState: TeamRowStates;
  /** What stopped the new channel. */
  formError: string | null;
  onChannelNameChange: (value: string) => void;
  onCreate: () => void;
  onOpen: (channel: ChatChannel) => void;
  onDelete: (channel: ChatChannel) => void;
}) {
  const manage = canManageTeam(team.role);
  const accent = teamAccentHex(team.accentColor);
  const normalized = normalizeTeamChannelName(channelName);
  const general = teamChannelId(team.id);
  return (
    <Box flexDirection="column" gap={1} width={width}>
      <SectionTitle detail={`${channels.length} of 20`}>Channels</SectionTitle>
      <Box flexDirection="column">
        {channels.map((channel) => {
          const unread = unreadByChannel.get(channel.id) ?? 0;
          const state = rowState(`channel:${channel.id}`);
          return (
            <AccentRow key={channel.id} accent={accent} width={width} state={state}>
              <Text fg={unread > 0 ? colors.textBright : colors.text} attributes={unread > 0 ? TextAttributes.BOLD : 0} flexShrink={0}>
                {`#${channel.name}`}
              </Text>
              {unread > 0 ? <Text fg={accent} attributes={TextAttributes.BOLD}>{`[${unread}]`}</Text> : null}
              <Box flexGrow={1} />
              <RowStatus state={state} />
              <PaneButton id={`open-channel:${channel.id}`} label="Open" variant="ghost" onPress={() => onOpen(channel)} />
              {manage && channel.id !== general ? (
                <ConfirmAction
                  id={`delete-channel:${channel.id}`}
                  label="Delete"
                  question={`Delete #${channel.name}?`}
                  confirmLabel="Delete"
                  busy={busy === channel.id}
                  onConfirm={() => onDelete(channel)}
                />
              ) : null}
            </AccentRow>
          );
        })}
      </Box>
      <Box flexDirection="column" gap={1}>
        <SectionTitle>New channel</SectionTitle>
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1} alignItems="center">
            <PaneField
              id="channel-name"
              label="Name"
              value={channelName}
              placeholder="earnings-season"
              width={Math.max(30, width - 18)}
              labelWidth={LABEL_WIDTH}
              onChange={onChannelNameChange}
              onSubmit={onCreate}
            />
            <PaneButton id="channel-create" label={busy === "channel" ? "Creating…" : "Create"} variant="primary" disabled={busy === "channel" || !normalized} onPress={onCreate} />
          </Box>
          <FormError text={formError} width={width} />
        </Box>
        <Box paddingLeft={LABEL_WIDTH + 1}>
          <Muted>
            {normalized && normalized !== channelName.trim()
              ? `Will be #${normalized}. Letters, digits, and dashes; every member can add channels.`
              : "Letters, digits, and dashes. Every member can add channels; owners and admins remove them."}
          </Muted>
        </Box>
      </Box>
    </Box>
  );
}

function TeamDraftFields({
  draft,
  width,
  onChange,
  onSubmit,
  editable,
}: {
  draft: TeamDraft;
  width: number;
  onChange: (draft: TeamDraft) => void;
  onSubmit?: () => void;
  editable: boolean;
}) {
  return (
    <Box flexDirection="column" gap={1} width={width}>
      <PaneField
        id="name"
        label="Name"
        value={draft.name}
        placeholder="Rates Desk"
        width={Math.min(width, 56)}
        labelWidth={LABEL_WIDTH}
        onChange={(name) => onChange(setDraftName(draft, name))}
        onSubmit={onSubmit}
      />
      <PaneField
        id="shortName"
        label="Short name"
        value={draft.shortName}
        placeholder="MD"
        width={Math.min(width, 32)}
        labelWidth={LABEL_WIDTH}
        onChange={(shortName) => onChange(setDraftShortName(draft, shortName))}
        onSubmit={onSubmit}
        hint={`Up to 4 letters or digits. Marks the team's content as ${teamPrefix({ shortName: draft.shortName || "MD" })} where color cannot.`}
        hintWidth={width}
      />
      <AccentPicker
        id="accent"
        value={draft.accentColor}
        previewName={draft.name}
        previewShortName={draft.shortName}
        width={width}
        labelWidth={LABEL_WIDTH}
        onChange={(accentColor) => onChange({ ...draft, accentColor })}
      />
      {editable ? (
        <PaneCheckbox
          id="allowMemberInvites"
          label="Members can share invite links"
          description="Otherwise only owners and admins invite people."
          checked={draft.allowMemberInvites}
          width={width}
          onChange={(allowMemberInvites) => onChange({ ...draft, allowMemberInvites })}
        />
      ) : null}
    </Box>
  );
}

/** The team's morning brief as its setting holds it; `enabled` false while it is off or was never set. */
export interface TeamBriefSetting {
  enabled: boolean;
  hour: number;
  timeZone: string;
}

export function SettingsSection({
  team,
  draft,
  width,
  busy,
  dirty,
  brief,
  briefError,
  onChange,
  onSave,
  onBriefChange,
  onLeave,
  onDelete,
}: {
  team: TeamSummary;
  draft: TeamDraft;
  width: number;
  busy: string | null;
  dirty: boolean;
  /** Null until it has loaded. */
  brief: TeamBriefSetting | null;
  briefError: string | null;
  onChange: (draft: TeamDraft) => void;
  onSave: () => void;
  onBriefChange: (enabled: boolean) => void;
  onLeave: () => void;
  onDelete: () => void;
}) {
  const manage = canManageTeam(team.role);
  const problem = draftProblem(draft);
  return (
    <Box flexDirection="column" gap={1} width={width}>
      {team.plan === "pro" && team.planEndsAt ? (
        <>
          <SectionTitle detail={describeTeamPlan(team) ?? undefined}>Plan</SectionTitle>
          <Muted width={width}>
            Every member has Pro until that day. It does not renew and has no bill; afterwards the team is on Free and keeps what it shared.
          </Muted>
        </>
      ) : null}
      {manage ? (
        <>
          <SectionTitle>Team</SectionTitle>
          <TeamDraftFields draft={draft} width={width} onChange={onChange} onSubmit={onSave} editable />
          <Box flexDirection="row" gap={1} alignItems="center">
            <PaneButton
              id="save"
              label={busy === "save" ? "Saving…" : "Save changes"}
              variant="primary"
              disabled={busy === "save" || !dirty || !!problem}
              onPress={onSave}
            />
            {problem && dirty ? <Text fg={colors.negative}>{problem}</Text> : null}
          </Box>
        </>
      ) : (
        <>
          <SectionTitle>Team</SectionTitle>
          <Box flexDirection="column">
            <Text fg={colors.textDim}>{`  Name          ${team.name}`}</Text>
            <Text fg={colors.textDim}>{`  Short name    ${team.shortName}`}</Text>
            {/* A span, not a text in a text: the terminal draws no text inside another and showed an error for the whole section. */}
            <Text fg={colors.textDim}>{`  Accent        `}<Span fg={teamAccentHex(team.accentColor)}>{team.accentColor}</Span></Text>
            <Text fg={colors.textDim}>{`  Invite links  ${team.allowMemberInvites ? "every member" : "owners and admins"}`}</Text>
          </Box>
          <Muted width={width}>Owners and admins change these.</Muted>
        </>
      )}
      {manage && brief ? (
        <>
          <SectionTitle>Morning brief</SectionTitle>
          <Box flexDirection="column">
            <PaneCheckbox
              id="brief"
              label={`Post it in #general on weekdays at ${describeBriefTime(brief.hour, brief.timeZone)}`}
              description="Deals, IPOs, 13F filings and earnings calls since the last one, with the news on the team's lists and private names. Nothing is posted on a quiet day."
              checked={brief.enabled}
              width={width}
              onChange={onBriefChange}
            />
            <FormError text={briefError} width={width} indent={0} />
          </Box>
        </>
      ) : null}
      {(() => {
        const isOwner = team.role === "owner";
        const id = isOwner ? "delete" : "leave";
        const title = isOwner ? "Delete team" : "Leave team";
        return (
          <>
            <SectionTitle>{title}</SectionTitle>
            <Box flexDirection="column" gap={1}>
              <Muted width={width}>
                {isOwner
                  ? "Removes the team for everyone: its channels, shared layouts, notes, watchlists, and views. Members keep personal copies of linked tabs."
                  : "Your linked tabs become personal copies. Team notes and collections leave your terminal."}
              </Muted>
              <Box flexDirection="row">
                <ConfirmAction
                  id={id}
                  label={title}
                  question={isOwner ? `Delete ${team.name} for everyone?` : `Leave ${team.name}?`}
                  confirmLabel={isOwner ? "Delete team" : "Leave"}
                  busy={busy === id}
                  onConfirm={isOwner ? onDelete : onLeave}
                />
              </Box>
            </Box>
          </>
        );
      })()}
    </Box>
  );
}

export function CreateTeamForm({
  draft,
  width,
  height,
  busy,
  hasPro,
  onChange,
  onCreate,
  onCancel,
  onUpgrade,
}: {
  draft: TeamDraft;
  width: number;
  height: number;
  busy: boolean;
  hasPro: boolean;
  onChange: (draft: TeamDraft) => void;
  onCreate: () => void;
  onCancel: (() => void) | null;
  onUpgrade: () => void;
}) {
  const problem = draftProblem(draft);
  const form = (
    <Box flexDirection="column" gap={1} width={width}>
      {/* The "New team" tab above already names this form. */}
      <Muted width={width}>
        A team shares layouts, watchlists, paper portfolios, notes, custom views, and chat channels. Creating needs Pro; joining is free.
      </Muted>
      <TeamDraftFields draft={draft} width={width} onChange={onChange} onSubmit={onCreate} editable={false} />
      <Box flexDirection="row" gap={1} alignItems="center">
        {hasPro ? (
          <PaneButton
            id="create"
            label={busy ? "Creating…" : "Create team"}
            variant="primary"
            disabled={busy || !!problem}
            onPress={onCreate}
          />
        ) : (
          <PaneButton id="create" label="Upgrade to Pro to create teams" variant="primary" onPress={onUpgrade} />
        )}
        {onCancel ? <Button label="Cancel" variant="ghost" stopPropagation onPress={onCancel} /> : null}
        {problem && draft.name ? <Text fg={colors.negative}>{problem}</Text> : null}
      </Box>
    </Box>
  );
  // Preserve room for the editable name, short name, accent and Upgrade action.
  return hasPro ? form : (
    <WallTeaser placement="team" width={width} height={Math.max(0, height - 10)}>
      {form}
    </WallTeaser>
  );
}
