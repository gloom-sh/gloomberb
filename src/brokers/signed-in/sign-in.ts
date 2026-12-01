/**
 * Connecting a signed-in broker: Gloom Cloud hands out a link, the user opens
 * it and signs in to the broker there. The link goes on only in a browser
 * signed in to Gloom as this account, so a link someone else started cannot
 * attach their brokerage to it. The connection itself lives in the Cloud
 * account, shared by every device and by the user's agents.
 *
 * A broker that sends the browser back to the device only (`loopback`) comes
 * back to a listener this app opens for the sign-in, or, when the browser is
 * on another computer, to the address the user pastes; the app hands that
 * answer to Cloud, which finishes the sign-in.
 */
import { t, tf } from "../../i18n";
import { logFailure } from "../../utils/log-failure";
import { ApiRequestError } from "../../api-client/errors";
import {
  completeSignedInBrokerConnect,
  fetchSignedInBrokerConnection,
  startSignedInBrokerConnect,
  type SignedInBroker,
  type SignedInBrokerConnection,
} from "./client";
import {
  closeLoopbackListener,
  getBrokerLoopbackHost,
  parseSignInAddress,
  type BrokerLoopbackHost,
  type BrokerSignInAnswer,
} from "./loopback";

/**
 * "signed-out": Gloom refused the session, so the dialog host signs in again.
 * "finishing": the broker's answer is in and Gloom Cloud is finishing.
 */
type BrokerSignInPhase = "starting" | "waiting" | "finishing" | "connected" | "signed-out" | "error";

export interface BrokerSignInSnapshot {
  phase: BrokerSignInPhase;
  connectUrl: string | null;
  /** Only from a Cloud that still asks the browser for a code; none otherwise. */
  code: string | null;
  /** A transient poll failure while waiting, or why starting failed. */
  error: string | null;
  /** Whether the address the browser ended on can be pasted: a broker that comes back to the device, while waiting. */
  paste: boolean;
}

/** What a read of the account's connection tells the flow. */
export type BrokerConnectionRead = Pick<SignedInBrokerConnection, "status"> & { connectedAt?: string | null };

export interface BrokerSignInOptions {
  /**
   * Sign in again although the broker is connected, to start a new sign-in
   * before the broker ends the old one. Without it a connected broker is done
   * at once, as when a device adds a connection the account already holds.
   */
  renew?: boolean;
}

export interface BrokerSignInIo {
  start(
    brokerId: string,
    write: boolean,
    loopbackPort?: number,
  ): Promise<{ connectUrl: string; code?: string | null; expiresAt: string; state?: string }>;
  fetchConnection(brokerId: string): Promise<BrokerConnectionRead>;
  /** Hands Cloud the answer that came back to the device; resolves once it is connected. */
  complete(brokerId: string, answer: BrokerSignInAnswer): Promise<BrokerConnectionRead>;
  /** Where a listener for a broker that comes back to the device runs; null where none can. */
  loopback(): BrokerLoopbackHost | null;
  now(): number;
  delay(ms: number): Promise<void>;
}

const POLL_INTERVAL_MS = 2_000;
const RETRY_MAX_MS = 30_000;
/** Used when the expiry is missing or unreadable, so polling can never run forever. */
const DEFAULT_LINK_TTL_MS = 15 * 60_000;

const defaultIo: BrokerSignInIo = {
  start: (brokerId, write, loopbackPort) => startSignedInBrokerConnect(brokerId, write, loopbackPort),
  fetchConnection: (brokerId) => fetchSignedInBrokerConnection(brokerId),
  complete: (brokerId, answer) => completeSignedInBrokerConnect(brokerId, answer),
  loopback: () => getBrokerLoopbackHost(),
  now: () => Date.now(),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Tries at handing Cloud an answer it never replied to, before giving up. */
const COMPLETE_TRIES = 3;

/** What the app says when Cloud could not finish a sign-in that came back to the device. */
function describeFinishError(error: unknown, broker: SignedInBroker): string {
  const code = error instanceof ApiRequestError ? error.code : undefined;
  if (code === "sign_in_refused") return tf("The {broker} sign-in was cancelled. Press r to start again.", { broker: broker.name });
  if (code === "authorization_expired") return t("This sign-in expired. Press r for a new link.");
  return tf("{broker} could not finish the sign-in. Press r to try again.", { broker: broker.name });
}

function describeStartError(error: unknown, broker: SignedInBroker): string {
  if (error instanceof ApiRequestError && error.status === 404) return `${broker.name} is not available right now.`;
  return "Can't reach Gloom. Retrying...";
}

/**
 * When a link stops working. An expiry this device's clock already sees as
 * past (the clock runs fast) counts as missing, or every link would expire
 * the moment it arrived.
 */
function linkDeadline(expiresAt: string, now: number): number {
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed > now ? parsed : now + DEFAULT_LINK_TTL_MS;
}

function stamp(value: string | null | undefined): number | null {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Whether `now` shows a sign-in made after `before` was read. Renewing a
 * connection takes more than connected: a broker that was connected when the
 * flow began stays connected while the user signs in again, until Gloom stamps
 * the new sign-in. Both reads are Gloom's, so a device clock that runs fast or
 * slow cannot matter.
 */
function signedInSince(before: BrokerConnectionRead, now: BrokerConnectionRead): boolean {
  if (now.status !== "connected") return false;
  if (before.status !== "connected") return true;
  const at = stamp(now.connectedAt);
  const was = stamp(before.connectedAt);
  return at !== null && (was === null || at > was);
}

export class BrokerSignInController {
  private readonly io: BrokerSignInIo;
  private readonly listeners = new Set<(snapshot: BrokerSignInSnapshot) => void>();
  private generation = 0;
  /**
   * Renewing only: the account's connection as first seen. It outlives a
   * restarted link, so a sign-in finished while "r" asked for a new one still
   * counts.
   */
  private before: BrokerConnectionRead | null = null;
  private readonly renew: boolean;
  private snapshot: BrokerSignInSnapshot = { phase: "starting", connectUrl: null, code: null, error: null, paste: false };
  /** The current link's state, for a pasted address to match; null when no link of that kind is out. */
  private state: string | null = null;
  /** An answer the user pasted, waiting for the loop to hand it on. */
  private pasted: BrokerSignInAnswer | null = null;

  constructor(
    private readonly broker: SignedInBroker,
    /** Ask for trading as well as reading when the broker offers it. */
    private readonly write: boolean,
    io: Partial<BrokerSignInIo> = {},
    options: BrokerSignInOptions = {},
  ) {
    this.io = { ...defaultIo, ...io };
    this.renew = options.renew === true;
  }

  getSnapshot(): BrokerSignInSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: BrokerSignInSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Starts, or restarts with a fresh link. Safe to call repeatedly. */
  start(): void {
    const generation = ++this.generation;
    void this.run(generation);
  }

  cancel(): void {
    this.generation += 1;
  }

  /**
   * The address the browser ended on, pasted by the user when it could not
   * reach this device. One that is not this link's answer only says so.
   */
  submitAddress(text: string): void {
    if (this.snapshot.phase !== "waiting" || !this.state) return;
    const parsed = parseSignInAddress(text, this.state);
    if (!parsed.ok) {
      this.update({
        error: parsed.reason === "other-sign-in"
          ? t("That address is from another sign-in. Use the newest link.")
          : t("That is not the address the browser ended on."),
      });
      return;
    }
    this.pasted = parsed.answer;
    this.update({ error: null });
  }

  private update(next: Partial<BrokerSignInSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private async run(generation: number): Promise<void> {
    if (this.broker.loopback) {
      await this.runOnDevice(generation);
      return;
    }
    const stale = () => this.generation !== generation;
    let retryMs = POLL_INTERVAL_MS;
    // Renewing: read before a link exists, so nothing the user does can come
    // first. A failed read leaves the first poll to stand in for it: no
    // sign-in finishes within a poll interval.
    if (this.renew && !this.before) {
      const read = await this.io.fetchConnection(this.broker.id).catch(logFailure("broker-signin", "Broker connection refresh failed", null));
      if (stale()) return;
      this.before ??= read;
    }
    // Each iteration is one link: start, poll until connected, and loop again
    // when the link expired so it refreshes instead of dead-ending.
    while (!stale()) {
      this.update({ phase: "starting", connectUrl: null, code: null, error: null, paste: false });
      let started: Awaited<ReturnType<BrokerSignInIo["start"]>>;
      try {
        started = await this.io.start(this.broker.id, this.write);
      } catch (error) {
        if (stale()) return;
        // A session Gloom no longer accepts (expired, or signed out elsewhere) needs a new sign-in.
        if (error instanceof ApiRequestError && error.status === 401) {
          this.update({ phase: "signed-out", error: "Sign in to Gloom first." });
          return;
        }
        this.update({ phase: "error", error: describeStartError(error, this.broker) });
        // An unknown broker will not fix itself by retrying.
        if (error instanceof ApiRequestError && error.status === 404) return;
        await this.io.delay(retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
        continue;
      }
      if (stale()) return;
      retryMs = POLL_INTERVAL_MS;
      this.update({ phase: "waiting", connectUrl: started.connectUrl, code: started.code ?? null, error: null });
      const deadline = linkDeadline(started.expiresAt, this.io.now());
      // At least one poll per link, so the next link is never asked for at once.
      do {
        await this.io.delay(POLL_INTERVAL_MS);
        if (stale()) return;
        try {
          const connection = await this.io.fetchConnection(this.broker.id);
          // Connected is enough: a user who declined trading still gets a read-only connection.
          let done = connection.status === "connected";
          if (this.renew) {
            this.before ??= connection;
            done = signedInSince(this.before, connection);
          }
          if (done) {
            if (!stale()) this.update({ phase: "connected", error: null });
            this.generation += 1;
            return;
          }
          if (this.snapshot.error) this.update({ error: null });
        } catch {
          if (!stale()) this.update({ error: "Connection problem, retrying..." });
        }
      } while (!stale() && this.io.now() < deadline);
    }
  }

  /**
   * Starts a link that comes back to a listener on this device, and hands
   * Cloud the answer the listener takes or the user pastes. The listener
   * opens before the link, since Cloud builds the redirect from its port,
   * and closes with the link. A link that expired is replaced, as for any
   * broker; a sign-in Cloud could not finish ends here, for `r` to restart.
   */
  private async runOnDevice(generation: number): Promise<void> {
    const stale = () => this.generation !== generation;
    const host = this.io.loopback();
    if (!host) {
      this.update({ phase: "error", error: tf("{broker} cannot be connected from this app.", { broker: this.broker.name }) });
      return;
    }
    // The connection as first seen, to tell a sign-in that went through
    // from one that did not when Cloud's reply is lost.
    if (!this.before) {
      const read = await this.io.fetchConnection(this.broker.id).catch(logFailure("broker-signin", "Broker connection refresh failed", null));
      if (stale()) return;
      this.before ??= read;
    }
    let retryMs = POLL_INTERVAL_MS;
    while (!stale()) {
      this.state = null;
      this.pasted = null;
      this.update({ phase: "starting", connectUrl: null, code: null, error: null, paste: false });
      let listener: { id: string; port: number };
      try {
        listener = await host.listen();
      } catch (error) {
        logFailure("broker-signin", "Opening the sign-in listener failed")(error);
        if (!stale()) this.update({ phase: "error", error: t("Gloom could not listen for the sign-in on this device.") });
        return;
      }
      try {
        if (stale()) return;
        let started: Awaited<ReturnType<BrokerSignInIo["start"]>>;
        try {
          started = await this.io.start(this.broker.id, this.write, listener.port);
        } catch (error) {
          if (stale()) return;
          if (error instanceof ApiRequestError && error.status === 401) {
            this.update({ phase: "signed-out", error: "Sign in to Gloom first." });
            return;
          }
          this.update({ phase: "error", error: describeStartError(error, this.broker) });
          if (error instanceof ApiRequestError && error.status === 404) return;
          await this.io.delay(retryMs);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
          continue;
        }
        if (stale()) return;
        // A Cloud that does not finish such sign-ins answers no state.
        if (!started.state) {
          this.update({ phase: "error", error: tf("{broker} is not available right now.", { broker: this.broker.name }) });
          return;
        }
        retryMs = POLL_INTERVAL_MS;
        this.state = started.state;
        this.update({ phase: "waiting", connectUrl: started.connectUrl, code: null, error: null, paste: true });
        const deadline = linkDeadline(started.expiresAt, this.io.now());
        while (!stale() && this.io.now() < deadline) {
          let answer = this.takePasted();
          if (!answer) {
            try {
              answer = await host.take(listener.id, started.state, POLL_INTERVAL_MS);
            } catch (error) {
              logFailure("broker-signin", "Reading the sign-in listener failed")(error);
              await this.io.delay(POLL_INTERVAL_MS);
            }
          }
          if (stale()) return;
          answer ??= this.takePasted();
          if (answer) {
            await this.finishOnDevice(host, listener.id, started.connectUrl, answer, stale);
            return;
          }
        }
      } finally {
        this.state = null;
        closeLoopbackListener(host, listener.id);
      }
    }
  }

  private takePasted(): BrokerSignInAnswer | null {
    const answer = this.pasted;
    this.pasted = null;
    return answer;
  }

  /**
   * Hands Cloud the broker's answer and ends the attempt: connected, signed
   * out, or an error for `r` to restart. The browser that brought the
   * answer goes on to the connect page, which shows the same outcome. When
   * Cloud never replies the answer is sent again; a code is single use, so
   * one Cloud took the first time reads as expired, and the connection says
   * whether that sign-in went through.
   */
  private async finishOnDevice(
    host: BrokerLoopbackHost,
    listenerId: string,
    connectUrl: string,
    answer: BrokerSignInAnswer,
    stale: () => boolean,
  ): Promise<void> {
    this.update({ phase: "finishing", error: null, paste: false });
    const release = () => {
      host.release(listenerId, connectUrl).catch(logFailure("broker-signin", "Releasing the browser failed"));
    };
    let retryMs = POLL_INTERVAL_MS;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.io.complete(this.broker.id, answer);
        release();
        if (stale()) return;
        this.update({ phase: "connected", error: null });
        this.generation += 1;
        return;
      } catch (error) {
        if (stale()) {
          release();
          return;
        }
        const answered = error instanceof ApiRequestError && error.status !== undefined;
        if (!answered && attempt < COMPLETE_TRIES) {
          this.update({ error: t("Connection problem, retrying...") });
          await this.io.delay(retryMs);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
          if (stale()) {
            release();
            return;
          }
          continue;
        }
        release();
        if (error instanceof ApiRequestError && error.status === 401) {
          this.update({ phase: "signed-out", error: "Sign in to Gloom first." });
          return;
        }
        if (attempt > 1 && await this.signedInNow()) {
          if (stale()) return;
          this.update({ phase: "connected", error: null });
          this.generation += 1;
          return;
        }
        if (stale()) return;
        logFailure("broker-signin", "Finishing the broker sign-in failed")(error);
        this.update({ phase: "error", error: describeFinishError(error, this.broker) });
        return;
      }
    }
  }

  /** Whether the account shows a sign-in newer than the one the attempt began with. */
  private async signedInNow(): Promise<boolean> {
    const now = await this.io.fetchConnection(this.broker.id).catch(logFailure("broker-signin", "Broker connection refresh failed", null));
    return !!now && signedInSince(this.before ?? { status: "not_connected" }, now);
  }
}

/** How one showing of the connect dialog ended. */
export type BrokerSignInOutcome = "connected" | "cancelled" | "signed-out";

export interface BrokerSignInSteps {
  isSignedIn(): boolean;
  /** The Gloom device sign-in; true once signed in. */
  signInToGloom(): Promise<boolean>;
  connectBroker(broker: SignedInBroker, write: boolean, renew: boolean): Promise<BrokerSignInOutcome>;
}

/**
 * Connects `broker`, signing in to Gloom first when there is no session. A
 * session kept on this device that Gloom no longer accepts only shows once the
 * connect starts, so that signs in and tries the broker once more.
 */
export async function runBrokerSignIn(
  broker: SignedInBroker,
  write: boolean | undefined,
  steps: BrokerSignInSteps,
  options: BrokerSignInOptions = {},
): Promise<boolean> {
  if (!steps.isSignedIn() && !await steps.signInToGloom()) return false;
  // Trading is asked for only where the broker takes orders from Gloom.
  const scope = write ?? Boolean(broker.capabilities.orders);
  const renew = options.renew === true;
  let outcome = await steps.connectBroker(broker, scope, renew);
  if (outcome === "signed-out" && await steps.signInToGloom()) {
    outcome = await steps.connectBroker(broker, scope, renew);
  }
  return outcome === "connected";
}
