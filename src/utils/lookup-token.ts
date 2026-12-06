import type { HeadlessPaneDefinition } from "../types/headless";

/** A code or word as lookups compare it: `$VX`, `vix-futures` and `VIX Futures` alike. */
export function normalizeLookupToken(value: string): string {
  return value.trim().replace(/^\$/, "").toLowerCase().replace(/[\s_-]+/g, "");
}

type DiscoveryOpening = NonNullable<NonNullable<HeadlessPaneDefinition["discovery"]>["opens"]>[number];

/**
 * The case of a function a typed word names (`discovery.opens`: `VX` and
 * `vix futures` are CTM's VIX curve), or null: what `fn VX` runs and the
 * command bar's row for `vix futures` opens.
 */
export function discoveryOpening(
  discovery: HeadlessPaneDefinition["discovery"] | null | undefined,
  word: string,
  options?: { hasArg?: boolean },
): DiscoveryOpening | null {
  const wanted = normalizeLookupToken(word);
  if (!wanted) return null;
  const hasArg = options?.hasArg === true;
  return discovery?.opens?.find((opening) =>
    (!opening.requiresArg || hasArg) && opening.words.some((entry) => normalizeLookupToken(entry) === wanted),
  ) ?? null;
}

/**
 * Matches `<opening-word(s)> <arg>` (e.g. `pdufa MLYS`, `cash runway MLYS`,
 * `dividend roche`) against an opening whose default argument is empty so the
 * command bar can open the preset view directly on the typed ticker/query.
 */
export function discoveryOpeningWithArg(
  discovery: HeadlessPaneDefinition["discovery"] | null | undefined,
  query: string,
): { opening: DiscoveryOpening; arg: string } | null {
  const opens = discovery?.opens;
  if (!opens?.length) return null;
  const trimmed = query.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) return null;
  for (const leadWords of [2, 1]) {
    if (parts.length <= leadWords) continue;
    const head = normalizeLookupToken(parts.slice(0, leadWords).join(" "));
    const arg = parts.slice(leadWords).join(" ").trim();
    if (!head || !arg) continue;
    const opening = opens.find((entry) =>
      !entry.argument && entry.words.some((word) => normalizeLookupToken(word) === head),
    );
    if (opening) return { opening, arg };
  }
  return null;
}

export function discoveryOpeningKeywords(discovery: HeadlessPaneDefinition["discovery"]): readonly string[] {
  return discovery?.opens?.flatMap((opening) => opening.label || opening.requiresArg ? [] : opening.words) ?? [];
}
