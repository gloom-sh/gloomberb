import { brokerRateLimitBackoffMs, isBrokerRateLimitedError } from "./rate-limit";

const DEFAULT_MAX_AUTO_RETRIES = 6;
/** Cushion past the server's Retry-After so clock skew does not re-hit the cooldown. */
const DEFAULT_RETRY_BUFFER_MS = 500;
const DEFAULT_JITTER_MAX_MS = 1_000;

export interface BrokerSyncCoordinatorDeps {
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  jitterMs?: () => number;
  maxAutoRetries?: number;
  retryBufferMs?: number;
}

export interface BrokerSyncRunOptions {
  signal?: AbortSignal;
  /** Fingerprint of the sync's inputs (e.g. profile config and excluded accounts); a change queues a fresh sync behind any in-flight run. */
  inputKey?: string;
  /** Reads the current live input fingerprint when a scheduled auto-retry begins. */
  getInputKey?: () => string;
  /** Runs when an automatic backed-off retry fires after a rate-limited failure. */
  autoRetry?: () => Promise<unknown>;
  /** Checked before scheduling or firing an automatic retry (e.g. profile still enabled). */
  canRetry?: () => boolean;
  /** Called right after an automatic retry is scheduled for a rate-limited sync. */
  onRateLimitScheduled?: (delayMs: number, error: unknown) => void;
}

interface InFlightSync {
  promise: Promise<unknown>;
  inputKey: string | undefined;
}

interface QueuedSync {
  execute: () => Promise<unknown>;
  options: BrokerSyncRunOptions;
  inputKey: string | undefined;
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
 * flight for each `instanceId`, queues a fresh follow-up sync when inputs
 * change mid-flight (such as saving updated account exclusions), and
 * automatically schedules a single backed-off retry when a sync fails with
 * `rate_limited`, recovering once the broker answers.
 */
export class BrokerSyncCoordinator {
  private readonly inFlight = new Map<string, InFlightSync>();
  private readonly queued = new Map<string, QueuedSync>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attempts = new Map<string, number>();
  private readonly scheduleTimer: typeof setTimeout;
  private readonly cancelTimer: typeof clearTimeout;
  private readonly jitterMs: () => number;
  private readonly maxAutoRetries: number;
  private readonly retryBufferMs: number;
  private disposed = false;

  constructor(deps: BrokerSyncCoordinatorDeps = {}) {
    this.scheduleTimer = deps.setTimeout ?? setTimeout;
    this.cancelTimer = deps.clearTimeout ?? clearTimeout;
    this.jitterMs = deps.jitterMs ?? (() => Math.floor(Math.random() * DEFAULT_JITTER_MAX_MS));
    this.maxAutoRetries = deps.maxAutoRetries ?? DEFAULT_MAX_AUTO_RETRIES;
    this.retryBufferMs = deps.retryBufferMs ?? DEFAULT_RETRY_BUFFER_MS;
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
    for (const timer of this.timers.values()) this.cancelTimer(timer);
    this.timers.clear();
    this.attempts.clear();
    for (const pending of this.queued.values()) pending.reject(cancelledError());
    this.queued.clear();
  }

  run<T>(
    instanceId: string,
    execute: () => Promise<T>,
    options: BrokerSyncRunOptions = {},
  ): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(cancelledError());
    const active = this.inFlight.get(instanceId);
    if (active) {
      const pending = this.queued.get(instanceId);
      if (!pending && options.inputKey === active.inputKey) {
        return awaitWithSignal(active.promise as Promise<T>, options.signal);
      }
      if (pending && options.inputKey === pending.inputKey) {
        return awaitWithSignal(pending.promise as Promise<T>, options.signal);
      }
      // Inputs changed while a sync is in flight: keep one sync in flight and queue a fresh follow-up.
      this.cancelRetry(instanceId);
      if (pending) {
        pending.execute = execute;
        pending.options = options;
        pending.inputKey = options.inputKey;
        return awaitWithSignal(pending.promise as Promise<T>, options.signal);
      }
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => {});
      this.queued.set(instanceId, {
        execute,
        options,
        inputKey: options.inputKey,
        promise,
        resolve,
        reject,
      });
      return awaitWithSignal(promise as Promise<T>, options.signal);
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
    const entry: InFlightSync = {
      promise: Promise.resolve(undefined),
      inputKey: options.inputKey,
    };
    const work = started.then(
      (result) => {
        if (this.inFlight.get(instanceId) === entry) this.inFlight.delete(instanceId);
        if (!this.drainQueued(instanceId)) {
          this.cancelRetry(instanceId);
        }
        return result;
      },
      (error: unknown) => {
        if (this.inFlight.get(instanceId) === entry) this.inFlight.delete(instanceId);
        if (!this.drainQueued(instanceId)) {
          this.handleFailure(instanceId, error, options);
        }
        throw error;
      },
    );
    entry.promise = work;
    // Avoid unhandled rejection warnings when a caller's AbortSignal rejects first.
    work.catch(() => {});
    this.inFlight.set(instanceId, entry);
    return work;
  }

  private drainQueued(instanceId: string): boolean {
    const next = this.queued.get(instanceId);
    if (!next) return false;
    this.queued.delete(instanceId);
    if (this.disposed) {
      next.reject(cancelledError());
      return true;
    }
    this.start(instanceId, next.execute, next.options).then(next.resolve, next.reject);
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
        inputKey: options.getInputKey?.() ?? options.inputKey,
        getInputKey: options.getInputKey,
        autoRetry: options.autoRetry,
        canRetry: options.canRetry,
        onRateLimitScheduled: options.onRateLimitScheduled,
      }).catch(() => {});
    }, delayMs);
    this.timers.set(instanceId, timer);
    options.onRateLimitScheduled?.(delayMs, error);
  }
}
