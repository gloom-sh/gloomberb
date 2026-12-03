import type { CloudAltLocalNewsPayload } from "../api-client/altdata";

interface Snapshot {
  scope: string | null;
}

const CACHE_TTL_MS = 90_000;

export class RegionalNewsCache {
  private snapshot: Snapshot = { scope: null };
  private entries = new Map<string, { payload: CloudAltLocalNewsPayload; fetchedAt: number }>();

  constructor(private readonly displayScope: () => string | null) {}

  current = (): Snapshot => {
    const scope = this.displayScope();
    if (scope !== this.snapshot.scope) {
      this.snapshot = { scope };
      this.entries.clear();
    }
    return this.snapshot;
  };

  read(snapshot: Snapshot, region: string): CloudAltLocalNewsPayload | null {
    if (!snapshot.scope || snapshot !== this.current()) return null;
    const cached = this.entries.get(region);
    return cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS ? cached.payload : null;
  }

  async load(
    snapshot: Snapshot,
    region: string,
    signal: AbortSignal,
    request: () => Promise<CloudAltLocalNewsPayload>,
  ): Promise<CloudAltLocalNewsPayload | null> {
    const isCurrent = () => !signal.aborted && !!snapshot.scope && snapshot === this.current();
    if (!isCurrent()) return null;
    const cached = this.read(snapshot, region);
    if (cached) return cached;
    try {
      const payload = await request();
      if (!isCurrent()) return null;
      this.entries.set(region, { payload, fetchedAt: Date.now() });
      return payload;
    } catch (error) {
      if (!isCurrent()) return null;
      throw error;
    }
  }
}
