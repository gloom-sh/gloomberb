import type { Dispatch } from "react";
import type { AppAction, AppState } from "../core/state/app/state";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { isRecord } from "../utils/guards";
import { stableStringify } from "../utils/hash";
import { createListenerSet } from "../utils/listeners";
import { VERSION } from "../version";
import {
  SYNC_SNAPSHOT_SCHEMA_VERSION,
  SyncHistoryUnavailableError,
  SyncRevisionConflictError,
  type RegisteredSyncContributor,
  type RegisteredSyncTransport,
  type SyncAttempt,
  type SyncBaselineStore,
  type SyncContributor,
  type SyncSnapshot,
  type SyncSnapshotResponse,
  type SyncTransport,
} from "./types";
import type { LocalMarketDataLookup } from "./local-only";
import { logFailure } from "../utils/log-failure";
import { errorMessage } from "../utils/errors";
import { settleWithin } from "../utils/async-deadline";
import { installAccountWorkspace, workspaceConfig, type AccountWorkspaceStore, type WorkspaceHistory } from "./account-workspace";
import type { SessionEndStore } from "./session-end";
import { withResearchWorkspace, type WorkspaceScreen } from "../layout/research-workspace";
import { normalizeWatchlistGroups } from "../portfolio/watchlist-groups";
import { defaultWatchlistTickers, SEEDED_LIST_MIN_STARTERS, STOCK_WATCHLIST } from "../tickers/starter-symbols";
import { collectCoreCollectionsPayload, coreCollectionsSyncContributor } from "./collections-contributor";
import { coreConfigSyncContributor } from "./config-contributor";
import { createDefaultConfig } from "../types/config";
import { isUntouchedBlankWorkspace, signedOutWorkspace } from "./signed-out-workspace";
import { withExternalConfigChanges, workspaceHost } from "../data/config/store";
import { hasPendingTickerWrites, settleTickerWrites } from "../data/ticker-writes";
import { clearSyncedProfileAnalytics } from "./profile-analytics";
import { CheckWrites } from "./check-writes";
import {
  computeManualLotEvidenceDigest,
  computeManualLotLocalInputDigest,
  computeManualLotRemoteDigest,
  evaluateManualLotPreflight,
  normalizeManualLotChoices,
  reviewLots,
  withSentLots,
  withStoppedPullSettled,
  type ManualLotApplyPlan,
  type ManualLotConflict,
  type ManualLotConflictChoice,
  type ManualLotResolutionResult,
} from "./manual-lot-conflicts";
import { sanitizeTickerMetadata } from "./ticker-payload";
import { collectionsBaselineDigest, sameAsStored, withoutSyncedRows } from "./ticker-merge";
import { UnreadRows } from "./unread-rows";

type CloudSyncPhase = "idle" | "disabled" | "syncing" | "synced" | "conflict" | "error";

export interface CloudSyncStatus {
  phase: CloudSyncPhase;
  transportId: string | null;
  lastSyncAt: string | null;
  lastPullAt: string | null;
  revision: number | null;
  error: string | null;
  conflictCount?: number;
}

interface SyncRuntime {
  getState: () => AppState;
  dispatch: Dispatch<AppAction>;
  tickerRepository: AppTickerRepositoryPort;
  getContributors: () => RegisteredSyncContributor[];
  getTransport: () => RegisteredSyncTransport | null;
  baselineStore?: SyncBaselineStore;
  workspaceStore?: AccountWorkspaceStore;
  /** Retires pending operations when the Cloud session changes; transports decide availability. */
  getSessionIdentity?: () => object | null;
  /** Confirmed Cloud account, null when signed out, or undefined while identity is unresolved. */
  getAccountId?: () => string | null | undefined;
  /** Remembers how the last session here ended, for the app to say so. */
  sessionEnds?: Pick<SessionEndStore, "leaving" | "noteEarlierRelease">;
  /** The window in cells, for the workspace that opens signed out to fit. */
  getScreen?: () => WorkspaceScreen;
  /** Sources whose quotes and bars never leave this device (`BrokerAdapter.localMarketData`); none when absent. */
  isLocalMarketData?: LocalMarketDataLookup;
  /** Storage has no room for this account's workspace: what is changed in it is gone when the app closes. */
  onWorkspaceNotStored?: () => void;
}

/** Kept in the view's storage; the desktop app also keeps a copy on disk (electrobun/view/view-ids.ts). */
export const SYNC_CLIENT_ID_STORAGE_KEY = "gloomberb.sync.clientId";
// Other devices carry this entry forward like any contributor they do not run. Only the
// creating device consumes it, on the ordinary sync that follows the create-only upload.
const WATCHLIST_STARTER = "core.watchlist-starter";
const PUSH_DEBOUNCE_MS = 2500;
/** How soon after a change contributors date it, so an edit made just before quitting still is. */
const OBSERVE_DEBOUNCE_MS = 250;
/** Pushes refused because another device wrote first, each followed by a fresh pull, before giving up until the next sync. */
const MAX_CONFLICT_RETRIES = 3;
/** How long a read started ahead of the launch's first sync stays its pull; an older one is read again. */
const EARLY_PULL_MAX_AGE_MS = 15_000;
const SYNC_HISTORY_UNREADABLE = "This device's sync history could not be read, so sync is paused and local data is kept.";
const SYNC_HISTORY_UNSAVED = "This device's sync history could not be saved, so sync is paused until it can be.";
const SYNC_COLLECT_FAILED = "This device's changes could not be gathered, so they were not synced.";

/** Merge history storage refused to write; kept here to write again, and read instead of the older stored copy. */
interface UnsavedHistory {
  baseline?: Record<string, unknown>;
  memos?: Record<string, unknown>;
  accountId?: string;
}

/** Merge inputs captured for a snapshot right before committing or pushing it asynchronously. */
interface CapturedBaselineCommit {
  attempts: Map<string, SyncAttempt>;
  historyEpoch: number;
  syncEpoch: number;
  memoEpoch: number;
  accountId: string | null;
  prevBaseline: Record<string, unknown> | null;
  /** The baseline this browser's pages shared then. */
  sharedBaseline: Record<string, unknown> | null;
  memos: Record<string, unknown>;
  contributors: RegisteredSyncContributor[];
}

interface PullStart {
  generation: number;
  state: AppState;
}

/** The launch's read of the cloud's copy, started before the app had the state to merge it with. */
interface EarlyPull {
  runtime: SyncRuntime;
  transport: SyncTransport;
  generation: number;
  sessionIdentity: object | null | undefined;
  startedAt: number;
  response: Promise<SyncSnapshotResponse>;
  /** The answer is in: the sync that takes it applies it without waiting on the network. */
  arrived: boolean;
}

/** What one pull left behind: the stored revision it merged with (0 for none) and that copy's content. */
interface PullResult {
  revision: number | null;
  signature: string | null;
  blockedByConflict?: boolean;
  replan?: boolean;
}

class LotInputsChanged extends Error {}

interface PendingManualLotResolution {
  conflictId: string;
  accountId: string | null;
  remoteRevision: number | null;
  remoteDigest: string;
  localInputDigest: string;
  evidenceDigest: string;
  choices: Record<string, ManualLotConflictChoice>;
}

function hasCompanyPicks({ config, tickers }: AppState): boolean {
  return config.watchlists.some(list => list.id === STOCK_WATCHLIST.id)
    && [...tickers.values()].some(row => row.metadata.watchlists.includes(STOCK_WATCHLIST.id));
}

function nowIso(): string {
  return new Date().toISOString();
}

function savedClientId(store?: SyncBaselineStore): string | null | undefined {
  const storage = globalThis.localStorage;
  return storage ? storage.getItem(SYNC_CLIENT_ID_STORAGE_KEY) : store?.loadClientId?.();
}

function resolveClientId(store?: SyncBaselineStore): string {
  const existing = savedClientId(store);
  if (existing) return existing;
  const id = `client_${crypto.randomUUID()}`;
  if (globalThis.localStorage) globalThis.localStorage.setItem(SYNC_CLIENT_ID_STORAGE_KEY, id);
  else store?.saveClientId?.(id);
  return id;
}

/**
 * The content of a snapshot as it reads once stored, so one assembled here
 * (with fields left undefined) compares equal to the same one pulled back.
 * Given the copy it is compared with, `beside`, it is without what its contributors say changes by itself.
 */
function snapshotSignature(
  snapshot: Pick<SyncSnapshot, "contributors">, registered: RegisteredSyncContributor[], beside?: Pick<SyncSnapshot, "contributors">,
): string {
  const payloads = Object.fromEntries(Object.entries(snapshot.contributors).map(([id, { schemaVersion, payload }]) => [id, { schemaVersion, payload }]));
  for (const { contributor } of registered) {
    const entry = payloads[contributor.id];
    if (!entry) continue;
    if (contributor.compared) entry.payload = contributor.compared(entry.payload);
    if (beside && contributor.edits) entry.payload = contributor.edits(entry.payload, beside.contributors[contributor.id]?.payload);
  }
  return stableStringify(JSON.parse(JSON.stringify(payloads)));
}

// Shared JSON storage keeps object identity until another page saves.
// Unrelated plugin writes may then return new copies of the same records.
function sameHistory(a: unknown, b: unknown): boolean {
  return a === b || stableStringify(a) === stableStringify(b);
}

/** The cloud revision a browser page's baseline is of, saved beside its payloads: a sibling page takes only from a later one. */
const BASELINE_REVISION = "revision";
const baselineRevision = (baseline: Record<string, unknown> | null | undefined): number => {
  const revision = baseline?.[BASELINE_REVISION];
  return typeof revision === "number" ? revision : -1;
};
const atRevision = (baseline: Record<string, unknown>, revision: number | null | undefined) => (
  workspaceHost().isWorkspaceCurrent && revision != null ? { ...baseline, [BASELINE_REVISION]: revision } : baseline
);

/** Collections evidence belongs to the rows a page actually saw, just like its collections baseline. */
function withCollectionsFrom(history: Record<string, unknown> | null, source: Record<string, unknown> | null | undefined) {
  const next = { ...history };
  if (source && "core.collections" in source) next["core.collections"] = source["core.collections"];
  else delete next["core.collections"];
  return next;
}

export class CloudSyncController {
  private runtime: SyncRuntime | null = null;
  private contributors = new Map<string, RegisteredSyncContributor>();
  private transports = new Map<string, RegisteredSyncTransport>();
  private listeners = createListenerSet();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private observeTimer: ReturnType<typeof setTimeout> | null = null;
  private observedSinceStart = false;
  private memos: Record<string, unknown> | null = null;
  private memosLoaded = false;
  private inFlight: Promise<void> | null = null;
  private workspaceChange: Promise<void> | null = null;
  private syncQueued = false;
  private earlyPull: EarlyPull | null = null;
  private generation = 0;
  private clientId: string | null = null;
  private accountId: string | null = null;
  private accountRead = false;
  private unsaved: UnsavedHistory | null = null;
  /** The store this device's merge history lives in; `unsaved` belongs to it. */
  private historyStore: SyncBaselineStore | undefined = undefined;
  /** Bumped when the merge history in use stops being the one a sync merged with: another account, store, or committed baseline. */
  private historyEpoch = 0;
  /** Bumped when a new sync pass starts so a retired push never overwrites a newer sync's state. */
  private syncEpoch = 0;
  /** Bumped when a contributor memo is written so a retired push never overwrites newer memo state. */
  private memoEpoch = 0;
  private lastSignature: string | null = null;
  /**
   * The content signature of the cloud's copy, with the revision and the
   * write it belongs to. Each 15 s poll pulls the same copy again until a
   * device writes; working its signature out every time was a third of an
   * idle sync on a large workspace.
   */
  private cloudSignature: { transportId: string; revision: number; clientId: string; createdAt: string; signature: string } | null = null;
  private baseline: Record<string, unknown> | null = null;
  private baselineLoaded = false;
  /** What each contributor made of a pull merged here whose push has yet to be accepted. */
  private readonly refused = new Map<string, SyncAttempt>();
  private pulledContributors: SyncSnapshot["contributors"] = {};
  /** The cloud's copy `pulledContributors` holds, once merged here; null while that is not so. `flush` writes onto it. */
  private cloudCopy: (PullResult & { session: object | null | undefined }) | null = null;
  /** The cloud copy whose edits the stored baseline holds. */
  private baselineSignature: string | null = null;
  private readonly checkWrites = new CheckWrites(() => this.startSync({ reason: "alert-checks" }));
  private pushing: Promise<unknown> | null = null;
  /** The rows the last pull and push were made without. */
  private unread = UnreadRows.none;
  private appliedRevision: number | null = null;
  private mergedPulls = 0;
  private manualLotConflict: ManualLotConflict | null = null;
  private manualLotConflictSeq = 0;
  private deferredLots = new Map<string, string>();
  private pendingResolution: PendingManualLotResolution | null = null;
  private lastResolutionOutcome: ManualLotResolutionResult | null = null;
  private status: CloudSyncStatus = {
    phase: "idle",
    transportId: null,
    lastSyncAt: null,
    lastPullAt: null,
    revision: null,
    error: null,
  };

  registerContributor(pluginId: string, contributor: SyncContributor): () => void {
    this.contributors.set(contributor.id, { pluginId, contributor });
    this.emit();
    return () => {
      const current = this.contributors.get(contributor.id);
      if (current?.contributor === contributor) {
        this.contributors.delete(contributor.id);
        this.emit();
      }
    };
  }

  registerTransport(pluginId: string, transport: SyncTransport): () => void {
    this.transports.set(transport.id, { pluginId, transport });
    this.emit();
    return () => {
      const current = this.transports.get(transport.id);
      if (current?.transport === transport) {
        this.transports.delete(transport.id);
        this.emit();
      }
    };
  }

  getRegisteredContributors(): RegisteredSyncContributor[] {
    return [...this.contributors.values()];
  }

  getRegisteredTransports(): RegisteredSyncTransport[] {
    return [...this.transports.values()];
  }

  setRuntime(runtime: SyncRuntime): () => void {
    if (this.runtime !== runtime) {
      this.resetOperations();
      this.runtime = runtime;
      if (runtime.baselineStore !== this.historyStore) {
        // History another store refused to write is that store's device's, never this one's to write.
        this.historyStore = runtime.baselineStore;
        this.clientId = null;
        this.historyEpoch += 1;
        this.unsaved = null;
      }
      this.accountId = null;
      this.accountRead = false;
      // An account storage refuses to read now is read again by the next sync, which waits for it.
      this.historyReadable(() => this.readAccount(runtime));
      // Capture what was actually reopened before any user edit, including a
      // pull whose config reached disk immediately before a crash.
      if (runtime.getContributors().some(entry => entry.contributor.observe)) this.observe(runtime);
      this.updateAvailability();
    }
    return () => this.clearRuntime(runtime);
  }

  clearRuntime(runtime?: SyncRuntime): void {
    if (runtime && this.runtime !== runtime) return;
    this.runtime = null;
    this.resetOperations();
    this.setStatus({ phase: "disabled", transportId: null, error: null });
  }

  /** Retires pending session work without losing unsynced edits for the same account. */
  retireSession(): void {
    this.generation += 1;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    this.inFlight = null;
    this.syncQueued = false;
    this.pendingResolution = null;
    this.lastResolutionOutcome = null;
    this.clearManualLotConflict();
    this.cloudCopy = null;
    this.checkWrites.stopTimer();
    this.dropEarlyPull();
    this.updateAvailability();
  }

  /** Account revisions, merge baselines and edit provenance never carry into another account. */
  resetAccount(accountId?: string): void {
    if (this.runtime?.workspaceStore) {
      this.retireSession();
      return;
    }
    this.installAccountHistory(accountId ?? null, { baseline: {}, memos: {} }, false);
    if (this.runtime) this.writeHistory(this.runtime, { baseline: {}, memos: {}, ...(accountId ? { accountId } : {}) });
  }

  private installAccountHistory(accountId: string | null, history: WorkspaceHistory, keepRequest: boolean): void {
    this.resetOperations(keepRequest);
    this.historyEpoch += 1;
    this.memoEpoch += 1;
    this.accountId = accountId;
    this.accountRead = true;
    this.baseline = history.baseline;
    this.baselineLoaded = true;
    this.memos = history.memos;
    this.memosLoaded = true;
    // The previous account's history is dropped even if it was never stored.
    this.unsaved = null;
    this.setStatus({ phase: "idle", transportId: null, lastSyncAt: null, lastPullAt: null, revision: null, error: null });
    this.updateAvailability();
  }

  isChangingWorkspace(): boolean {
    return this.workspaceChange !== null;
  }

  /**
   * Resolves once nothing is being synced: the pass that is running, the one queued behind it and an account's
   * workspace taking the screen have all finished. What is opened then lands on the merged workspace as an edit
   * made here, instead of being merged over or pushed in its place.
   */
  async whenIdle(): Promise<void> {
    for (;;) {
      const running = this.inFlight ?? this.workspaceChange;
      if (!running) return;
      await running.then(() => {}, () => {});
    }
  }

  /** How many times the cloud's copy has been read and merged into this workspace. */
  getMergedPullCount(): number {
    return this.mergedPulls;
  }

  private async prepareWorkspace(runtime: SyncRuntime, store: AccountWorkspaceStore): Promise<void> {
    const identity = runtime.getSessionIdentity?.();
    let turn: Promise<void> | undefined;
    let earlierRelease = false;
    let refilling = false;
    while (this.runtime === runtime && runtime.getSessionIdentity?.() === identity) {
      if (this.workspaceChange) {
        await this.workspaceChange;
        continue;
      }
      const owner = store.owner();
      const pending = store.pending();
      const incoming = pending ? pending.accountId : runtime.getAccountId?.();
      const signedOut = runtime.getAccountId?.() === null;
      if (!pending && owner === null && signedOut && runtime.sessionEnds?.noteEarlierRelease()) earlierRelease = true;
      // An earlier release opened empty panes when it signed out. Ones nobody touched make room for what opens now.
      const refill = earlierRelease && isUntouchedBlankWorkspace(runtime.getState().config, runtime.getState().tickers);
      if (incoming === undefined || (!pending && !refill && (owner === incoming || (owner === undefined && incoming === null)))) return;
      // What is saved until its turn comes belongs to the outgoing account, so all of it is read after.
      if (!turn && (turn = workspaceHost().turnToReplaceWorkspace?.())) {
        await turn;
        continue;
      }
      // Tried once: where storage has no room for it, what is there stays.
      earlierRelease = false;
      // Until it settles, what is on screen is nobody's. A switch to nobody found under way may be from an account's workspace.
      refilling = refill || (refilling && pending !== null);
      this.historyEpoch += 1;
      if (owner && incoming === null && signedOut) runtime.sessionEnds?.leaving();
      // Whether what is saved may not be the owner's any more: replaced here, or by a page that closed before it finished.
      let replaced = pending !== null;
      const open = async (accountId: string | null) => {
        const archive = accountId === null ? null : store.archive(accountId);
        const { config } = runtime.getState();
        let opening = accountId === null ? signedOutWorkspace(config, runtime.getScreen?.(), refilling) : archive;
        if (!opening && accountId && store.createdAccount() === accountId) {
          // Open Research while offline too. Lists wait for the first successful read, since another device
          // may have saved its own copy. A reload can otherwise open the address's ticker in the empty Home tab.
          const fresh = withResearchWorkspace(createDefaultConfig(config.dataDir), runtime.getScreen?.());
          opening = { config: workspaceConfig({ ...fresh, portfolios: [], watchlists: [] }), tickers: [], baseline: {}, memos: {} };
        }
        const workspace = await installAccountWorkspace(config, opening, runtime.tickerRepository, store.setAside);
        replaced = true;
        clearSyncedProfileAnalytics();
        runtime.dispatch({ type: "REPLACE_ACCOUNT_WORKSPACE", ...workspace });
        const nextHistory = archive ?? { baseline: {}, memos: {} };
        await store.finish(accountId, nextHistory);
        this.installAccountHistory(accountId, nextHistory, true);
      };
      const change = (async () => {
        const history = pending ? null : { baseline: this.loadBaseline(runtime) ?? {}, memos: this.loadMemos(runtime) };
        if (owner === undefined && history) {
          await store.finish(incoming, history);
          this.accountId = incoming;
          this.accountRead = true;
          this.unsaved = null;
          return;
        }
        if (history && owner) {
          await settleTickerWrites(runtime.tickerRepository);
          const edited = await runtime.tickerRepository.loadAllWithEdits?.(runtime.getState().tickers.values());
          const saved = edited ?? await runtime.tickerRepository.loadAllTickers();
          if (edited && runtime.baselineStore && !this.unsaved) {
            // loadAllWithEdits includes rows saved by other pages. Archive the
            // evidence saved with those rows, even before this page polls again.
            history.baseline = withCollectionsFrom(history.baseline, runtime.baselineStore.load());
            history.memos = withCollectionsFrom(history.memos, runtime.baselineStore.loadMemos?.());
          }
          const state = runtime.getState();
          const tickers = new Map(saved.map((ticker) => [ticker.metadata.ticker, ticker]));
          if (!edited) for (const [symbol, ticker] of state.tickers) tickers.set(symbol, ticker);
          // The archive cannot hold a row nobody could read, and opened without it would say it was sold.
          const left = await UnreadRows.in(runtime.tickerRepository, () => tickers.keys());
          const synced = history.baseline["core.collections"];
          if (left.size > 0 && synced) {
            const { baselinePayload, memo } = withoutSyncedRows(synced, history.memos["core.collections"], left);
            history.baseline = { ...history.baseline, "core.collections": baselinePayload };
            history.memos = { ...history.memos, "core.collections": memo };
          }
          await store.begin(incoming, {
            accountId: owner,
            workspace: { ...history, config: workspaceConfig(withExternalConfigChanges(state.config)), tickers: [...tickers.values()] },
          });
        } else if (!pending) {
          await store.begin(incoming);
        }
        await open(incoming);
      })().catch(async (error: unknown) => {
        const { keepWorkspaceInMemory } = workspaceHost();
        if (owner === undefined || !keepWorkspaceInMemory) throw error;
        logFailure("sync.controller", "Saving an account's workspace failed")(error);
        try {
          // What is saved goes back to its owner. A signed-out workspace has no archive: once replaced, it is gone.
          if (store.pending() && owner !== null && store.archive(owner)) await open(owner);
          else if (store.pending() && owner === null && !replaced) await store.finish(null, { baseline: {}, memos: {} });
        } catch (refused) {
          // The next load tries the switch again.
          logFailure("sync.controller", "Undoing an account switch failed")(refused);
        }
        const account = runtime.getAccountId?.();
        if (!store.pending() && (account === undefined || account === owner)) return;
        // The switch is made over, for this copy of the app alone.
        if (!keepWorkspaceInMemory()) throw error;
        turn = Promise.resolve();
        runtime.onWorkspaceNotStored?.();
      }).finally(() => {
        this.workspaceChange = null;
        this.emit();
      });
      this.workspaceChange = change;
      this.emit();
      await change;
    }
  }

  subscribe(listener: () => void): () => void {
    return this.listeners.subscribe(listener);
  }

  getStatus(): CloudSyncStatus {
    return this.status;
  }

  private clearManualLotConflict(): void {
    this.manualLotConflict = null;
    this.deferredLots.clear();
    if (this.status.phase === "conflict") this.setStatus({ phase: "idle" });
  }

  /** Active scoped manual-lot conflict awaiting user review, or null when sync is clear. */
  getManualLotConflict(): ManualLotConflict | null {
    return this.manualLotConflict;
  }

  /** Dismisses the review prompt without mutating holdings or cloud; conflict stays re-openable via sync status. */
  dismissManualLotConflict(conflictId: string): void {
    if (!this.manualLotConflict || this.manualLotConflict.id !== conflictId || this.manualLotConflict.dismissed) return;
    this.deferredLots = new Map(this.manualLotConflict.scopes.map((scope) => [scope.id, reviewLots(scope)]));
    this.manualLotConflict = { ...this.manualLotConflict, dismissed: true };
    this.emit();
  }

  /** The dialog may also have closed for a resolution whose pull failed. */
  reopenManualLotConflict(): void {
    if (!this.manualLotConflict) return;
    this.manualLotConflict = { ...this.manualLotConflict, dismissed: false };
    this.emit();
  }

  /**
   * Revalidates a user's conflict choice against live local inputs, account identity, and the remote revision
   * before authorizing any config or collection writes.
   */
  async resolveManualLotConflict(
    conflictId: string,
    choice: ManualLotConflictChoice | Record<string, ManualLotConflictChoice>,
  ): Promise<ManualLotResolutionResult> {
    await this.whenIdle();
    const runtime = this.runtime;
    const conflict = this.manualLotConflict;
    if (!conflict) return { ok: false, reason: "no-conflict", conflict: null };
    if (conflict.id !== conflictId) return { ok: false, reason: "stale", conflict };
    if (!runtime || !runtime.getTransport()?.transport.isAvailable()) {
      return { ok: false, reason: "unavailable", conflict };
    }
    const accountId = runtime.getAccountId ? runtime.getAccountId() : this.accountId;
    if (accountId === undefined) return { ok: false, reason: "unavailable", conflict };
    if (accountId !== conflict.accountId) {
      this.pendingResolution = null;
      this.clearManualLotConflict();
      return { ok: false, reason: "account-changed", conflict: null };
    }
    const normalizedChoices = normalizeManualLotChoices(conflict, choice);
    if (!normalizedChoices) {
      return { ok: false, reason: "invalid-choice", conflict };
    }
    const liveLocalDigest = computeManualLotLocalInputDigest(runtime.getState());
    if (liveLocalDigest !== conflict.localInputDigest) {
      await this.requestSync({ reason: "conflict-revalidate" });
      return { ok: false, reason: "stale", conflict: this.manualLotConflict };
    }
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.appliedRevision = null;
    this.lastSignature = null;
    this.pendingResolution = {
      conflictId: conflict.id,
      accountId: conflict.accountId,
      remoteRevision: conflict.remoteRevision,
      remoteDigest: conflict.remoteDigest,
      localInputDigest: conflict.localInputDigest,
      evidenceDigest: conflict.evidenceDigest,
      choices: normalizedChoices,
    };
    this.lastResolutionOutcome = null;
    try {
      await this.requestSync({ reason: "conflict-resolution" });
    } finally {
      this.pendingResolution = null;
    }
    if (this.lastResolutionOutcome) {
      const outcome = this.lastResolutionOutcome;
      this.lastResolutionOutcome = null;
      return outcome;
    }
    if (this.status.phase === "error") {
      return { ok: false, reason: "sync-failed", conflict: this.manualLotConflict };
    }
    if (this.manualLotConflict) {
      return { ok: false, reason: "stale", conflict: this.manualLotConflict };
    }
    if (this.status.phase === "synced") {
      return { ok: true, status: "applied" };
    }
    return { ok: false, reason: "sync-failed", conflict: this.manualLotConflict };
  }

  schedulePush(reason: string): void {
    const runtime = this.runtime;
    if (!runtime) return;
    this.scheduleObserve(runtime);
    const registration = runtime.getTransport();
    if (!registration?.transport.isAvailable()) {
      this.setStatus({
        phase: "disabled",
        transportId: registration?.transport.id ?? null,
        error: null,
      });
      return;
    }
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.startSync({ reason });
    }, PUSH_DEBOUNCE_MS);
  }

  /**
   * Starts reading the cloud's copy while the app is still loading the state
   * the first sync merges it with, so the read overlaps the launch instead of
   * following it. Nothing is applied here: the first sync takes the answer as
   * its pull. Does nothing signed out, or while a sync runs.
   */
  prefetchPull(): void {
    const runtime = this.runtime;
    if (!runtime || this.earlyPull || this.inFlight) return;
    const transport = runtime.getTransport()?.transport;
    if (!transport?.isAvailable()) return;
    const early: EarlyPull = {
      runtime,
      transport,
      generation: this.generation,
      sessionIdentity: runtime.getSessionIdentity?.(),
      startedAt: Date.now(),
      response: transport.pullSnapshot(),
      arrived: false,
    };
    this.earlyPull = early;
    early.response.then(() => {
      if (this.earlyPull !== early) return;
      early.arrived = true;
      this.emit();
    }, () => {
      // The first sync reads for itself, and reports what it finds.
      if (this.earlyPull === early) this.earlyPull = null;
    });
  }

  /**
   * True from the moment the early read's answer is in until the first sync
   * has applied it. A launch that finds it true can draw the synced workspace
   * first: what is left is this device's own work, not the network's.
   */
  hasEarlyPullInHand(): boolean {
    return this.earlyPull?.arrived === true;
  }

  /** A sync nobody waits on. Its failures end in the status; anything that escapes is logged. */
  startSync(options: { reason?: string; force?: boolean } = {}): void {
    this.requestSync(options).catch(logFailure("sync.controller", "Sync failed"));
  }

  async requestSync(options: { reason?: string; force?: boolean } = {}): Promise<void> {
    if (this.inFlight) {
      this.syncQueued = true;
      return this.inFlight;
    }
    // Give a sibling commit one immediate retry. A busy sibling must
    // still let this request finish and the next regular poll take over.
    const run = this.syncOnce(options).then(async retry => {
      if (retry && this.inFlight === run) await this.syncOnce(options, retry);
    }).finally(async () => {
      if (this.inFlight !== run) return;
      this.inFlight = null;
      if (this.status.phase === "error") this.checkWrites.failed();
      if (!this.syncQueued) return;
      this.syncQueued = false;
      await this.requestSync({ reason: "queued-state-change" });
    });
    this.inFlight = run;
    return run;
  }

  /**
   * Writes the alert checks and plugin settings the cloud's copy does not have yet, as the app closes or goes into
   * the background. Nothing is read or waited for first, since only this moment may be left: they go onto the copy
   * last merged, and the cloud refuses them if another device wrote since. Other unsent edits wait for a sync.
   */
  async flush({ timeoutMs = 1_500 }: { timeoutMs?: number } = {}): Promise<void> {
    await settleWithin(this.writeChecks().catch(logFailure("sync.controller", "Write last alert checks failed")), timeoutMs);
  }

  private async writeChecks(): Promise<void> {
    const runtime = this.runtime;
    const transport = runtime?.getTransport()?.transport;
    if (!runtime || !transport?.isAvailable() || workspaceHost().isWorkspaceCurrent?.(runtime.getState().config) === false) return;
    // Sent a moment ago, it holds the same checks: closing only has to wait for it.
    if (this.pushing) return void await this.pushing.catch(() => {});
    const copy = this.cloudCopy;
    if (!copy || copy.session !== runtime.getSessionIdentity?.()) return;
    const contributors = { ...this.pulledContributors };
    for (const { contributor } of runtime.getContributors()) {
      const entry = contributors[contributor.id];
      if (!entry || !contributor.flush) continue;
      contributors[contributor.id] = {
        ...entry,
        payload: contributor.flush(entry.payload, { state: runtime.getState(), baselinePayload: this.baseline?.[contributor.id] ?? null }),
      };
    }
    const signature = snapshotSignature({ contributors }, runtime.getContributors());
    if (signature === copy.signature) return;
    const startedAt = Date.now();
    const result = await this.push(transport, this.snapshotOf(runtime, contributors, nowIso()), { baseRevision: copy.revision, keepalive: true });
    if (this.cloudCopy !== copy) return;
    this.pulledContributors = contributors;
    this.cloudCopy = { ...copy, revision: result.revision, signature };
    this.checkWrites.wrote(startedAt);
  }

  private async push(transport: SyncTransport, snapshot: SyncSnapshot, options: Parameters<SyncTransport["pushSnapshot"]>[1]) {
    const pushing = transport.pushSnapshot(snapshot, options);
    this.pushing = pushing;
    try {
      return await pushing;
    } finally {
      if (this.pushing === pushing) this.pushing = null;
    }
  }

  private async syncOnce(options: { reason?: string; force?: boolean }, retryStart?: PullStart): Promise<PullStart | void> {
    const runtime = this.runtime;
    if (!runtime || workspaceHost().isWorkspaceCurrent?.(runtime.getState().config) === false) return;
    this.syncEpoch += 1;
    const startingSession = runtime.getSessionIdentity?.();
    if (runtime.workspaceStore) {
      try {
        await this.prepareWorkspace(runtime, runtime.workspaceStore);
      } catch (error) {
        logFailure("sync.controller", "Switching account workspaces failed")(error);
        this.setStatus({ phase: "error", error: "Could not open this account's workspace. The app will retry." });
        return;
      }
      if (this.runtime !== runtime || runtime.getSessionIdentity?.() !== startingSession) return;
    }
    // Sync pauses while storage refuses this device's merge history, and tries again every time. A history it
    // cannot read is unknown, not empty: merging as if this device never synced would hand the cloud its offline
    // and CLI edits. One it could not write leaves an older stored copy, which must not decide a later merge.
    const readable = this.readMergeHistory(runtime);
    if (readable) {
      const accountId = runtime.getAccountId?.();
      if (!runtime.workspaceStore && accountId && accountId !== this.accountId) {
        if (this.accountId !== null) this.resetAccount(accountId);
        else {
          // Legacy stores have no owner; retain their offline edits on first validation.
          this.accountId = accountId;
          this.writeHistory(runtime, { accountId });
        }
      }
    }
    if (readable) this.settleStoppedPull(runtime);
    const historyProblem = !readable ? SYNC_HISTORY_UNREADABLE : this.flushHistory(runtime) ? null : SYNC_HISTORY_UNSAVED;
    const generation = this.generation;
    const sessionIdentity = runtime.getSessionIdentity?.();
    this.observe(runtime);
    const registration = runtime.getTransport();
    if (!registration?.transport.isAvailable()) {
      this.dropEarlyPull();
      this.setStatus({
        phase: "disabled",
        transportId: registration?.transport.id ?? null,
        error: null,
      });
      return;
    }
    const transport = registration.transport;
    if (historyProblem) {
      this.dropEarlyPull();
      this.setStatus({ phase: "error", transportId: transport.id, error: historyProblem });
      return;
    }

    // Saving a pull records what a restart would reopen. A revision
    // conflict still compares against the last completed sync, as before.
    const comparison = this.baseline;
    const epoch = this.historyEpoch;
    // Settings an earlier sync merged are in the baseline already. Rows are not, until a push is accepted.
    this.refused.delete("core.config");
    for (let conflicts = 0; ; conflicts += 1) {
      // Always pull before push. Another device (TUI, browser, phone) may have
      // written since this process last synced, and contributors already merge
      // so local-only edits survive the apply.
      const attempts = new Map<string, SyncAttempt>();
      // Retrying after a sibling commit replaces the response, not the
      // comparison point for edits made while this page was waiting.
      const start = conflicts === 0 && retryStart?.generation === generation
        ? retryStart : { generation, state: runtime.getState() };
      if (epoch !== this.historyEpoch) this.refused.delete("core.config");
      const pulled = await this.runPull(runtime, transport, generation, sessionIdentity, attempts, start,
        epoch === this.historyEpoch ? comparison : this.baseline);
      for (const [id, attempt] of attempts) if (attempt.retryBaseline) this.refused.set(id, attempt);
      if (pulled === "retry") return start;
      if (!pulled || pulled.blockedByConflict || !this.isCurrent(runtime, transport, generation, sessionIdentity)) return;

      if (pulled.replan) {
        if (conflicts < MAX_CONFLICT_RETRIES) continue;
        this.setStatus({ phase: "error", error: "Holdings changed during sync. The app will retry." });
        return;
      }

      let snapshot: SyncSnapshot | null;
      try {
        snapshot = await this.assembleSnapshot(runtime, generation, sessionIdentity, attempts);
      } catch (error) {
        // Nothing is pushed: the pull's "synced" no longer holds for this device's changes.
        logFailure("sync.controller", "Collect sync contributor data failed")(error);
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
        this.setStatus({ phase: "error", transportId: transport.id, error: SYNC_COLLECT_FAILED });
        return;
      }
      if (!snapshot || !this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
      const retry = [...attempts.values()].find(entry => entry.retry)?.retry;
      if (retry) {
        // A successful retry must commit its baseline even when the
        // resulting wire copy is identical to this partial snapshot.
        this.appliedRevision = null;
        this.lastSignature = null;
        this.setStatus({ phase: "error", error: retry.message });
      }
      const signature = snapshotSignature(snapshot, runtime.getContributors());
      if (!options.force && signature === this.lastSignature) {
        if (signature === pulled.signature) this.shareBaseline(runtime, pulled.revision);
        return;
      }
      if (!options.force && signature === pulled.signature) {
        // The cloud already holds exactly this: pushing it back would only
        // bump the revision under another device's next push.
        this.lastSignature = retry ? null : signature;
        this.baselineSignature = signature;
        if (!this.saveBaseline(runtime, snapshot, this.captureBaselineCommit(runtime, attempts), true, pulled.revision)) {
          this.setStatus({ phase: "error", transportId: transport.id, error: SYNC_HISTORY_UNSAVED });
        }
        return;
      }
      const cloud = { contributors: this.pulledContributors };
      if (!options.force && !retry && this.checkWrites.mayWait(signature, pulled.signature, () => (
        snapshotSignature(snapshot, runtime.getContributors(), cloud) === snapshotSignature(cloud, runtime.getContributors(), snapshot)
      ))) {
        // Every edit is in the cloud's copy, so it is what the next one compares with, as if this had been pushed.
        if (this.baselineSignature === pulled.signature) this.shareBaseline(runtime, pulled.revision);
        else {
          this.baselineSignature = pulled.signature;
          if (!this.saveBaseline(runtime, snapshot, this.captureBaselineCommit(runtime, attempts), true, pulled.revision)) {
            this.setStatus({ phase: "error", transportId: transport.id, error: SYNC_HISTORY_UNSAVED });
          }
        }
        return;
      }

      this.setStatus({ phase: "syncing", transportId: transport.id, error: null });
      let forgetSentLots: () => void;
      try {
        forgetSentLots = await this.recordSentLots(runtime, snapshot, pulled.revision);
      } catch (error) {
        // Sent without the record, a push whose answer is lost would leave its lots without a history.
        logFailure("sync.controller", "Recording the lots of a push failed")(error);
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
        this.setStatus({ phase: "error", transportId: transport.id, error: SYNC_HISTORY_UNSAVED });
        return;
      }
      if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
      const pushCommit = this.captureBaselineCommit(runtime, attempts);
      const startedAt = Date.now();
      try {
        // The revision this snapshot was merged with. The cloud refuses the
        // write if another device wrote since, instead of losing that write.
        const result = await this.push(transport, snapshot, { baseRevision: pulled.revision });
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) {
          // The cloud holds this push even though the sync was retired (a sign-out, a cleared runtime). While the
          // history it merged with is still in use and no newer session has superseded it, commit using the inputs
          // captured before the push so a cleared runtime never loses accepted provenance.
          if (this.canCommitRetiredBaseline(runtime, sessionIdentity, pushCommit)) {
            this.saveBaseline(runtime, snapshot, pushCommit, this.runtime === runtime, result.revision, true);
          }
          return;
        }
        this.lastSignature = retry ? null : signature;
        this.appliedRevision = retry ? null : result.revision;
        this.pulledContributors = snapshot.contributors;
        this.cloudCopy = retry ? null : { revision: result.revision, signature, session: sessionIdentity };
        this.baselineSignature = signature;
        this.checkWrites.wrote(startedAt);
        const saved = this.saveBaseline(runtime, snapshot, pushCommit, true, result.revision, true);
        this.setStatus({
          phase: saved && !retry ? "synced" : "error",
          transportId: transport.id,
          revision: result.revision,
          lastSyncAt: result.updatedAt,
          error: saved ? retry?.message ?? null : SYNC_HISTORY_UNSAVED,
        });
        return;
      } catch (error) {
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
        if (error instanceof SyncRevisionConflictError) forgetSentLots();
        if (error instanceof SyncRevisionConflictError && conflicts < MAX_CONFLICT_RETRIES) {
          // Pull whatever the other device wrote, even an older revision than
          // this process last saw, such as a restored snapshot.
          this.appliedRevision = null;
          this.lastSignature = null;
          continue;
        }
        // The cloud may hold this push all the same, so going back to what it held before is an edit to send.
        this.lastSignature = null;
        this.setStatus({
          phase: "error",
          transportId: transport.id,
          error: errorMessage(error),
        });
        return;
      }
    }
  }

  /**
   * Keeps what a push says of the manual lots before it goes out, on disk: an answer that never comes leaves the cloud
   * with them or without, and this is all there is to tell a lot sold since from one bought elsewhere. The returned call
   * takes it back, for a push the cloud refused.
   */
  private async recordSentLots(runtime: SyncRuntime, snapshot: SyncSnapshot, revision: number | null): Promise<() => void> {
    const id = "core.collections";
    const sentCollections = snapshot.contributors[id]?.payload;
    if (!runtime.getContributors().some(({ contributor }) => contributor.id === id && contributor.apply)) return () => {};
    const memo = this.memoFor(runtime, id);
    const before = memo.get();
    const record = withSentLots({
      memo: before,
      accountId: this.liveAccountId(runtime),
      baselineCollections: this.loadBaseline(runtime)?.[id] ?? null,
      pulledCollections: this.pulledContributors[id]?.payload ?? null,
      sentCollections,
      revision,
      tickers: runtime.getState().tickers,
      progress: runtime.baselineStore?.adoptionProgress,
      unread: this.unread,
    });
    if (record) memo.set(record);
    // With nothing new to record too: an earlier push may have stopped here, its record in memory alone.
    if (record || Object.keys(before ?? {}).length > 0) await runtime.baselineStore?.flushMemos?.();
    return () => { if (record && memo.get() === record) memo.set(before); };
  }

  /** Reads what a pull that a closed app cut short had saved, before an edit made since can hide it. */
  private settleStoppedPull(runtime: SyncRuntime): void {
    const id = "core.collections";
    const memo = this.memoFor(runtime, id);
    const progress = runtime.baselineStore?.adoptionProgress;
    const settled = withStoppedPullSettled(memo.get(), {
      accountId: this.liveAccountId(runtime),
      baselineDigest: () => collectionsBaselineDigest(this.loadBaseline(runtime)?.[id] ?? null),
      saved: progress,
      tickers: runtime.getState().tickers,
    });
    if (!settled) return;
    try {
      memo.set(settled.memo);
      if (typeof settled.batch === "string") progress?.discard?.(settled.batch);
    } catch {
      // Intentional ignore: storage refused it, which the sync that follows reports.
    }
  }

  /** The account a merge is made for: null when signed out, the saved one while the session is not known. */
  private liveAccountId(runtime: SyncRuntime): string | null {
    const account = runtime.getAccountId?.();
    return account !== undefined ? account : this.accountId;
  }

  private async runPull(
    runtime: SyncRuntime, transport: SyncTransport, generation: number,
    sessionIdentity: object | null | undefined, attempts: Map<string, SyncAttempt>, start: PullStart,
    comparison: Record<string, unknown> | null,
  ): Promise<PullResult | "retry" | null> {
    const historyEpoch = this.historyEpoch;
    this.setStatus({ phase: "syncing", transportId: transport.id, error: null });
    const early = this.takeEarlyPull(runtime, transport, generation, sessionIdentity);
    try {
      // An early read that failed is read again, and that answer is the one reported.
      let response = await (early ? early.catch(() => transport.pullSnapshot()) : transport.pullSnapshot());
      if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
      const unread = await UnreadRows.in(runtime.tickerRepository, () => runtime.getState().tickers.keys());
      if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;

      // Follow saves the list before its members. Decide what is missing only after both writes settle.
      if (response.snapshot === null && runtime.workspaceStore?.createdAccount()) {
        while (hasPendingTickerWrites(runtime.tickerRepository)) await settleTickerWrites(runtime.tickerRepository);
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
      }
      if (this.browserCommitChanged(runtime, historyEpoch)) {
        this.setStatus({ phase: "idle" });
        return "retry";
      }

      const store = runtime.workspaceStore;
      const created = store?.createdAccount();
      if (store && created && created === runtime.getAccountId?.()) {
        const state = runtime.getState();
        const { config, tickers } = state;
        const blank = !tickers.size && !config.watchlists.length;
        const picked = hasCompanyPicks(state);
        if (response.snapshot === null && (response.revision === null || response.revision === 0) && !response.updatedAt
          && !store.archive(created) && !unread.size && !config.portfolios.length && (blank || picked)) {
          // Create only. Follow already supplied the watchlist, so only the empty portfolio is missing.
          const snapshot = this.starterSnapshot(runtime, picked ? "portfolio" : "full");
          try {
            const saved = await this.push(transport, snapshot, { baseRevision: 0 });
            response = { ...saved, snapshot };
          } catch (error) {
            if (error instanceof SyncRevisionConflictError) return "retry";
            throw error;
          }
          if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
        }
        await store.clearCreation();
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
      }

      // Even if we just pushed this revision, a partial sync must carry
      // forward its exact payload, never the older pull that preceded it.
      this.pulledContributors = response.snapshot?.contributors ?? {};
      this.cloudCopy = null;
      // A row that can be read again has yet to take what was applied without it.
      if (!this.unread.isWithin(unread)) this.appliedRevision = null;
      if (response.snapshot && this.shouldApplyPulledRevision(response.revision)) {
        // Follow can be awaiting a search upsert with no list yet when the starter upload replies.
        while (hasPendingTickerWrites(runtime.tickerRepository)) await settleTickerWrites(runtime.tickerRepository);
        if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
        const snapshot = !comparison?.["core.collections"]
          ? this.withoutReplacedSamples(runtime, response.snapshot) : response.snapshot;
        const contributors = runtime.getContributors();
        this.assertSnapshotCompatible(snapshot, contributors);
        const retryBaseline = (id: string) => this.refused.get(id)?.retryBaseline?.(snapshot.contributors[id]?.payload);

        // Preflight manual lots BEFORE either core.config or core.collections mutates state, disk, or config.
        const hasConfigContributor = contributors.some((entry) => entry.contributor.id === "core.config" && !!entry.contributor.apply);
        const hasCollectionsContributor = contributors.some((entry) => entry.contributor.id === "core.collections" && !!entry.contributor.apply);
        let manualLotPlan: ManualLotApplyPlan | undefined;
        let expected = runtime.getState();
        let publishedCollections = false;
        let runtimeAccountId: string | null | undefined;
        if (hasConfigContributor || hasCollectionsContributor) {
          const liveState = runtime.getState();
          expected = liveState;
          runtimeAccountId = runtime.getAccountId?.();
          const liveAccountId = this.liveAccountId(runtime);
          const savedMemos = this.loadMemos(runtime);
          const baselineConfig = retryBaseline("core.config") ?? comparison?.["core.config"] ?? null;
          const baselineCollections = comparison?.["core.collections"] ?? null;
          const configMemo = savedMemos["core.config"] ?? null;
          const collectionsMemo = savedMemos["core.collections"] ?? null;

          let validatedResolution: Record<string, ManualLotConflictChoice> | undefined;
          let rejectedStaleResolution = false;
          const pending = this.pendingResolution;
          if (pending) {
            this.pendingResolution = null;
            const liveRemoteDigest = computeManualLotRemoteDigest(snapshot);
            const liveLocalDigest = computeManualLotLocalInputDigest(liveState);
            const liveEvidenceDigest = computeManualLotEvidenceDigest(
              liveAccountId,
              baselineConfig,
              baselineCollections,
              collectionsMemo,
            );
            const exactMatch = pending.accountId === liveAccountId
              && pending.remoteRevision === response.revision
              && pending.remoteDigest === liveRemoteDigest
              && pending.localInputDigest === liveLocalDigest
              && pending.evidenceDigest === liveEvidenceDigest;
            if (exactMatch) {
              validatedResolution = pending.choices;
            } else {
              rejectedStaleResolution = true;
            }
          }

          const ownWriter = hasCollectionsContributor
            && snapshot.clientId === (this.clientId ?? savedClientId(runtime.baselineStore));
          const preflight = evaluateManualLotPreflight({
            snapshot,
            ownWriter,
            unread,
            revision: response.revision,
            state: liveState,
            baselineState: start.state,
            accountId: liveAccountId,
            baselineConfig,
            baselineCollections,
            configMemo,
            collectionsMemo,
            progress: runtime.baselineStore?.adoptionProgress,
            hasConfigContributor,
            hasCollectionsContributor,
            resolution: validatedResolution,
          });
          if (preflight.status === "conflict") {
            const existing = this.manualLotConflict;
            const sameConflict = !!existing
              && existing.accountId === preflight.conflict.accountId
              && existing.remoteRevision === preflight.conflict.remoteRevision
              && existing.remoteDigest === preflight.conflict.remoteDigest
              && existing.localInputDigest === preflight.conflict.localInputDigest
              && existing.evidenceDigest === preflight.conflict.evidenceDigest;
            // Rotate the write token on any input change, independently of Review later.
            const dismissed = existing?.dismissed === true && existing.accountId === preflight.conflict.accountId
              && this.deferredLots.size > 0
              && preflight.conflict.scopes.every(scope => this.deferredLots.get(scope.id) === reviewLots(scope));
            this.manualLotConflict = sameConflict
              ? existing
              : {
                ...preflight.conflict,
                id: `mlc_${++this.manualLotConflictSeq}`,
                dismissed,
                detectedAt: nowIso(),
              };
            if (rejectedStaleResolution) {
              this.lastResolutionOutcome = { ok: false, reason: "stale", conflict: this.manualLotConflict };
            }
            this.setStatus({
              phase: "conflict",
              transportId: transport.id,
              revision: this.newerRevision(response.revision),
              lastPullAt: response.updatedAt ?? nowIso(),
              error: null,
              conflictCount: this.manualLotConflict.scopes.length,
            });
            return { revision: response.revision, signature: null, blockedByConflict: true };
          }
          if (rejectedStaleResolution) {
            this.lastResolutionOutcome = { ok: false, reason: "stale", conflict: null };
          }
          this.clearManualLotConflict();
          manualLotPlan = preflight.plan;
        }

        // Advance the expected inputs only for this pull's own synchronous publications.
        // Cleanup calls isCurrent after each wait, including before transforming a newly added row.
        const checkPlan = () => {
          if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return false;
          if (!manualLotPlan) return true;
          const live = runtime.getState();
          // A tab can know the saved owner before its session has been checked.
          if (runtime.getAccountId?.() !== runtimeAccountId) throw new LotInputsChanged();
          if (publishedCollections) return true;
          if ((live.tickers !== expected.tickers || live.config !== expected.config)
            && computeManualLotLocalInputDigest(live) !== computeManualLotLocalInputDigest(expected)) {
            throw new LotInputsChanged();
          }
          return true;
        };
        for (const entry of contributors) {
          if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
          const contributorPayload = snapshot.contributors[entry.contributor.id];
          if (!contributorPayload || !entry.contributor.apply) continue;
          const core = entry.contributor.id === "core.config" || entry.contributor.id === "core.collections";
          if (core && manualLotPlan) {
            if (!checkPlan()) return null;
            if (hasPendingTickerWrites(runtime.tickerRepository)) throw new LotInputsChanged();
          }
          const attempt: SyncAttempt = { pulledPayload: contributorPayload.payload, unread };
          attempts.set(entry.contributor.id, attempt);
          await entry.contributor.apply(contributorPayload.payload, {
            attempt,
            snapshot,
            baselineState: start.state,
            baselinePayload: comparison?.[entry.contributor.id] ?? null,
            retryBaseline: retryBaseline(entry.contributor.id),
            state: runtime.getState(),
            getState: runtime.getState,
            isCurrent: core ? checkPlan
              : () => this.isCurrent(runtime, transport, generation, sessionIdentity),
            dispatch: (action) => {
              if (entry.contributor.id === "core.collections") publishedCollections = true;
              runtime.dispatch(action);
              if (core) expected = runtime.getState();
            },
            commitApplied: payload => {
              if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return;
              this.baseline = atRevision({ ...this.baseline, [entry.contributor.id]: payload }, response.revision);
              const baseline = workspaceHost().isWorkspaceCurrent
                ? withCollectionsFrom(this.baseline, runtime.baselineStore?.load()) : this.baseline;
              this.writeHistory(runtime, { baseline });
            },
            invalidateLastPush: () => {
              if (this.isCurrent(runtime, transport, generation, sessionIdentity)) this.lastSignature = null;
            },
            tickerRepository: runtime.tickerRepository,
            memo: this.memoFor(runtime, entry.contributor.id),
            manualLotPlan,
          });
          if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
        }
        // A legacy writer can reintroduce a receipted alias without changing
        // this device's normalized holdings. Compare against that actual pull.
        if (manualLotPlan?.hasIncomingAliasLots) this.lastSignature = null;
        const isWhole = ![...attempts.values()].some(entry => entry.retry);
        if (response.revision != null) this.appliedRevision = isWhole ? response.revision : null;
        // Whatever this copy left as it was, no older one of a sibling page's has a word on it.
        if (isWhole && this.baseline) this.baseline = atRevision(this.baseline, response.revision);
      } else if (!response.snapshot) {
        this.clearManualLotConflict();
      }

      if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
      this.unread = unread;
      this.mergedPulls += 1;
      this.setStatus({
        phase: response.snapshot ? "synced" : "idle",
        transportId: transport.id,
        revision: this.newerRevision(response.revision),
        lastPullAt: response.updatedAt ?? nowIso(),
        lastSyncAt: response.updatedAt ?? this.status.lastSyncAt,
        error: null,
      });
      const copy = {
        revision: response.snapshot ? response.revision : 0,
        signature: response.snapshot ? this.pulledSignature(runtime, transport, response.revision, response.snapshot) : null,
      };
      this.cloudCopy = this.appliedRevision === null ? null : { ...copy, session: sessionIdentity };
      return copy;
    } catch (error) {
      if (!this.isCurrent(runtime, transport, generation, sessionIdentity)) return null;
      if (error instanceof LotInputsChanged) {
        return { revision: null, signature: null, replan: true };
      }
      this.setStatus({
        phase: "error",
        transportId: transport.id,
        error: errorMessage(error),
      });
      return null;
    } finally {
      if (early && this.earlyPull?.response === early) this.dropEarlyPull();
    }
  }

  /** The early read as this sync's pull when it was made for it, or null to read now. */
  private takeEarlyPull(
    runtime: SyncRuntime,
    transport: SyncTransport,
    generation: number,
    sessionIdentity: object | null | undefined,
  ): Promise<SyncSnapshotResponse> | null {
    const early = this.earlyPull;
    if (!early) return null;
    if (early.runtime !== runtime || early.transport !== transport || early.generation !== generation
      || early.sessionIdentity !== sessionIdentity || Date.now() - early.startedAt > EARLY_PULL_MAX_AGE_MS) {
      this.dropEarlyPull();
      return null;
    }
    return early.response;
  }

  private dropEarlyPull(): void {
    if (!this.earlyPull) return;
    this.earlyPull = null;
    this.emit();
  }

  private assertSnapshotCompatible(
    snapshot: SyncSnapshot,
    contributors: RegisteredSyncContributor[],
  ): void {
    if (snapshot.appId !== "gloomberb") {
      throw new Error(`Unsupported sync snapshot app: ${String(snapshot.appId)}`);
    }
    if (snapshot.schemaVersion !== SYNC_SNAPSHOT_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported sync snapshot schema version ${String(snapshot.schemaVersion)}; expected ${SYNC_SNAPSHOT_SCHEMA_VERSION}`,
      );
    }
    for (const entry of contributors) {
      const payload = snapshot.contributors[entry.contributor.id];
      if (!payload || !entry.contributor.apply) continue;
      if (payload.schemaVersion !== entry.contributor.schemaVersion) {
        throw new Error(
          `Unsupported sync contributor schema for ${entry.contributor.id}: ${payload.schemaVersion}; expected ${entry.contributor.schemaVersion}`,
        );
      }
    }
  }

  private async assembleSnapshot(
    runtime: SyncRuntime, generation: number, sessionIdentity: object | null | undefined, attempts: Map<string, SyncAttempt>,
  ): Promise<SyncSnapshot | null> {
    const contributors = runtime.getContributors();
    const unread = this.unread.with(await UnreadRows.in(runtime.tickerRepository, () => runtime.getState().tickers.keys()));
    if (this.runtime !== runtime || this.generation !== generation || runtime.getSessionIdentity?.() !== sessionIdentity) return null;
    this.unread = unread;
    const createdAt = nowIso();
    // The snapshot replaces the stored one wholesale, so data owned by a
    // contributor this client does not run (disabled plugin, older build) is
    // carried over instead of being deleted for every other device.
    const payloads: SyncSnapshot["contributors"] = { ...this.pulledContributors };
    for (const entry of contributors) {
      if (this.runtime !== runtime || this.generation !== generation || runtime.getSessionIdentity?.() !== sessionIdentity) return null;
      let payload: unknown;
      try {
        const id = entry.contributor.id;
        const attempt = { ...attempts.get(id) ?? { pulledPayload: this.pulledContributors[id]?.payload }, unread };
        attempts.set(id, attempt);
        payload = await entry.contributor.collect({
          attempt,
          dispatch: runtime.dispatch,
          state: runtime.getState(),
          baselinePayload: this.loadBaseline(runtime)?.[entry.contributor.id] ?? null,
          memo: this.memoFor(runtime, entry.contributor.id),
          isLocalMarketData: runtime.isLocalMarketData,
        });
      } catch (error) {
        // Only a sync a reset already retired reads stored history here; what it collected is never pushed.
        if (error instanceof SyncHistoryUnavailableError) return null;
        throw error;
      }
      payloads[entry.contributor.id] = {
        schemaVersion: entry.contributor.schemaVersion,
        updatedAt: createdAt,
        payload,
      };
    }
    const snapshot = this.snapshotOf(runtime, payloads, createdAt);
    const marker = payloads[WATCHLIST_STARTER];
    if (marker?.schemaVersion === 1 && marker.payload === snapshot.clientId) delete payloads[WATCHLIST_STARTER];
    return snapshot;
  }

  /** Merge a peer's edits to the provisional starter, leaving out only unchanged sample rows. */
  private withoutReplacedSamples(runtime: SyncRuntime, snapshot: SyncSnapshot): SyncSnapshot {
    const marker = snapshot.contributors[WATCHLIST_STARTER];
    if (marker?.schemaVersion !== 1 || !hasCompanyPicks(runtime.getState())) return snapshot;
    const clientId = this.clientId ?? savedClientId(runtime.baselineStore);
    if (!clientId || marker.payload !== clientId) return snapshot;
    const collections = snapshot.contributors["core.collections"];
    const payload = collections?.payload;
    if (!collections || !isRecord(payload) || !Array.isArray(payload.tickers)) return snapshot;
    const samples = new Map(defaultWatchlistTickers(STOCK_WATCHLIST.id).map(row => [row.ticker, sanitizeTickerMetadata(row)]));
    // A peer may have made its own selection, or filed individual samples in a group.
    const members = payload.tickers.filter(row => isRecord(row) && typeof row.ticker === "string" && samples.has(row.ticker)
      && Array.isArray(row.watchlists) && row.watchlists.includes(STOCK_WATCHLIST.id));
    if (members.length < SEEDED_LIST_MIN_STARTERS) return snapshot;
    const list = Array.isArray(payload.watchlists) && payload.watchlists.find(row => isRecord(row) && row.id === STOCK_WATCHLIST.id);
    const grouped = new Set(normalizeWatchlistGroups(list?.groups)?.flatMap(group => group.symbols));
    const kept = payload.tickers.filter(row => {
      if (!isRecord(row) || typeof row.ticker !== "string" || !samples.has(row.ticker) || grouped.has(row.ticker)) return true;
      const { quote: _quote, ...metadata } = row;
      return !sameAsStored(metadata, samples.get(row.ticker));
    });
    return { ...snapshot, contributors: {
      ...snapshot.contributors,
      "core.collections": { ...collections, payload: { ...payload, tickers: kept } },
    } };
  }

  /** Only the lists. A pane opened while offline, including by a ticker link, stays exactly as it is. */
  private starterSnapshot(runtime: SyncRuntime, mode: "full" | "portfolio"): SyncSnapshot {
    const config = createDefaultConfig(runtime.getState().config.dataDir);
    const updatedAt = nowIso();
    if (mode === "portfolio") {
      return this.snapshotOf(runtime, {
        [coreConfigSyncContributor.id]: {
          schemaVersion: coreConfigSyncContributor.schemaVersion, updatedAt, payload: { portfolios: config.portfolios },
        },
      }, updatedAt);
    }
    const tickers = new Map(defaultWatchlistTickers(config.watchlists[0]!.id).map(metadata => [metadata.ticker, { metadata }]));
    const payload = collectCoreCollectionsPayload(config, tickers, new Map(), new Map(), {});
    const snapshot = this.snapshotOf(runtime, {
      [coreConfigSyncContributor.id]: {
        schemaVersion: coreConfigSyncContributor.schemaVersion, updatedAt,
        payload: { watchlists: payload.watchlists, portfolios: payload.portfolios },
      },
      [coreCollectionsSyncContributor.id]: { schemaVersion: coreCollectionsSyncContributor.schemaVersion, updatedAt, payload },
    }, updatedAt);
    snapshot.contributors[WATCHLIST_STARTER] = { schemaVersion: 1, updatedAt, payload: snapshot.clientId };
    return snapshot;
  }

  private snapshotOf(runtime: SyncRuntime, contributors: SyncSnapshot["contributors"], createdAt: string): SyncSnapshot {
    return {
      schemaVersion: SYNC_SNAPSHOT_SCHEMA_VERSION,
      appId: "gloomberb",
      clientId: this.clientId ??= resolveClientId("core.collections" in contributors ? runtime.baselineStore : undefined),
      createdAt,
      appVersion: VERSION,
      contributors,
    };
  }

  private loadBaseline(runtime: SyncRuntime): Record<string, unknown> | null {
    if (!this.baselineLoaded) {
      // History storage refused to write is newer than its stored copy. Marked loaded only once read: a refused
      // read is asked again, never taken for "never synced".
      this.baseline = this.unsaved?.baseline ?? runtime.baselineStore?.load() ?? null;
      this.baselineLoaded = true;
    }
    return this.baseline;
  }

  private readAccount(runtime: SyncRuntime): void {
    if (this.accountRead) return;
    this.accountId = this.unsaved?.accountId ?? runtime.baselineStore?.loadAccountId?.() ?? null;
    this.accountRead = true;
  }

  /** Reads this device's account, last pushed payloads and contributor memos; false while storage refuses a read. */
  private readMergeHistory(runtime: SyncRuntime): boolean {
    return this.historyReadable(() => {
      this.readAccount(runtime);
      this.loadBaseline(runtime);
      this.loadMemos(runtime);
    });
  }

  private historyReadable(read: () => void): boolean {
    try {
      read();
      return true;
    } catch (error) {
      // The store has already logged the refused read.
      if (error instanceof SyncHistoryUnavailableError) return false;
      throw error;
    }
  }

  /** Stores merge history, keeping what storage refuses until a later write succeeds; false while any is unsaved. */
  private writeHistory(runtime: SyncRuntime, history: UnsavedHistory): boolean {
    this.unsaved = { ...this.unsaved, ...history };
    return this.flushHistory(runtime);
  }

  private flushHistory(runtime: SyncRuntime): boolean {
    const unsaved = this.unsaved;
    if (!unsaved) return true;
    const store = runtime.baselineStore;
    // Rows storage had no room for are gone once the app closes: saved ahead of them, their history would say they were sold.
    const rowsSaved = !runtime.tickerRepository.hasUnsavedRows?.();
    try {
      // The owning account last, so a stored account never vouches for another account's payloads.
      const baseline = unsaved.baseline && (rowsSaved ? unsaved.baseline : withCollectionsFrom(unsaved.baseline, store?.load()));
      const memos = unsaved.memos && (rowsSaved ? unsaved.memos : withCollectionsFrom(unsaved.memos, store?.loadMemos?.()));
      if (baseline && memos && store?.saveWithMemos) store.saveWithMemos(baseline, memos);
      else {
        if (baseline) store?.save(baseline);
        if (memos) store?.saveMemos?.(memos);
      }
      if (unsaved.accountId !== undefined) store?.saveAccountId?.(unsaved.accountId);
    } catch (error) {
      // The store has already logged the refused write; the unsaved history stays to be written again.
      if (error instanceof SyncHistoryUnavailableError) return false;
      throw error;
    }
    this.unsaved = null;
    return true;
  }

  private scheduleObserve(runtime: SyncRuntime): void {
    if (this.observeTimer) clearTimeout(this.observeTimer);
    this.observeTimer = setTimeout(() => {
      this.observeTimer = null;
      if (this.runtime === runtime) this.observe(runtime);
    }, OBSERVE_DEBOUNCE_MS);
  }

  /** `config` is what this page shows of the values it can take from a later baseline than its own. */
  private browserBaseline(runtime: SyncRuntime, shared: Record<string, unknown> | null, config?: AppState["config"]) {
    if (!shared || shared === this.baseline) return this.baseline;
    // A sibling's commit says nothing about which values this page has
    // seen. Keep even an absent baseline unless the contributor opts in.
    const next = { ...this.baseline };
    for (const { contributor } of runtime.getContributors()) {
      if (contributor.browserBaseline && contributor.id in shared) {
        next[contributor.id] = contributor.browserBaseline(this.baseline?.[contributor.id], shared[contributor.id],
          baselineRevision(shared) > baselineRevision(this.baseline) ? config : undefined);
      }
    }
    return next;
  }

  /** A sibling can commit layout changes while this page waits for a response. */
  private browserCommitChanged(runtime: SyncRuntime, epoch: number): boolean {
    const store = runtime.baselineStore;
    if (!workspaceHost().isWorkspaceCurrent || !store || this.unsaved) return false;
    // Different unsaved tabs can rewrite the shared observation memo
    // indefinitely. Only a changed baseline invalidates a response.
    return epoch !== this.historyEpoch || !sameHistory(this.browserBaseline(runtime, store.load()), this.baseline);
  }

  private sharedBaseline(runtime: SyncRuntime): Record<string, unknown> | null {
    let shared: Record<string, unknown> | null = null;
    if (workspaceHost().isWorkspaceCurrent && !this.unsaved) this.historyReadable(() => { shared = runtime.baselineStore?.load() ?? null; });
    return shared;
  }

  /**
   * Leaves this browser's other pages the baseline of the copy merged here, where the stored one is of an older copy.
   * Its rows stay those of the page that stored it: a page that opens reads the rows as they were saved with them.
   */
  private shareBaseline(runtime: SyncRuntime, revision: number | null): void {
    const shared = revision != null && this.sharedBaseline(runtime);
    if (shared && baselineRevision(shared) < revision!) this.writeHistory(runtime, { baseline: withCollectionsFrom(this.baseline, shared) });
  }

  /** Browser tabs share the file and its history, but each has its own live edits.
   * Take the file changes before their comparison point, even when the storage
   * event is still queued. */
  private refreshBrowserHistory(runtime: SyncRuntime): void {
    const store = runtime.baselineStore;
    if (!store || this.unsaved) return;
    const current = runtime.getState().config;
    const latest = withExternalConfigChanges(current);
    if (latest !== current && runtime.getState().config === current) runtime.dispatch({ type: "SET_CONFIG", config: latest });
    const baseline = this.browserBaseline(runtime, store.load(), runtime.getState().config);
    // A sibling may have adopted a row this page has yet to see. Taking
    // its memo here would make our missing row look like a local sale.
    this.memos = withCollectionsFrom(store.loadMemos?.() ?? null, this.memos);
    if (!sameHistory(baseline, this.baseline)) {
      // Layouts another page committed replace the ones a sync merged with. The other values are the ones shown here either way.
      if (this.browserCommitChanged(runtime, this.historyEpoch)) this.historyEpoch += 1;
      this.baseline = baseline;
      this.appliedRevision = null;
      this.lastSignature = null;
    }
  }

  /** Lets contributors date local edits as they happen, whether or not the cloud is reachable. */
  private observe(runtime: SyncRuntime): void {
    if (runtime.workspaceStore) {
      const account = runtime.getAccountId?.();
      try {
        if (this.workspaceChange || !this.accountRead || (account !== undefined && account !== this.accountId) || runtime.workspaceStore.pending()) return;
      } catch {
        return;
      }
    }
    // Edits are dated against the history this device last pushed; while it cannot be read, they wait.
    if (!this.readMergeHistory(runtime)) return;
    const current = workspaceHost().isWorkspaceCurrent;
    if (current && (!current(runtime.getState().config) || !this.historyReadable(() => this.refreshBrowserHistory(runtime)))) return;
    const launch = !this.observedSinceStart;
    this.observedSinceStart = true;
    for (const entry of runtime.getContributors()) {
      if (!entry.contributor.observe) continue;
      try {
        entry.contributor.observe({
          state: runtime.getState(),
          baselinePayload: this.loadBaseline(runtime)?.[entry.contributor.id] ?? null,
          memo: this.memoFor(runtime, entry.contributor.id),
          launch,
        });
      } catch (error) {
        // A contributor that cannot date an edit leaves it undated, which only
        // makes it lose a conflict it might have won.
        logFailure("sync.controller", "Observe sync contributor edit failed")(error);
      }
    }
  }

  private memoFor(runtime: SyncRuntime, contributorId: string) {
    const generation = this.generation;
    const sessionIdentity = runtime.getSessionIdentity?.();
    return {
      get: () => this.loadMemos(runtime)[contributorId] ?? null,
      set: (value: unknown) => {
        if (this.runtime !== runtime || this.generation !== generation || runtime.getSessionIdentity?.() !== sessionIdentity) return;
        const memos = { ...this.loadMemos(runtime), [contributorId]: value };
        this.memos = memos;
        this.memoEpoch += 1;
        // A layout observation must leave a sibling's pending row saves intact on disk.
        const stored = contributorId !== "core.collections" && workspaceHost().isWorkspaceCurrent
          ? withCollectionsFrom(memos, runtime.baselineStore?.loadMemos?.()) : memos;
        if (!this.writeHistory(runtime, { memos: stored }) && contributorId === "core.collections") {
          throw new SyncHistoryUnavailableError();
        }
      },
    };
  }

  private loadMemos(runtime: SyncRuntime): Record<string, unknown> {
    if (!this.memosLoaded) {
      // Read once per reset, so a sync that has read them never reads storage again mid-merge.
      this.memos = this.unsaved?.memos ?? runtime.baselineStore?.loadMemos?.() ?? null;
      this.memosLoaded = true;
    }
    return this.memos ?? {};
  }

  private captureBaselineCommit(runtime: SyncRuntime, attempts: Map<string, SyncAttempt>): CapturedBaselineCommit {
    return {
      attempts,
      historyEpoch: this.historyEpoch,
      syncEpoch: this.syncEpoch,
      memoEpoch: this.memoEpoch,
      accountId: this.accountId ?? runtime.getAccountId?.() ?? null,
      prevBaseline: this.baseline ? { ...this.baseline } : null,
      sharedBaseline: this.sharedBaseline(runtime),
      memos: { ...(this.memos ?? {}) },
      contributors: runtime.getContributors(),
    };
  }

  private canCommitRetiredBaseline(
    runtime: SyncRuntime,
    sessionIdentity: object | null | undefined,
    commit: CapturedBaselineCommit,
  ): boolean {
    if (this.historyEpoch !== commit.historyEpoch || this.syncEpoch !== commit.syncEpoch || this.memoEpoch !== commit.memoEpoch) {
      return false;
    }
    if (this.inFlight !== null || this.workspaceChange !== null) return false;
    if (this.runtime !== null) {
      const liveAccount = this.accountId ?? this.runtime.getAccountId?.() ?? null;
      if (commit.accountId !== null && liveAccount !== null && liveAccount !== commit.accountId) return false;
      const runtimeAccount = this.runtime.getAccountId?.();
      if (runtimeAccount !== undefined && runtimeAccount !== null && runtimeAccount !== commit.accountId) {
        return false;
      }
      const liveSession = this.runtime.getSessionIdentity?.();
      if (liveSession !== undefined && liveSession !== null && liveSession !== sessionIdentity) return false;
      if (this.runtime !== runtime && (this.baselineLoaded || this.memosLoaded)) return false;
    }
    return true;
  }

  /** False when storage refused the write: the stored baseline is then older than this one. */
  private saveBaseline(
    runtime: SyncRuntime,
    snapshot: SyncSnapshot,
    commit: CapturedBaselineCommit,
    updateMemory: boolean,
    /** The cloud revision that holds `snapshot`: found to match, or made by pushing it. */
    revision: number | null,
    isPushed = false,
  ): boolean {
    const payloads = atRevision(Object.fromEntries(
      Object.entries(snapshot.contributors).map(([id, contributor]) => [id, contributor.payload]),
    ), revision);
    let memoUpdates: Record<string, unknown> | null = null;
    let stored: Record<string, unknown> | null | undefined;
    if (this.unread.size > 0 && !this.unsaved) this.historyReadable(() => { stored = runtime.baselineStore?.load(); });
    for (const entry of commit.contributors) {
      const id = entry.contributor.id;
      const retry = commit.attempts.get(id)?.retry;
      if (retry) {
        payloads[id] = retry.baselinePayload;
        continue;
      }
      if (!entry.contributor.commitBaseline || !(id in payloads)) continue;
      const committed = entry.contributor.commitBaseline(payloads[id], {
        previousBaselinePayload: commit.prevBaseline?.[id] ?? null,
        memo: commit.memos[id] ?? null,
        attempt: commit.attempts.get(id),
        storedBaselinePayload: stored?.[id],
        ...(isPushed ? {} : { matchedRevision: revision }),
      });
      if (!committed) continue;
      if (committed.baselinePayload !== undefined) payloads[id] = committed.baselinePayload;
      if (committed.memo !== undefined) {
        if (!memoUpdates) memoUpdates = {};
        memoUpdates[id] = committed.memo;
      }
    }
    const nextMemos = memoUpdates
      ? { ...(updateMemory ? (this.memos ?? commit.memos) : commit.memos), ...memoUpdates }
      : null;
    const siblingCommitted = updateMemory && this.browserCommitChanged(runtime, commit.historyEpoch);
    this.historyEpoch += 1;
    if (updateMemory) {
      this.baseline = payloads;
      this.baselineLoaded = true;
      this.refused.clear();
      if (nextMemos) {
        this.memos = nextMemos;
        this.memosLoaded = true;
      }
    }
    // The server accepted this page's values. Keep its comparison point,
    // but leave the sibling's newer layout history and memo in storage.
    if (siblingCommitted) {
      this.refreshBrowserHistory(runtime);
      return true;
    }
    // An answer can come after another page has stored the baseline of a later copy, which stays but for this page's rows.
    const shared = updateMemory && revision != null ? this.sharedBaseline(runtime) : null;
    const isLate = baselineRevision(shared) > Math.max(revision ?? 0, baselineRevision(commit.sharedBaseline));
    const isSaved = this.writeHistory(runtime, {
      baseline: isLate ? withCollectionsFrom(shared, payloads) : payloads, ...(nextMemos ? { memos: nextMemos } : {}),
    });
    if (isLate && isSaved) this.refreshBrowserHistory(runtime);
    return isSaved;
  }

  private isCurrent(runtime: SyncRuntime, transport: SyncTransport, generation: number, sessionIdentity: object | null | undefined): boolean {
    return this.generation === generation && this.runtime === runtime && runtime.getTransport()?.transport === transport
      && runtime.getSessionIdentity?.() === sessionIdentity
      && workspaceHost().isWorkspaceCurrent?.(runtime.getState().config) !== false;
  }

  private pulledSignature(runtime: SyncRuntime, transport: SyncTransport, revision: number | null, snapshot: SyncSnapshot): string {
    const kept = this.cloudSignature;
    if (revision != null && kept && kept.transportId === transport.id && kept.revision === revision
      && kept.clientId === snapshot.clientId && kept.createdAt === snapshot.createdAt) {
      return kept.signature;
    }
    const signature = snapshotSignature(snapshot, runtime.getContributors());
    this.cloudSignature = revision == null
      ? null
      : { transportId: transport.id, revision, clientId: snapshot.clientId, createdAt: snapshot.createdAt, signature };
    return signature;
  }

  private shouldApplyPulledRevision(revision: number | null): boolean {
    return revision == null || this.appliedRevision == null || revision > this.appliedRevision;
  }

  private newerRevision(revision: number | null): number | null {
    if (revision == null) return this.status.revision;
    if (this.status.revision == null || revision > this.status.revision) return revision;
    return this.status.revision;
  }

  private resetOperations(keepRequest = false): void {
    this.generation += 1;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    if (this.observeTimer) clearTimeout(this.observeTimer);
    this.observeTimer = null;
    this.observedSinceStart = false;
    this.memos = null;
    this.memosLoaded = false;
    if (!keepRequest) {
      this.inFlight = null;
      this.syncQueued = false;
    }
    this.dropEarlyPull();
    this.lastSignature = null;
    this.cloudCopy = null;
    this.unread = UnreadRows.none;
    this.baselineSignature = null;
    this.checkWrites.reset();
    this.cloudSignature = null;
    this.appliedRevision = null;
    this.baseline = null;
    this.baselineLoaded = false;
    this.refused.clear();
    this.pulledContributors = {};
    this.clearManualLotConflict();
    this.pendingResolution = null;
    this.lastResolutionOutcome = null;
  }

  private updateAvailability(): void {
    const transport = this.runtime?.getTransport() ?? null;
    if (!transport) {
      this.setStatus({ phase: "disabled", transportId: null, error: null });
      return;
    }
    if (!transport.transport.isAvailable()) {
      this.setStatus({ phase: "disabled", transportId: transport.transport.id, error: null });
      return;
    }
    if (
      this.status.transportId === transport.transport.id &&
      this.status.phase !== "disabled" &&
      this.status.phase !== "idle"
    ) {
      return;
    }
    this.setStatus({
      phase: "idle",
      transportId: transport.transport.id,
      error: null,
    });
  }

  private setStatus(patch: Partial<CloudSyncStatus>): void {
    const next: CloudSyncStatus = { ...this.status, ...patch };
    if (next.phase !== "conflict") delete next.conflictCount;
    this.status = next;
    this.emit();
  }

  private emit(): void {
    this.listeners.notify();
  }
}

export const cloudSyncController = new CloudSyncController();
