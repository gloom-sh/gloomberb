export function researchTabOwner(
  paneId: string,
  groupValue: string | null | undefined,
  getOwner: (tabId: string) => string | undefined,
): string | undefined {
  if (paneId !== "ticker-research" || !groupValue?.startsWith("tab:")) return undefined;
  return getOwner(groupValue.slice("tab:".length));
}
