import { apiClient, type CloudNoteScope, type CloudThesis, type ThesisPatch, type ThesisSignal } from "../../../../api-client";
import type { AppNotificationDelivery, AppNotificationRequest, PluginPersistence } from "../../../../types/plugin";
import { logFailure } from "../../../../utils/log-failure";
import { SnapshotStore } from "../../shared/snapshot-store";
import { computeHealth } from "./model";

interface ThesisStoreSnapshot {
  /** Every thesis the account can see: personal plus each team's. */
  theses: CloudThesis[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  /** Set when the last refresh failed and the list shown is the on-device copy. */
  offline: boolean;
}

type Notifier = (request: AppNotificationRequest) => AppNotificationDelivery | void;

const THESIS_CACHE_SCHEMA_VERSION = 2;
const EMPTY: ThesisStoreSnapshot = { theses: [], loaded: false, loading: false, error: null, offline: false };

function thesisCacheKey(accountId: string): string {
  return `thesis-cache:account:${encodeURIComponent(accountId)}`;
}

interface StoredThesisCache {
  accountId: string;
  theses: CloudThesis[];
}

function readStoredTheses(persistence: PluginPersistence | null, accountId: string | null): CloudThesis[] {
  if (!persistence || !accountId) return [];
  const raw = persistence.getState<unknown>(thesisCacheKey(accountId), { schemaVersion: THESIS_CACHE_SCHEMA_VERSION });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const record = raw as Partial<StoredThesisCache>;
  return record.accountId === accountId && Array.isArray(record.theses) ? record.theses : [];
}

function writeStoredTheses(persistence: PluginPersistence | null, accountId: string | null, theses: CloudThesis[]): void {
  if (!persistence || !accountId) return;
  persistence.setState(
    thesisCacheKey(accountId),
    { accountId, theses } satisfies StoredThesisCache,
    { schemaVersion: THESIS_CACHE_SCHEMA_VERSION },
  );
}

interface ThesisEventFrame {
  id?: string;
  actorId?: string | null;
  health?: string;
  title?: string;
  openSignals?: number;
  signalIds?: string[];
  /** A review (manual or scheduled) just finished; `open` is what it filed for a ruling. */
  review?: boolean;
  open?: number;
}

export type ThesisStoreClient = Pick<
  typeof apiClient,
  | "isVerified"
  | "getCurrentUser"
  | "subscribeCurrentUser"
  | "subscribeCloudEvent"
  | "listTheses"
  | "getThesis"
  | "createThesis"
  | "updateThesis"
  | "deleteThesis"
  | "resolveThesisSignal"
  | "createThesisSignal"
  | "reviewThesis"
  | "draftThesis"
> & Partial<Pick<typeof apiClient, "getConfirmedDisplayUser">>;

/** The theses the account can see, kept fresh from realtime frames and readable offline from the last copy. */
export class ThesisStore extends SnapshotStore<ThesisStoreSnapshot> {
  constructor(private readonly client: ThesisStoreClient = apiClient) {
    super(EMPTY);
  }

  private persistence: PluginPersistence | null = null;
  private notifier: Notifier | null = null;
  private openThesis: ((thesisId: string) => void) | null = null;
  private disposers: Array<() => void> = [];
  private refreshPromise: Promise<void> | null = null;
  /** Counts the times the store stopped or switched account. */
  private generation = 0;
  private activeAccountId: string | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private readonly signalListeners = new Set<(thesisId: string) => void>();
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
      : this.client.getCurrentUser();
    return user?.id || null;
  }

  /** Fires when a thesis's signals changed, so an open detail refetches them. */
  onSignals(listener: (thesisId: string) => void): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  attach(persistence: PluginPersistence): void {
    this.persistence = persistence;
    const accountId = this.resolveAccountId();
    this.activeAccountId = accountId;
    if (!accountId) {
      if (this.snapshot.loaded || this.snapshot.theses.length > 0) this.update({ ...EMPTY });
      return;
    }
    const cached = readStoredTheses(persistence, accountId);
    if (cached.length > 0) {
      this.update({ theses: cached });
    }
  }

  setNotifier(notifier: Notifier | null, openThesis: ((thesisId: string) => void) | null): void {
    this.notifier = notifier;
    this.openThesis = openThesis;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const syncAuth = () => {
      const nextAccountId = this.resolveAccountId();
      if (nextAccountId !== this.activeAccountId) {
        // Whatever a refresh in flight is about to say belongs to the previous account.
        this.abandonRefresh();
        this.activeAccountId = nextAccountId;
        if (!nextAccountId) {
          this.update({ ...EMPTY });
          return;
        }
        const cached = readStoredTheses(this.persistence, nextAccountId);
        this.update({ ...EMPTY, theses: cached });
        this.refresh();
        return;
      }
      if (nextAccountId) {
        if (!this.snapshot.loaded && !this.snapshot.loading) this.refresh();
      } else if (this.snapshot.loaded || this.snapshot.theses.length > 0 || this.snapshot.loading) {
        this.abandonRefresh();
        this.update({ ...EMPTY });
      }
    };
    this.disposers.push(this.client.subscribeCurrentUser(syncAuth));
    this.disposers.push(this.client.subscribeCloudEvent("thesis.updated", (data) => this.receive("updated", data)));
    this.disposers.push(this.client.subscribeCloudEvent("thesis.deleted", (data) => this.receive("deleted", data)));
    this.disposers.push(this.client.subscribeCloudEvent("thesis.signals", (data) => this.receive("signals", data)));
    syncAuth();
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.started = false;
    this.abandonRefresh();
    this.activeAccountId = null;
    this.update({ ...EMPTY });
  }

  get(id: string | null | undefined): CloudThesis | null {
    if (!id) return null;
    return this.snapshot.theses.find((thesis) => thesis.id === id) ?? null;
  }

  /** Starts a refresh, or joins the one in flight, and returns nothing: a failure lands in `error`, and the list shown stays. */
  refresh(): void {
    this.refreshAndWait().catch(logFailure("cloud.thesis.store", "Refreshing theses failed"));
  }

  /** The same refresh for a caller that waits on it. */
  refreshAndWait(): Promise<void> {
    const accountId = this.resolveAccountId();
    if (!accountId) return Promise.resolve();
    if (accountId !== this.activeAccountId) {
      this.abandonRefresh();
      this.activeAccountId = accountId;
      this.update({ ...EMPTY, theses: readStoredTheses(this.persistence, accountId) });
    }
    if (this.refreshPromise) return this.refreshPromise;
    this.update({ loading: true, error: null });
    const run: Promise<void> = this.load(this.generation, accountId).finally(() => {
      if (this.refreshPromise === run) this.refreshPromise = null;
    });
    this.refreshPromise = run;
    return run;
  }

  private async load(generation: number, accountId: string): Promise<void> {
    try {
      const theses = await this.client.listTheses({ scope: "all" });
      if (generation !== this.generation || accountId !== this.activeAccountId) return;
      this.update({ theses, loaded: true, loading: false, error: null, offline: false });
      writeStoredTheses(this.persistence, accountId, theses);
    } catch (error) {
      if (generation !== this.generation || accountId !== this.activeAccountId) return;
      this.update({
        loading: false,
        loaded: true,
        error: error instanceof Error ? error.message : "Could not load theses.",
        offline: this.snapshot.theses.length > 0,
      });
    }
  }

  /** Drops the refresh in flight: its answer is ignored, and nothing is left loading on its account. */
  private abandonRefresh(): void {
    this.generation += 1;
    this.refreshPromise = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.dismissActiveDeliveries();
    if (this.snapshot.loading) this.update({ loading: false });
  }

  async create(input: Parameters<ThesisStoreClient["createThesis"]>[0]): Promise<CloudThesis> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    const thesis = await this.client.createThesis(input);
    if (accountId && accountId === this.activeAccountId && generation === this.generation) {
      this.upsert(thesis);
    }
    return thesis;
  }

  async save(id: string, patch: ThesisPatch, expectedRevision?: number): Promise<CloudThesis> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    const thesis = await this.client.updateThesis(id, patch, expectedRevision);
    if (accountId && accountId === this.activeAccountId && generation === this.generation) {
      this.upsert(thesis);
    }
    return thesis;
  }

  async remove(id: string): Promise<void> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    await this.client.deleteThesis(id);
    if (!accountId || accountId !== this.activeAccountId || generation !== this.generation) return;
    const theses = this.snapshot.theses.filter((thesis) => thesis.id !== id);
    this.update({ theses });
    writeStoredTheses(this.persistence, accountId, theses);
  }

  async loadDetail(id: string): Promise<{ thesis: CloudThesis; signals: ThesisSignal[] } | null> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    const detail = await this.client.getThesis(id);
    if (!detail) return null;
    const { signals, ...thesis } = detail;
    if (accountId && accountId === this.activeAccountId && generation === this.generation) {
      this.upsert(thesis);
    }
    return { thesis, signals };
  }

  async resolveSignal(
    thesisId: string,
    signalId: string,
    input: { status: "accepted" | "dismissed" | "snoozed"; note?: string | null; snoozeDays?: number },
  ): Promise<{ signal: ThesisSignal; thesis: CloudThesis }> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    const result = await this.client.resolveThesisSignal(thesisId, signalId, input);
    if (accountId && accountId === this.activeAccountId && generation === this.generation) {
      this.upsert(result.thesis);
    }
    return result;
  }

  async challenge(
    thesisId: string,
    input: Parameters<ThesisStoreClient["createThesisSignal"]>[1],
  ): Promise<ThesisSignal> {
    const accountId = this.activeAccountId;
    const generation = this.generation;
    const signal = await this.client.createThesisSignal(thesisId, input);
    if (accountId && accountId === this.activeAccountId && generation === this.generation) {
      const current = this.get(thesisId);
      if (current && signal.status === "open") this.upsert({ ...current, openSignals: current.openSignals + 1 });
    }
    return signal;
  }

  draft(input: Parameters<ThesisStoreClient["draftThesis"]>[0]) {
    return this.client.draftThesis(input);
  }

  review(thesisId: string) {
    return this.client.reviewThesis(thesisId);
  }

  /** Applies a thesis the server just returned, keeping health consistent. */
  upsert(thesis: CloudThesis): void {
    const accountId = this.activeAccountId;
    if (!accountId) return;
    const next = { ...thesis, health: computeHealth(thesis.document) };
    const others = this.snapshot.theses.filter((entry) => entry.id !== thesis.id);
    const theses = [...others, next];
    this.update({ theses });
    writeStoredTheses(this.persistence, accountId, theses);
  }

  scopeFor(thesis: CloudThesis): CloudNoteScope {
    return thesis.owner.kind === "team" ? { scope: "team", teamId: thesis.owner.id } : { scope: "user" };
  }

  private receive(kind: "updated" | "deleted" | "signals", data: unknown): void {
    if (!this.activeAccountId) return;
    const frame = (data ?? {}) as ThesisEventFrame;
    if (kind === "deleted" && typeof frame.id === "string") {
      const theses = this.snapshot.theses.filter((thesis) => thesis.id !== frame.id);
      this.update({ theses });
      writeStoredTheses(this.persistence, this.activeAccountId, theses);
    }
    this.scheduleRefresh();
    if (kind === "signals" && typeof frame.id === "string") {
      for (const listener of this.signalListeners) listener(frame.id);
      this.notifySignals(frame);
    }
  }

  /** Frames arrive in bursts; one refetch shortly after the last is enough. */
  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh();
    }, 400);
  }

  private notifySignals(frame: ThesisEventFrame): void {
    if (!this.notifier) return;
    const accountId = this.activeAccountId;
    if (!accountId) return;
    const generation = this.generation;
    const self = this.client.getCurrentUser()?.id ?? null;
    const title = frame.title ?? this.get(frame.id)?.title ?? "Thesis";
    const id = frame.id;
    const send = (request: Omit<AppNotificationRequest, "action">) => {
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
      const action = id && this.openThesis
        ? {
          action: {
            label: "Open",
            onClick: () => {
              dismissDelivery();
              if (this.generation !== generation || this.activeAccountId !== accountId) return;
              this.openThesis?.(id);
            },
          },
        }
        : {};
      const delivery = this.notifier?.({ ...request, ...action });
      if (typeof delivery?.dismiss === "function") {
        dismissHandle = delivery.dismiss;
        if (actionDismissed || this.generation !== generation || this.activeAccountId !== accountId) {
          dismissDelivery();
        } else {
          this.activeDeliveries.add(dismissHandle);
        }
      }
    };
    if (frame.review) {
      // A review ran in the background; say how it went, whoever asked for it.
      const open = frame.open ?? 0;
      send({
        title: `Thesis: ${title}`,
        body: open === 0 ? "Reviewed: nothing challenges the thesis." : `Reviewed: ${open} ${open === 1 ? "signal" : "signals"} to rule on.`,
        type: open === 0 ? "success" : "info",
        desktop: "when-inactive",
      });
      return;
    }
    // Your own challenge shows in the pane; only other people's and the
    // server's scans deserve a card.
    if (frame.actorId && frame.actorId === self) return;
    const count = frame.signalIds?.length ?? 0;
    if (count === 0) return;
    send({
      title: `Thesis: ${title}`,
      body: count === 1 ? "1 new signal to rule on." : `${count} new signals to rule on.`,
      type: "info",
      desktop: "when-inactive",
    });
  }
}

export const thesisStore = new ThesisStore();
