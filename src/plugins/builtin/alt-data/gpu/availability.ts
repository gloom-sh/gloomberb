import type { GpuObservation } from "../../../../api-client/gpu";

type Sample = Pick<GpuObservation, "observedAt" | "availability" | "provenance" | "pricePerGpuHr">;
const counts = () => ({ n: 0, available: 0 });
const percent = (c: ReturnType<typeof counts>) => c.n ? 100 * c.available / c.n : null;

// Last direct observation in each UTC hour. A missing offer, pooled capacity
// label or price-only archive says nothing about whether a rental was possible.
export function studyAvailability(samples: readonly Sample[]) {
  const hours = new Map<number, { stamp: number; outcome: number; price: number }>();
  for (const s of samples) {
    if (s.provenance && s.provenance !== "live") continue;
    const stamp = Date.parse(s.observedAt);
    if (!Number.isFinite(stamp)) continue;
    const slot = Math.floor(stamp / 3_600_000);
    if ((hours.get(slot)?.stamp ?? -Infinity) > stamp) continue;
    const outcome = s.availability === "available" ? 1 : s.availability === "unavailable" ? 0 : -1;
    hours.set(slot, { stamp, outcome, price: s.pricePerGpuHr });
  }
  const buckets = Array.from({ length: 24 }, (_, hour) => ({
    hour, weekday: counts(), weekend: counts(), cost: 0, prices: 0,
    trials: 0, modelLoss: 0, baseLoss: 0,
  }));
  const total = counts();
  let first: string | null = null, last: string | null = null;
  let trials = 0, modelLoss = 0, baseLoss = 0;
  for (const { stamp, outcome, price } of [...hours.values()].sort((a, b) => a.stamp - b.stamp)) {
    if (outcome < 0) continue;
    const day = new Date(stamp);
    last = day.toISOString();
    first ??= last;
    const cell = buckets[day.getUTCHours()]!;
    const group = [0, 6].includes(day.getUTCDay()) ? cell.weekend : cell.weekday;
    // Predict before updating either frequency. Compare on identical held-out
    // hours after three earlier observations for this hour and day group.
    if (group.n >= 3) {
      const forecast = group.available / group.n;
      const baseline = total.available / total.n;
      const loss = (forecast - outcome) ** 2, base = (baseline - outcome) ** 2;
      cell.modelLoss += loss; cell.baseLoss += base; cell.trials++;
      modelLoss += loss; baseLoss += base; trials++;
    }
    group.n++; group.available += outcome;
    total.n++; total.available += outcome;
    if (outcome && Number.isFinite(price) && price > 0) { cell.cost += price; cell.prices++; }
  }
  const rows = buckets.filter(b => b.weekday.n + b.weekend.n).map(b => ({
    hour: String(b.hour).padStart(2, "0") + ":00", weekdays: percent(b.weekday), weekends: percent(b.weekend),
    weekdayChecks: b.weekday.n, weekendChecks: b.weekend.n,
    meanAsk: b.prices ? b.cost / b.prices : null, trials: b.trials,
    brier: b.trials ? b.modelLoss / b.trials : null, baseline: b.trials ? b.baseLoss / b.trials : null,
  }));
  return { rows, checks: total.n, first, last, available: percent(total), trials,
    brier: trials ? modelLoss / trials : null, baseline: trials ? baseLoss / trials : null };
}
