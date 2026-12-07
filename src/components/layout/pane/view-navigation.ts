export interface ViewKeyClaim {
  depth: number;
  rank: number;
  kind: "tabs" | "view" | "selector";
}

const priority = { tabs: 0, view: 1, selector: 2 };

export function paneViewKeyOwners(claims: ReadonlyMap<string, ViewKeyClaim>, hasPrimaryTabs: boolean): string[] {
  return [...claims]
    .sort(([, left], [, right]) => priority[left.kind] - priority[right.kind] || left.depth - right.depth || left.rank - right.rank)
    .slice(0, hasPrimaryTabs || [...claims.values()].some((claim) => claim.kind === "tabs") ? 2 : 1)
    .map(([id]) => id);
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
