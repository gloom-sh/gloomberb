import { brokerRateLimitBackoffMs, isBrokerRateLimitedError } from "./rate-limit";

const DEFAULT_MAX_AUTO_RETRIES = 6;
/** Cushion past the server's Retry-After so clock skew does not re-hit the cooldown. */
const DEFAULT_RETRY_BUFFER_MS = 500;
const DEFAULT_JITTER_MAX_MS = 1_000;

export interface BrokerSyncCoordinatorDeps {
  sessionSignal?: AbortSignal;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  jitterMs?: () => number;
  maxAutoRetries?: number;
  retryBufferMs?: number;
}

export interface BrokerSyncRunOptions {
  signal?: AbortSignal;
  /** Runs when an automatic backed-off retry fires after a rate-limited failure. */
  autoRetry?: () => Promise<unknown>;
  /** Checked before scheduling or firing an automatic retry (e.g. profile still enabled). */
  canRetry?: () => boolean;
  /** Called right after an automatic retry is scheduled for a rate-limited sync. */
  onRateLimitScheduled?: (delayMs: number, error: unknown) => void;
}

interface QueuedCaller {
  execute: () => Promise<unknown>;
  options: BrokerSyncRunOptions;
}

interface QueuedSync {
  callers: QueuedCaller[];
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

function cancelledError(): Error {
  return new Error("Broker import was cancelled.");
}

function awaitWithSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Coordinates broker portfolio syncs per profile: keeps at most one sync in
 * flight for each `instanceId`, queues one trailing fresh sync whenever a sync
 * is requested mid-flight (coalescing further requests into that single
 * trailing run so fills or account edits never inherit a stale in-flight
 * snapshot), and automatically schedules a single backed-off retry when a sync
 * fails with `rate_limited`, recovering once the broker answers.
 */
export class BrokerSyncCoordinator {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly queued = new Map<string, QueuedSync>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attempts = new Map<string, number>();
  private readonly scheduleTimer: typeof setTimeout;
  private readonly cancelTimer: typeof clearTimeout;
  private readonly jitterMs: () => number;
  private readonly maxAutoRetries: number;
  private readonly retryBufferMs: number;
  private readonly sessionSignal?: AbortSignal;
  private readonly endSession = () => this.dispose();
  private disposed = false;

  constructor(deps: BrokerSyncCoordinatorDeps = {}) {
    this.scheduleTimer = deps.setTimeout ?? setTimeout;
    this.cancelTimer = deps.clearTimeout ?? clearTimeout;
    this.jitterMs = deps.jitterMs ?? (() => Math.floor(Math.random() * DEFAULT_JITTER_MAX_MS));
    this.maxAutoRetries = deps.maxAutoRetries ?? DEFAULT_MAX_AUTO_RETRIES;
    this.retryBufferMs = deps.retryBufferMs ?? DEFAULT_RETRY_BUFFER_MS;
    this.sessionSignal = deps.sessionSignal;
    if (this.sessionSignal?.aborted) this.dispose();
    else this.sessionSignal?.addEventListener("abort", this.endSession, { once: true });
  }

  isInFlight(instanceId: string): boolean {
    return this.inFlight.has(instanceId);
  }

  hasScheduledRetry(instanceId: string): boolean {
    return this.timers.has(instanceId);
  }

  /** Cancels any pending automatic retry for `instanceId`. */
  cancelRetry(instanceId: string): void {
    const timer = this.timers.get(instanceId);
    if (timer !== undefined) {
      this.cancelTimer(timer);
      this.timers.delete(instanceId);
    }
    this.attempts.delete(instanceId);
  }

  /** Stops all pending automatic retries and queued follow-ups (e.g. on unmount). */
  dispose(): void {
    this.disposed = true;
    this.sessionSignal?.removeEventListener("abort", this.endSession);
    for (const timer of this.timers.values()) this.cancelTimer(timer);
    this.timers.clear();
    this.attempts.clear();
    for (const pending of this.queued.values()) {
      pending.callers.length = 0;
      pending.reject(cancelledError());
    }
    this.queued.clear();
  }

  run<T>(
    instanceId: string,
    execute: () => Promise<T>,
    options: BrokerSyncRunOptions = {},
  ): Promise<T> {
    if (this.disposed || options.signal?.aborted) return Promise.reject(cancelledError());
    if (this.inFlight.has(instanceId)) {
      // Never join an in-flight sync: it may hold a pre-fill or pre-edit snapshot.
      // Queue one trailing fresh sync and coalesce further requests into it.
      this.cancelRetry(instanceId);
      let pending = this.queued.get(instanceId);
      if (!pending) {
        let resolve!: (value: unknown) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        promise.catch(() => {});
        pending = { callers: [], promise, resolve, reject };
        this.queued.set(instanceId, pending);
      }
      const caller: QueuedCaller = { execute, options };
      pending.callers.push(caller);
      if (options.signal) {
        const queuedEntry = pending;
        const onAbort = () => {
          const index = queuedEntry.callers.indexOf(caller);
          if (index !== -1) queuedEntry.callers.splice(index, 1);
          if (queuedEntry.callers.length === 0 && this.queued.get(instanceId) === queuedEntry) {
            this.queued.delete(instanceId);
          }
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        const cleanup = () => { options.signal?.removeEventListener("abort", onAbort); };
        void queuedEntry.promise.then(cleanup, cleanup);
      }
      return awaitWithSignal(pending.promise as Promise<T>, options.signal);
    }

    return awaitWithSignal(this.start(instanceId, execute, options), options.signal);
  }

  private start<T>(
    instanceId: string,
    execute: () => Promise<T>,
    options: BrokerSyncRunOptions,
  ): Promise<T> {
    // Starting a sync now replaces any pending retry timer for this profile.
    const pendingTimer = this.timers.get(instanceId);
    if (pendingTimer !== undefined) {
      this.cancelTimer(pendingTimer);
      this.timers.delete(instanceId);
    }

    let started: Promise<T>;
    try {
      started = Promise.resolve(execute());
    } catch (error) {
      started = Promise.reject(error);
    }
    const work: Promise<T> = started.then(
      (result) => {
        if (this.inFlight.get(instanceId) === work) this.inFlight.delete(instanceId);
        if (!this.drainQueued(instanceId)) {
          this.cancelRetry(instanceId);
        }
        return result;
      },
      (error: unknown) => {
        if (this.inFlight.get(instanceId) === work) this.inFlight.delete(instanceId);
        if (!this.drainQueued(instanceId)) {
          this.handleFailure(instanceId, error, options);
        }
        throw error;
      },
    );
    // Avoid unhandled rejection warnings when a caller's AbortSignal rejects first.
    work.catch(() => {});
    this.inFlight.set(instanceId, work);
    return work;
  }

  private drainQueued(instanceId: string): boolean {
    const next = this.queued.get(instanceId);
    if (!next) return false;
    this.queued.delete(instanceId);
    if (this.disposed) {
      next.callers.length = 0;
      next.reject(cancelledError());
      return true;
    }
    const chosen = next.callers[next.callers.length - 1];
    if (!chosen) return false;
    this.start(instanceId, chosen.execute, chosen.options).then(next.resolve, next.reject);
    return true;
  }

  private handleFailure(instanceId: string, error: unknown, options: BrokerSyncRunOptions): void {
    if (this.disposed || options.signal?.aborted || !isBrokerRateLimitedError(error)) {
      this.cancelRetry(instanceId);
      return;
    }
    if (!options.autoRetry || (options.canRetry && !options.canRetry())) {
      this.cancelRetry(instanceId);
      return;
    }
    const attempt = (this.attempts.get(instanceId) ?? 0) + 1;
    if (attempt > this.maxAutoRetries) {
      this.cancelRetry(instanceId);
      return;
    }
    this.attempts.set(instanceId, attempt);
    const delayMs = brokerRateLimitBackoffMs(attempt, error) + this.retryBufferMs + Math.max(0, this.jitterMs());
    const existingTimer = this.timers.get(instanceId);
    if (existingTimer !== undefined) this.cancelTimer(existingTimer);
    const timer = this.scheduleTimer(() => {
      if (this.timers.get(instanceId) === timer) this.timers.delete(instanceId);
      if (this.disposed || this.inFlight.has(instanceId)) return;
      if (options.canRetry && !options.canRetry()) {
        this.attempts.delete(instanceId);
        return;
      }
      void this.run(instanceId, options.autoRetry!, {
        autoRetry: options.autoRetry,
        canRetry: options.canRetry,
        onRateLimitScheduled: options.onRateLimitScheduled,
      }).catch(() => {});
    }, delayMs);
    this.timers.set(instanceId, timer);
    options.onRateLimitScheduled?.(delayMs, error);
  }
}
