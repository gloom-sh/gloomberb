import type { PricePoint } from "../types/financials";

interface DailyEntry {
  points: PricePoint[];
  needToday: boolean;
  attempts: number;
  retryAfter: number;
  pending?: Promise<PricePoint[]>;
}

export class FormingPeriodCache {
  private readonly entries = new Map<string, DailyEntry>();

  constructor(private readonly capacity = 64) {}

  async load(key: string, needToday: boolean, now: () => number,
    covers: (points: PricePoint[], needToday: boolean) => boolean,
    detail: () => Promise<PricePoint[]>, ranged: () => Promise<PricePoint[]>,
  ): Promise<PricePoint[]> {
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.capacity) {
        const oldest = [...this.entries].find(([, candidate]) => !candidate.pending);
        if (!oldest) return [];
        this.entries.delete(oldest[0]);
      }
      entry = { points: [], needToday, attempts: 0, retryAfter: 0 };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    entry.needToday ||= needToday;
    if (entry.pending) return entry.pending;
    if (covers(entry.points, needToday) || entry.attempts >= 4 || now() < entry.retryAfter) return entry.points;
    entry.attempts++;
    const fetch = async (target: DailyEntry) => {
      try {
        const points = await detail();
        if (covers(points, target.needToday)) {
          target.points = points;
        } else {
          target.points = [...await ranged(), ...points];
          if (!covers(target.points, true)) target.retryAfter = now() + 30_000 * 2 ** (target.attempts - 1);
        }
        return target.points;
      } finally {
        target.pending = undefined;
      }
    };
    return entry.pending = fetch(entry);
  }
}
