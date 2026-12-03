/**
 * Reads of chat channels no view has open, a few at a time. Connecting a
 * session, a socket coming back and the safety refresh each read every channel
 * read live; for a reader with hundreds of conversations those went out at
 * once, and the reader's other requests (a search, a quote) waited behind them
 * on the same connection. A read someone is waiting on (the channel's pane just
 * opened) is promoted and goes out at once.
 */
export class BackgroundReads {
  private active = 0;
  private readonly waiting: Array<{ key: string; start: () => void }> = [];

  constructor(private readonly limit: number) {}

  /** Runs `read` once fewer than `limit` of these reads are out, or at once when `promote`d. */
  run<T>(key: string, read: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry = {
        key,
        start: () => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          this.active += 1;
          let settled: Promise<T>;
          try {
            settled = read();
          } catch (error) {
            settled = Promise.reject(error);
          }
          void settled.then(resolve, reject).finally(() => {
            this.active -= 1;
            this.startNext();
          });
        },
      };
      if (this.active < this.limit && this.waiting.length === 0) entry.start();
      else this.waiting.push(entry);
    });
  }

  /** The read waiting for `key`, if any, goes out now, past the limit. */
  promote(key: string): void {
    this.waiting.find((entry) => entry.key === key)?.start();
  }

  private startNext(): void {
    while (this.active < this.limit && this.waiting.length > 0) {
      this.waiting[0]!.start();
    }
  }
}
