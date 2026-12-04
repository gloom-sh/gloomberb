interface SinceLastVisitKeyHandlers {
  open(): void;
  dismiss(): void;
}

/** What the notification keys do while the strip shows; null otherwise. */
let keyHandlers: SinceLastVisitKeyHandlers | null = null;

/** Hands the notification keys to the strip while it shows; returns the release. */
export function bindSinceLastVisitKeys(handlers: SinceLastVisitKeyHandlers): () => void {
  keyHandlers = handlers;
  return () => {
    if (keyHandlers === handlers) keyHandlers = null;
  };
}

/** Runs the strip's open (its first item) or hide for the notification keys. */
export function pressSinceLastVisitKey(kind: "open" | "dismiss"): boolean {
  if (!keyHandlers) return false;
  if (kind === "open") keyHandlers.open();
  else keyHandlers.dismiss();
  return true;
}
