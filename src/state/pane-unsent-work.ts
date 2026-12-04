import { useEffect } from "react";
import { useOptionalPaneInstanceId } from "./app/context";

/** Panes holding something an Esc must not throw away: a draft not sent, an answer still coming in. */
const holders = new Map<string, Set<symbol>>();

export function paneHoldsUnsentWork(paneId: string | null | undefined): boolean {
  return !!paneId && (holders.get(paneId)?.size ?? 0) > 0;
}

/** Marks a pane as holding unsent work until the returned release is called. */
function holdPaneUnsentWork(paneId: string): () => void {
  const token = Symbol(paneId);
  let entry = holders.get(paneId);
  if (!entry) {
    entry = new Set();
    holders.set(paneId, entry);
  }
  const held = entry;
  held.add(token);
  return () => {
    held.delete(token);
    if (held.size === 0 && holders.get(paneId) === held) holders.delete(paneId);
  };
}

/**
 * Reports that the pane holds work an Esc must not throw away while `holds` is true: a composer with
 * text in it, an answer still streaming.
 */
export function usePaneUnsentWork(holds: boolean, paneId?: string): void {
  const contextPaneId = useOptionalPaneInstanceId();
  const target = paneId ?? contextPaneId;
  useEffect(() => {
    if (!holds || !target) return undefined;
    return holdPaneUnsentWork(target);
  }, [holds, target]);
}
