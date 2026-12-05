import type { PricePoint } from "../types/financials";

const CURRENT_SESSION_REFRESH_MS = 2 * 60_000;
const MAX_GAP_ATTEMPTS = 4;

interface DailyEntry {
  points: PricePoint[];
  needToday: boolean;
  gapAttempts: number;
  nextLoadAt: number;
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
      entry = { points: [], needToday, gapAttempts: 0, nextLoadAt: -Infinity };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const needsMoreCoverage = needToday && !entry.needToday;
    entry.needToday ||= needToday;
    if (entry.pending) return entry.pending;
    if (entry.gapAttempts >= MAX_GAP_ATTEMPTS) return entry.points;
    if (now() < entry.nextLoadAt && (entry.gapAttempts > 0 || !needsMoreCoverage || covers(entry.points, true))) return entry.points;
    const fetch = async (target: DailyEntry) => {
      let covered = false;
      try {
        let points = await detail();
        covered = points.length > 0 && covers(points, target.needToday);
        if (!covered) {
          points = [...await ranged(), ...points];
          covered = covers(points, target.needToday);
        }
        target.points = points;
        return points;
      } finally {
        target.gapAttempts = covered ? 0 : target.gapAttempts + 1;
        target.nextLoadAt = now() + (covered ? CURRENT_SESSION_REFRESH_MS : 30_000 * 2 ** (target.gapAttempts - 1));
        target.pending = undefined;
      }
    };
    return entry.pending = fetch(entry);
  }
}
