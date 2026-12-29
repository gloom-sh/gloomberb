import { scopedTemplate, scopedText } from "../../../../i18n/scoped-display";
import { entryRateLimit } from "../../../../market-data/coordinator/entries";

export function rateLimitText(error: Parameters<typeof entryRateLimit>[0]): string | undefined {
  const hint = entryRateLimit(error);
  if (!hint) return undefined;
  const ms = hint.retryAfterMs;
  if (ms == null || !Number.isFinite(ms) || ms <= 0) {
    return scopedText("ticker:", "Too many requests. Try again in a minute.");
  }
  return scopedTemplate("ticker:", "Too many requests. Try again in {seconds} s.", { seconds: Math.ceil(ms / 1000) });
}
