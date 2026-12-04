function postWindowMove(id: "startWindowMove" | "stopWindowMove"): void {
  window.__electrobunInternalBridge?.postMessage(JSON.stringify([
    JSON.stringify({ type: "message", id, payload: { id: window.__electrobunWindowId } }),
  ]));
}

let endWindowMove: (() => void) | null = null;

/** Moves the window with the pointer until the button comes up. */
export function startElectrobunWindowDrag(): void {
  // A press whose release never reached the page (it ended outside the window) is over.
  endWindowMove?.();
  postWindowMove("startWindowMove");
  const end = () => {
    window.removeEventListener("mouseup", end, true);
    if (endWindowMove === end) endWindowMove = null;
    postWindowMove("stopWindowMove");
  };
  endWindowMove = end;
  window.addEventListener("mouseup", end, true);
}
