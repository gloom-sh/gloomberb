/** When a rule edited, resumed or re-armed at `now` counts as armed: always after its last arming, even one from a device whose clock runs ahead, so Cloud sync keeps the later of the two. */
export function nextArming(rule: { createdAt: number; armedAt?: number }, now = Date.now()): number {
  return Math.max(now, (rule.armedAt ?? rule.createdAt) + 1, rule.createdAt + 1);
}
