/** Whether a batch of DOM mutations changed what the page shows. */
export function changedThePage(records: readonly MutationRecord[]): boolean {
  // Each attribute's and text's value before the batch: the old value of its first record.
  const before = new Map<Node, Map<string | null, string | null>>();
  for (const record of records) {
    if (record.type === "childList") return true;
    const key = record.type === "attributes" ? record.attributeName : null;
    let values = before.get(record.target);
    if (!values) before.set(record.target, values = new Map());
    if (!values.has(key)) values.set(key, record.oldValue);
  }
  for (const [node, values] of before) {
    for (const [name, old] of values) {
      const now = name == null ? node.textContent : (node as Element).getAttribute(name);
      if (now !== old) return true;
    }
  }
  return false;
}

/** What the capture's observer records: everything, with the old values `changedThePage` compares. */
export const SHOT_MUTATION_OPTIONS: MutationObserverInit = {
  attributes: true,
  attributeOldValue: true,
  childList: true,
  characterData: true,
  characterDataOldValue: true,
  subtree: true,
};

// Effects that request pane data start after the first paint.
const SHOT_READY_STABLE_FRAMES = 10;
const REPORT_STABLE_MS = 75;

export function createShotStabilityCheck(readTickerReport: boolean): (now: number, stable: boolean) => boolean {
  const requiredFrames = readTickerReport ? 2 : SHOT_READY_STABLE_FRAMES;
  const quietMs = readTickerReport ? REPORT_STABLE_MS : 0;
  let stableFrames = 0;
  let stableSince = 0;
  return (now, stable) => {
    if (!stable) {
      stableFrames = 0;
      return false;
    }
    if (stableFrames === 0) stableSince = now;
    stableFrames += 1;
    return stableFrames >= requiredFrames && now - stableSince >= quietMs;
  };
}
