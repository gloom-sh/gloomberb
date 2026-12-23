/**
 * How long an app that checks alerts may go without writing its copy. A copy 15 minutes old counts as left by a
 * closed app, so a write must land well inside that: this wait, the slowest check (5 minutes), a background
 * window's late timers and a failed write or two together still do.
 */
const CHECK_WRITE_INTERVAL_MS = 4 * 60_000;
/** How soon a sync that failed is tried again by an app that owes a write. */
const CHECK_WRITE_RETRY_MS = 60_000;

/**
 * Decides when a copy that differs from the cloud's only in when its alerts were last checked is worth
 * writing. Such a copy waits for the interval, with a timer behind it, so it goes out even if no further
 * check or poll comes along. An edit never waits.
 */
export class CheckWrites {
  /** When the last accepted write of this session began; the cloud's copy is no older. */
  private wroteAt: number | null = null;
  /** This session has had a check to write, so a failed sync is not left to the next poll. */
  private checking = false;
  /** The last copy found to hold only checks, and the cloud's copy it was compared with. */
  private compared: { signature: string; cloud: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly sync: () => void) {}

  /** Whether `signature` may wait, being the cloud's copy but for its checks. `sameEdits` runs once per pair of copies. */
  mayWait(signature: string, cloud: string | null, sameEdits: () => boolean): boolean {
    if (cloud === null) return false;
    if (this.compared?.signature !== signature || this.compared.cloud !== cloud) {
      if (!sameEdits()) return false;
      this.compared = { signature, cloud };
    }
    this.checking = true;
    const age = this.wroteAt === null ? Infinity : Date.now() - this.wroteAt;
    // A clock set back says nothing of the age: write.
    if (age < 0 || age >= CHECK_WRITE_INTERVAL_MS) return false;
    this.arm(CHECK_WRITE_INTERVAL_MS - age);
    return true;
  }

  wrote(startedAt: number): void {
    this.wroteAt = startedAt;
    this.stopTimer();
  }

  failed(): void {
    if (this.checking) this.arm(CHECK_WRITE_RETRY_MS);
  }

  reset(): void {
    this.stopTimer();
    this.wroteAt = null;
    this.checking = false;
    this.compared = null;
  }

  stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(delay: number): void {
    this.stopTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sync();
    }, delay);
  }
}
