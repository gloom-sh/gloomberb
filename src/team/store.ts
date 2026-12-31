import { logFailure } from "../utils/log-failure";
import {
  apiClient,
  type TeamNotification,
  type TeamReceivedInvitation,
  type TeamSummary,
  type TeamUpdatedEvent,
} from "../api-client";
import type { AppNotificationDelivery, AppNotificationRequest, PluginPersistence } from "../types/plugin";
import { markNotificationLogReadByRef } from "../notifications/notification-log";
import { describeTeamNotification, findTeam, teamIdFromChannelId, teamNotificationRefId } from "./model";

export interface TeamStoreSnapshot {
  /** Teams the signed-in person belongs to, sorted by name. */
  teams: TeamSummary[];
  /** Invitations waiting on this person. */
  invitations: TeamReceivedInvitation[];
  /** Undelivered team cards: invites, joins, layout updates. */
  notifications: TeamNotification[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  /** The FOCUS lens: everything, one team, or personal only. Per device. */
  focus: "all" | "personal" | { teamId: string };
  /** Tab groups the person folded or unfolded by hand since the last FOCUS change. */
  toggledGroups: ReadonlySet<string>;
  /** Teams whose channel section in the chat sidebar is folded. Per device. */
  collapsedTeams: ReadonlySet<string>;
}

type Listener = (snapshot: TeamStoreSnapshot) => void
type Notifier = (request: AppNotificationRequest) => AppNotificationDelivery | void

const FOCUS_STATE_PREFIX = "team-focus:account:";
const NOTIFICATION_STATE_PREFIX = "team-notifications:account:";
const COLLAPSED_STATE_PREFIX = "team-collapsed-channels:account:";
const TEAM_STORE_SCHEMA_VERSION = 2;

function teamFocusKey(accountId: string): string {
  return `${FOCUS_STATE_PREFIX}${encodeURIComponent(accountId)}`;
}

function teamNotificationsKey(accountId: string): string {
  return `${NOTIFICATION_STATE_PREFIX}${encodeURIComponent(accountId)}`;
}

function teamCollapsedKey(accountId: string): string {
  return `${COLLAPSED_STATE_PREFIX}${encodeURIComponent(accountId)}`;
}

interface StoredFocus {
  accountId: string;
  focus: TeamStoreSnapshot["focus"];
}

interface StoredNotifications {
  accountId: string;
  notifications: TeamNotification[];
}

interface StoredCollapsed {
  accountId: string;
  collapsed: string[];
}

function readStoredFocus(persistence: PluginPersistence | null, accountId: string | null): TeamStoreSnapshot["focus"] {
  if (!persistence || !accountId) return "all";
  const raw = persistence.getState<unknown>(teamFocusKey(accountId), { schemaVersion: TEAM_STORE_SCHEMA_VERSION });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "all";
  const record = raw as Partial<StoredFocus>;
  if (record.accountId !== accountId) return "all";
  const focus = record.focus;
  if (focus === "all" || focus === "personal") return focus;
  if (focus && typeof focus === "object" && typeof focus.teamId === "string" && focus.teamId) return focus;
  return "all";
}

function readStoredNotifications(persistence: PluginPersistence | null, accountId: string | null): TeamNotification[] {
  if (!persistence || !accountId) return [];
  const raw = persistence.getState<unknown>(teamNotificationsKey(accountId), { schemaVersion: TEAM_STORE_SCHEMA_VERSION });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const record = raw as Partial<StoredNotifications>;
  return record.accountId === accountId && Array.isArray(record.notifications) ? record.notifications : [];
}

function readStoredCollapsed(persistence: PluginPersistence | null, accountId: string | null): Set<string> {
  if (!persistence || !accountId) return new Set();
  const raw = persistence.getState<unknown>(teamCollapsedKey(accountId), { schemaVersion: TEAM_STORE_SCHEMA_VERSION });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Set();
  const record = raw as Partial<StoredCollapsed>;
  return record.accountId === accountId && Array.isArray(record.collapsed)
    ? new Set(record.collapsed.filter((id): id is string => typeof id === "string"))
    : new Set();
}

interface TeamNotificationActions {
  openTeamChannel?: (teamId: string) => void;
  openTeamInvites?: () => void;
  openTeamLayout?: (teamId: string, layoutId: string) => void;
}

const EMPTY: TeamStoreSnapshot = {
  teams: [],
  invitations: [],
  notifications: [],
  loaded: false,
  loading: false,
  error: null,
  focus: "all",
  toggledGroups: new Set(),
  collapsedTeams: new Set(),
};

/** One place that knows which teams the account is in. */
/** The slice of the API client the store uses, so tests can hand in a fake. */
export type TeamStoreClient = Pick<
  typeof apiClient,
  | "isVerified"
  | "subscribeCurrentUser"
  | "subscribeTeamNotifications"
  | "subscribeTeamUpdates"
  | "listTeams"
  | "listMyTeamInvitations"
  | "getTeamNotifications"
  | "markChatNotificationsDelivered"
> & Partial<Pick<typeof apiClient, "getCurrentUser" | "getConfirmedDisplayUser">>;

export class TeamStore {
  constructor(private readonly client: TeamStoreClient = apiClient) {}

  private snapshot: TeamStoreSnapshot = EMPTY;
  private readonly listeners = new Set<Listener>();
  private persistence: PluginPersistence | null = null;
  private notifier: Notifier | null = null;
  private actions: TeamNotificationActions = {};
  private disposers: Array<() => void> = [];
  private refreshPromise: Promise<void> | null = null;
  private activeAccountId: string | null = null;
  private generation = 0;
  private started = false;
  private readonly activeDeliveries = new Set<() => void>();

  private dismissActiveDeliveries(): void {
    for (const dismiss of [...this.activeDeliveries]) {
      this.activeDeliveries.delete(dismiss);
      try {
        dismiss();
      } catch {
        // Ignore host dismissal failures during account switches or teardown.
      }
    }
  }

  private resolveAccountId(): string | null {
    if (!this.client.isVerified()) return null;
    const user = this.client.getConfirmedDisplayUser
      ? this.client.getConfirmedDisplayUser()
      : this.client.getCurrentUser?.() ?? null;
    return user?.id || null;
  }

  private hydrateForAccount(accountId: string | null): Pick<TeamStoreSnapshot, "focus" | "notifications" | "collapsedTeams"> {
    return {
      focus: readStoredFocus(this.persistence, accountId),
      notifications: readStoredNotifications(this.persistence, accountId),
      collapsedTeams: readStoredCollapsed(this.persistence, accountId),
    };
  }

  getSnapshot(): TeamStoreSnapshot {
    return this.snapshot;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  attach(persistence: PluginPersistence): void {
    this.persistence = persistence;
    const accountId = this.resolveAccountId();
    this.activeAccountId = accountId;
    if (!accountId) {
      this.update({ ...EMPTY });
      return;
    }
    this.update(this.hydrateForAccount(accountId));
  }

  setNotifier(notifier: Notifier | null, actions: TeamNotificationActions = {}): void {
    this.notifier = notifier;
    this.actions = actions;
  }

  /** Begins following auth state and the realtime feed. Idempotent. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const syncAuth = () => {
      const nextAccountId = this.resolveAccountId();
      if (nextAccountId !== this.activeAccountId) {
        this.generation += 1;
        this.refreshPromise = null;
        this.activeAccountId = nextAccountId;
        this.dismissActiveDeliveries();
        if (!nextAccountId) {
          this.update({ ...EMPTY });
          return;
        }
        this.update({ ...EMPTY, ...this.hydrateForAccount(nextAccountId) });
        this.refresh();
        return;
      }
      if (nextAccountId) {
        if (!this.snapshot.loaded && !this.snapshot.loading) this.refresh();
      } else if (
        this.snapshot.loaded
        || this.snapshot.teams.length > 0
        || this.snapshot.notifications.length > 0
        || this.snapshot.invitations.length > 0
        || this.snapshot.loading
      ) {
        this.generation += 1;
        this.refreshPromise = null;
        this.update({ ...EMPTY });
      }
    };
    this.disposers.push(this.client.subscribeCurrentUser(syncAuth));
    this.disposers.push(
      this.client.subscribeTeamNotifications((notification) => this.receive(notification)),
    );
    this.disposers.push(this.client.subscribeTeamUpdates((event) => this.receiveUpdate(event)));
    syncAuth();
  }

  /** Listeners for `team.updated`, so panes showing a team refetch its details. */
  private readonly updateListeners = new Set<(event: TeamUpdatedEvent) => void>();

  onTeamUpdated(listener: (event: TeamUpdatedEvent) => void): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  private receiveUpdate(event: TeamUpdatedEvent): void {
    this.refresh();
    for (const listener of this.updateListeners) listener(event);
  }

  /** Applies a team the server just returned without waiting for a refresh. */
  upsertTeam(team: TeamSummary): void {
    const others = this.snapshot.teams.filter((entry) => entry.id !== team.id);
    this.update({ teams: [...others, team].sort((a, b) => a.name.localeCompare(b.name)) });
  }

  removeTeam(teamId: string): void {
    const focus = this.snapshot.focus;
    this.update({
      teams: this.snapshot.teams.filter((entry) => entry.id !== teamId),
      ...(typeof focus === "object" && focus.teamId === teamId ? { focus: "all" as const } : {}),
    });
  }

  removeInvitation(invitationId: string): void {
    this.update({ invitations: this.snapshot.invitations.filter((entry) => entry.id !== invitationId) });
  }

  isTeamCollapsed(teamId: string): boolean {
    return this.snapshot.collapsedTeams.has(teamId);
  }

  toggleTeamCollapsed(teamId: string): void {
    const accountId = this.activeAccountId ?? this.resolveAccountId();
    const next = new Set(this.snapshot.collapsedTeams);
    if (next.has(teamId)) next.delete(teamId);
    else next.add(teamId);
    this.update({ collapsedTeams: next });
    if (this.persistence && accountId) {
      this.persistence.setState(
        teamCollapsedKey(accountId),
        { accountId, collapsed: [...next] } satisfies StoredCollapsed,
        { schemaVersion: TEAM_STORE_SCHEMA_VERSION },
      );
    }
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.started = false;
    this.generation += 1;
    this.refreshPromise = null;
    this.activeAccountId = null;
    this.dismissActiveDeliveries();
    this.update({ ...EMPTY });
  }

  getTeam(teamId: string | null | undefined): TeamSummary | null {
    if (!teamId) return null;
    return this.snapshot.teams.find((team) => team.id === teamId) ?? null;
  }

  getTeamForChannel(channelId: string): TeamSummary | null {
    return this.getTeam(teamIdFromChannelId(channelId));
  }

  findTeam(query: string): TeamSummary | null {
    return findTeam(this.snapshot.teams, query);
  }

  /** The team owner pickers default to: the focused team, else none. */
  getDefaultTeamId(): string | null {
    const focus = this.snapshot.focus;
    return typeof focus === "object" && this.getTeam(focus.teamId) ? focus.teamId : null;
  }

  setFocus(focus: TeamStoreSnapshot["focus"]): void {
    const accountId = this.activeAccountId ?? this.resolveAccountId();
    // A new lens resets hand-folded groups so the lens is what you see.
    this.update({ focus, toggledGroups: new Set() });
    if (this.persistence && accountId) {
      this.persistence.setState(
        teamFocusKey(accountId),
        { accountId, focus } satisfies StoredFocus,
        { schemaVersion: TEAM_STORE_SCHEMA_VERSION },
      );
    }
  }

  /** Folds or unfolds one tab group by hand until FOCUS changes. */
  toggleGroup(groupId: string): void {
    const next = new Set(this.snapshot.toggledGroups);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    this.update({ toggledGroups: next });
  }

  /** Starts a refresh, or joins the one in flight, and returns nothing: a failure lands in `error`. */
  refresh(): void {
    this.refreshAndWait().catch(logFailure("team.store", "Refreshing teams failed"));
  }

  /** The same refresh for a caller that waits on it. */
  refreshAndWait(): Promise<void> {
    const accountId = this.resolveAccountId();
    if (!accountId) return Promise.resolve();
    if (accountId !== this.activeAccountId) {
      this.generation += 1;
      this.refreshPromise = null;
      this.activeAccountId = accountId;
      this.dismissActiveDeliveries();
      this.update({ ...EMPTY, ...this.hydrateForAccount(accountId) });
    }
    if (this.refreshPromise) return this.refreshPromise;
    const generation = this.generation;
    this.update({ loading: true, error: null });
    const load = async (): Promise<void> => {
      try {
        const [teams, invitations, notifications] = await Promise.all([
          this.client.listTeams(),
          this.client.listMyTeamInvitations().catch(logFailure("team.store", "Loading team invitations failed", [] as TeamReceivedInvitation[])),
          this.client.getTeamNotifications().catch(logFailure("team.store", "Loading team notifications failed", null)),
        ]);
        if (generation !== this.generation || accountId !== this.activeAccountId) return;
        this.update({
          teams: [...teams].sort((a, b) => a.name.localeCompare(b.name)),
          invitations,
          ...(notifications ? { notifications: this.mergeNotifications(notifications) } : {}),
          loaded: true,
          loading: false,
          error: null,
        });
        this.persistNotifications(accountId);
      } catch (error) {
        if (generation !== this.generation || accountId !== this.activeAccountId) return;
        this.update({
          loading: false,
          loaded: true,
          error: error instanceof Error ? error.message : "Could not load teams.",
        });
      }
    };
    const run: Promise<void> = load().finally(() => {
      if (this.refreshPromise === run) this.refreshPromise = null;
    });
    this.refreshPromise = run;
    return run;
  }

  /** Marks cards handled and tells the server so they stop coming back. */
  async dismissNotifications(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const accountId = this.activeAccountId;
    const remaining = this.snapshot.notifications.filter((entry) => !ids.includes(entry.id));
    this.update({ notifications: remaining });
    this.persistNotifications(accountId);
    // A handled card is no longer missed in the Unread list either.
    markNotificationLogReadByRef(ids.map(teamNotificationRefId));
    try {
      await this.client.markChatNotificationsDelivered([...ids]);
    } catch (error) {
      logFailure("team.store", "Dismissing team notifications failed")(error);
    }
  }

  dismissNotificationsForTeam(teamId: string, kinds?: readonly TeamNotification["type"][]): Promise<void> {
    const ids = this.snapshot.notifications
      .filter((entry) => entry.data.team.id === teamId && (!kinds || kinds.includes(entry.type)))
      .map((entry) => entry.id);
    return this.dismissNotifications(ids);
  }

  private receive(notification: TeamNotification): void {
    const accountId = this.activeAccountId;
    if (!accountId) return;
    this.update({ notifications: this.mergeNotifications([notification]) });
    this.persistNotifications(accountId);
    if (notification.type === "team-joined" || notification.type === "team-invite") {
      this.refresh();
    }
    const { title, body } = describeTeamNotification(notification);
    const action = this.notificationAction(notification);
    const generation = this.generation;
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
    const delivery = this.notifier?.({
      refId: teamNotificationRefId(notification.id),
      title,
      body,
      type: "info",
      desktop: "when-inactive",
      ...(action ? {
        action: {
          label: action.label,
          onClick: () => {
            dismissDelivery();
            if (this.generation !== generation || this.activeAccountId !== accountId) return;
            action.onClick();
          },
        },
      } : {}),
    });
    if (typeof delivery?.dismiss === "function") {
      dismissHandle = delivery.dismiss;
      if (actionDismissed || this.generation !== generation || this.activeAccountId !== accountId) {
        dismissDelivery();
      } else {
        this.activeDeliveries.add(dismissHandle);
      }
    }
  }

  /** Where a card's toast goes; the Unread list opens a missed card the same way. */
  notificationAction(notification: TeamNotification): AppNotificationRequest["action"] | null {
    const data = notification.data;
    if (data.kind === "team-invite" && this.actions.openTeamInvites) {
      return { label: "Review", onClick: () => this.actions.openTeamInvites?.() };
    }
    if (data.kind === "team-joined" && this.actions.openTeamChannel) {
      return { label: "Open chat", onClick: () => this.actions.openTeamChannel?.(data.team.id) };
    }
    if (data.kind === "layout-updated" && this.actions.openTeamLayout) {
      return {
        label: "Open layout",
        onClick: () => this.actions.openTeamLayout?.(data.team.id, data.layoutId),
      };
    }
    return null;
  }

  private mergeNotifications(incoming: readonly TeamNotification[]): TeamNotification[] {
    const byId = new Map(this.snapshot.notifications.map((entry) => [entry.id, entry]));
    for (const entry of incoming) byId.set(entry.id, entry);
    return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-100);
  }

  private persistNotifications(accountId = this.activeAccountId): void {
    if (!this.persistence || !accountId) return;
    this.persistence.setState(
      teamNotificationsKey(accountId),
      { accountId, notifications: this.snapshot.notifications } satisfies StoredNotifications,
      { schemaVersion: TEAM_STORE_SCHEMA_VERSION },
    );
  }

  private update(patch: Partial<TeamStoreSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener(this.snapshot);
  }
}

export const teamStore = new TeamStore();
