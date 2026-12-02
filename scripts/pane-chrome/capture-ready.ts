import { evaluate, type Cdp } from "./browser";

/** Observer for a fresh offline page. Watch visible effects of work, not the app's unrelated timers.
 * Rasterize resting 3D labels with the page instead of letting layer promotion pick a subpixel origin during a morph.
 */
const OBSERVE_CAPTURE = `(() => {
  const pictureStyles = new CSSStyleSheet();
  pictureStyles.replaceSync('[data-gloom-surface-renderer="webgl"] [data-key] { will-change: auto !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, pictureStyles];
  const fetch = window.fetch.bind(window);
  let requests = 0;
  let activity = performance.now();
  const mark = () => { activity = performance.now(); };
  window.fetch = async (...args) => {
    requests++;
    try { return await fetch(...args); }
    finally { requests--; mark(); }
  };
  new MutationObserver(mark).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  document.addEventListener("scroll", mark, { capture: true, passive: true });
  window.__captureStatus = () => ({ requests, fonts: document.fonts.status, quietFor: Math.round(performance.now() - activity) });
})();`;

export async function observeCapture(cdp: Cdp): Promise<void> {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVE_CAPTURE });
}

/** Observe the whole picture, including any floating pane opened from the dock and any scroll caused by visiting a tab. */
export function settleCapture(cdp: Cdp, quietMs: number): Promise<null | { requests: number; fonts: string; quietFor: number; morphing: boolean }> {
  return evaluate(cdp, `new Promise((resolve) => {
    const deadline = performance.now() + 6000;
    const started = performance.now();
    const check = () => {
      const visible = (selector) => Array.from(document.querySelectorAll(selector)).some((node) => node.getClientRects().length > 0);
      const quiet = visible("[data-gloom-status=loading], [data-gloom-ui=spinner]") ? Math.max(1200, ${quietMs}) : ${quietMs};
      const status = { ...window.__captureStatus(), morphing: visible("[data-gloom-surface-state=morphing]") };
      if (performance.now() - started >= quiet && status.quietFor >= quiet && !status.requests && !status.morphing && status.fonts === "loaded") resolve(null);
      else if (performance.now() >= deadline) resolve(status);
      else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  })`, 12_000);
}
