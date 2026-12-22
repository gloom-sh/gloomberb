import type { LayoutConfig } from "../types/config";
import { fnv1aHex, stableStringify } from "../utils/hash";

/** Setup can build different layouts for every ticker, screen and plugin set.
 * Remember the exact arrangement it supplied, including the initial settings.
 * Switching the visible pane in a stack is a session change. */
export function starterFingerprint({ dockRoot, instances, floating, detached }: LayoutConfig) {
  const shape = JSON.parse(JSON.stringify({ dockRoot, instances, floating, detached },
    (key, value) => key === "tabs" && value?.active ? true : value));
  return fnv1aHex(stableStringify(shape));
}

export function markStarter(layout: LayoutConfig): LayoutConfig {
  return { ...layout, starterFingerprint: starterFingerprint(layout) };
}
