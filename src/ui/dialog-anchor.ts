import type { DialogAnchor } from "./dialog";

/** The cell a mouse event names, as a dialog anchor; null for a key press or an event without one. */
export function dialogAnchorOf(event: unknown): DialogAnchor | null {
  const { x, y } = (event ?? {}) as { x?: unknown; y?: unknown };
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}
