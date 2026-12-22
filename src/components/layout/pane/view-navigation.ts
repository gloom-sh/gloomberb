/** The pair a strip answers to: the view keys (`{` `}`) or the third-level ones (`(` `)`). */
export type ViewKeyLevel = "view" | "subview";

export interface ViewKeyClaim {
  depth: number;
  rank: number;
  kind: "tabs" | "view" | "selector";
}

/** A strip its pane steps on a pair itself, ahead of the registered ones (a chart's bars and range), is named by that pair. */
export type ViewMarkerClaim = ViewKeyClaim | ViewKeyLevel;

const priority = { tabs: 0, view: 1, selector: 2 };

export function paneViewKeyOwners(claims: ReadonlyMap<string, ViewKeyClaim>, hasPrimaryTabs: boolean): string[] {
  return [...claims]
    .sort(([, left], [, right]) => priority[left.kind] - priority[right.kind] || left.depth - right.depth || left.rank - right.rank)
    .slice(0, hasPrimaryTabs || [...claims.values()].some((claim) => claim.kind === "tabs") ? 2 : 1)
    .map(([id]) => id);
}

/** The pair that moves each strip on screen while its pane has the keys. */
export function paneViewMarkers(claims: ReadonlyMap<string, ViewMarkerClaim>, hasPrimaryTabs: boolean): ReadonlyMap<string, ViewKeyLevel> {
  const markers = new Map<string, ViewKeyLevel>();
  const registered = new Map<string, ViewKeyClaim>();
  const stepped = new Set<ViewKeyLevel>();
  for (const [id, claim] of claims) {
    if (typeof claim !== "string") registered.set(id, claim);
    else if (!stepped.has(claim)) {
      stepped.add(claim);
      markers.set(id, claim);
    }
  }
  paneViewKeyOwners(registered, hasPrimaryTabs).forEach((id, index) => {
    const level = index === 0 ? "view" : "subview";
    if (!stepped.has(level)) markers.set(id, level);
  });
  return markers;
}

export function adjacentPaneView(
  options: readonly { value: string; disabled?: boolean }[],
  active: string | null,
  direction: -1 | 1,
): string | undefined {
  const enabled = options.filter((option) => !option.disabled);
  if (enabled.length < 2) return;
  const index = enabled.findIndex((option) => option.value === active);
  const from = index >= 0 ? index : direction > 0 ? -1 : 0;
  return enabled[(from + direction + enabled.length) % enabled.length]?.value;
}
