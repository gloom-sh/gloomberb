import type { Dispatch } from "react";
import type { AppAction, AppState } from "../core/state/app/state";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import type { LocalMarketDataLookup } from "./local-only";
import type { ManualLotApplyPlan } from "./manual-lot-conflicts";
import type { UnreadRows } from "./unread-rows";

export const SYNC_SNAPSHOT_SCHEMA_VERSION = 1;

interface SyncContributorPayload {
  schemaVersion: number;
  updatedAt: string;
  payload: unknown;
}

export interface SyncSnapshot {
  schemaVersion: typeof SYNC_SNAPSHOT_SCHEMA_VERSION;
  appId: "gloomberb";
  clientId: string;
  createdAt: string;
  appVersion?: string;
  contributors: Record<string, SyncContributorPayload>;
}

/**
 * What this device remembers about its own copy of one contributor's data between syncs, kept across
 * launches: when it last edited it, or which cloud copy it took.
 */
interface SyncContributorMemo {
  get(): unknown;
  set(value: unknown): void;
}

/** Shared by apply and collect for one contributor on one pass only. */
export interface SyncAttempt {
  pulledPayload: unknown;
  /** A part of this contributor could not be saved. Retry even at the same revision. */
  retry?: {
    message: string;
    /** Confirmed fields with the unsaved workspace held at its prior baseline. */
    baselinePayload?: unknown;
  };
  savedConfig?: AppState["config"];
  unread?: UnreadRows;
  /** Set once this pull is merged: what the next one, `pulled`, is compared with if the push that follows is refused. */
  retryBaseline?(pulled: unknown): unknown;
}

interface SyncCollectContext {
  attempt?: SyncAttempt;
  dispatch?: Dispatch<AppAction>;
  state: AppState;
  /** Sources whose quotes and bars never leave this device (`BrokerAdapter.localMarketData`); none when absent. */
  isLocalMarketData?: LocalMarketDataLookup;
  /** The payload this device last pushed for this contributor, or null when it never synced. */
  baselinePayload?: unknown;
  memo?: SyncContributorMemo;
}

interface SyncObserveContext {
  state: AppState;
  baselinePayload: unknown;
  memo: SyncContributorMemo;
  /** True for the first look after the app started: a change seen then was made while it was closed. */
  launch: boolean;
}

interface SyncApplyContext {
  attempt?: SyncAttempt;
  snapshot: SyncSnapshot;
  baselineState: AppState;
  /** The payload this device last pushed for this contributor, or null when it never synced. */
  baselinePayload: unknown;
  /** What the pull before this one left to compare with (`SyncAttempt.retryBaseline`), where its push was refused. */
  retryBaseline?: unknown;
  state: AppState;
  getState: () => AppState;
  isCurrent: () => boolean;
  /** Advance the ordinary baseline for values taken from this pull, even if a subsequent push fails. */
  commitApplied?(payload: unknown): void;
  /** A merge repaired missing cloud data. Compare the next snapshot with the pull even if we pushed it before. */
  invalidateLastPush?(): void;
  dispatch: Dispatch<AppAction>;
  tickerRepository: AppTickerRepositoryPort;
  memo?: SyncContributorMemo;
  /** Scoped manual-lot merge/resolution plan computed by controller preflight before applying contributors. */
  manualLotPlan?: ManualLotApplyPlan;
}

interface SyncCommitBaselineContext {
  /** The payload previously stored as this contributor's sync baseline, or null before the first save. */
  previousBaselinePayload: unknown;
  /** This contributor's device-local memo at the time the pushed snapshot was assembled, or null if absent. */
  memo: unknown;
  attempt?: SyncAttempt;
  /** The baseline in storage, which another tab or program on this profile may have saved since this one read it. */
  storedBaselinePayload?: unknown;
  /** The cloud revision `payload` was found to match; absent when the cloud has just accepted it. */
  matchedRevision?: number | null;
}

interface SyncCommitBaselineResult {
  /** Replacement baseline payload to store locally (never sent over the wire), or undefined to store `payload` as-is. */
  baselinePayload?: unknown;
  /** Replacement contributor memo value to store alongside the baseline, or undefined to leave the memo unchanged. */
  memo?: unknown;
}

export interface SyncContributor {
  id: string;
  schemaVersion: number;
  /** Which parts of another browser page's baseline this page can adopt. `config` is what it shows, where that baseline is the later one. */
  browserBaseline?(local: unknown, shared: unknown, config?: AppState["config"]): unknown;
  /**
   * `payload` as two copies of it are compared: lists in no order of the user's sorted, and without what is never
   * worth a write of its own. What is sent and saved stays as `collect` gave it.
   */
  compared?(payload: unknown): unknown;
  /**
   * `payload` without what changes by itself while the app runs, such as when an alert was last checked. Copies
   * that differ only there hold the same edits, and are written now and then instead of at every change. `beside` is
   * the copy it is compared with.
   */
  edits?(payload: unknown, beside: unknown): unknown;
  /**
   * The cloud's copy `payload`, already merged here, with what this device may add to it at once and by itself:
   * for the last write of an app that is closing (`CloudSyncController.flush`).
   */
  flush?(payload: unknown, context: Pick<SyncCollectContext, "state" | "baselinePayload">): unknown;
  collect(context: SyncCollectContext): unknown | Promise<unknown>;
  apply?(payload: unknown, context: SyncApplyContext): void | Promise<void>;
  /**
   * Called before every sync attempt and shortly after local changes, online or not, so an edit can be
   * dated when it happens rather than when the network is next reachable.
   */
  observe?(context: SyncObserveContext): void;
  /**
   * Called when `payload` is accepted and saved as this device's new sync baseline, allowing the
   * contributor to attach device-local provenance to the saved baseline payload and/or update its memo.
   */
  commitBaseline?(payload: unknown, context: SyncCommitBaselineContext): SyncCommitBaselineResult | void;
}

export interface SyncSnapshotResponse {
  snapshot: SyncSnapshot | null;
  revision: number | null;
  updatedAt: string | null;
  settings?: SyncSettings;
}

interface SyncPushResult {
  revision: number;
  updatedAt: string;
  settings?: SyncSettings;
}

export interface SyncTransport {
  id: string;
  isAvailable(): boolean;
  pullSnapshot(): Promise<SyncSnapshotResponse>;
  /**
   * `baseRevision` is the stored revision the snapshot was merged with (0 when there was none). `keepalive` asks
   * for a request that outlives the page it is sent from.
   */
  pushSnapshot(snapshot: SyncSnapshot, options?: { baseRevision?: number | null; keepalive?: boolean }): Promise<SyncPushResult>;
}

/** Another device wrote since this one pulled; its push would have replaced that write. */
export class SyncRevisionConflictError extends Error {
  constructor(message = "The synced copy changed since it was pulled.") {
    super(message);
    this.name = "SyncRevisionConflictError";
  }
}

/** This device's merge history could not be read or written. */
export class SyncHistoryUnavailableError extends Error {
  constructor(message = "This device's sync history could not be stored or read.") {
    super(message);
    this.name = "SyncHistoryUnavailableError";
  }
}

export interface SyncSettings {
  syncEnabled: boolean;
  weeklyRoundupEnabled: boolean;
  positionAlertsEnabled: boolean;
  selectedSharedPortfolioId?: string | null;
  lastSyncAt?: string | null;
  lastRoundupEmailAt?: string | null;
}

/** Durable record of the payloads this device last pushed to the cloud. */
export interface SyncBaselineStore {
  /** Stable writer identity for hosts without browser storage. */
  loadClientId?(): string | null;
  saveClientId?(id: string): void;
  /** Account that owns this merge history; absent on stores written before account tracking. */
  loadAccountId?(): string | null;
  saveAccountId?(accountId: string): void;
  load(): Record<string, unknown> | null;
  save(payloads: Record<string, unknown>): void;
  /** Both in one write: memos describe one baseline, and beside another they say nothing. */
  saveWithMemos?(payloads: Record<string, unknown>, memos: Record<string, unknown>): void;
  /** Contributor memos by contributor id; see `SyncContributorMemo`. */
  loadMemos?(): Record<string, unknown> | null;
  saveMemos?(memos: Record<string, unknown>): void;
  /** Resolves once the memos are on disk, where a save may be held back a moment. */
  flushMemos?(): void | Promise<void>;
  /** A small cursor so acknowledging a row does not rewrite the entire collections memo. */
  adoptionProgress?: {
    load(batch: string): number;
    save(batch: string, count: number): void | Promise<void>;
    discard?(batch: string): void;
  };
}

export interface RegisteredSyncContributor {
  pluginId: string;
  contributor: SyncContributor;
}

export interface RegisteredSyncTransport {
  pluginId: string;
  transport: SyncTransport;
}
