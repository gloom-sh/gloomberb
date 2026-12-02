import { evaluate, type Cdp } from "./browser";

/** Observer for a fresh offline page. Watch visible effects of work, not the app's unrelated timers.
 * Rasterize resting 3D labels with the page instead of letting layer promotion pick a subpixel origin during a morph.
 */
const OBSERVE_CAPTURE = `(() => {
  const pictureStyles = new CSSStyleSheet();
  pictureStyles.replaceSync('[data-gloom-surface-renderer="webgl"] [data-key] { will-change: auto !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, pictureStyles];
  const fetch = window.fetch.bind(window);
  const now = performance.now.bind(performance);
  let requests = 0;
  let activity = now();
  const mark = () => { activity = now(); };
  window.fetch = async (...args) => {
    requests++;
    try { return await fetch(...args); }
    finally { requests--; mark(); }
  };
  new MutationObserver(mark).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  document.addEventListener("scroll", mark, { capture: true, passive: true });
  window.__captureStatus = () => ({ requests, fonts: document.fonts.status, quietFor: Math.round(now() - activity), now: now() });
})();`;

export async function observeCapture(cdp: Cdp): Promise<void> {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVE_CAPTURE });
}

/** Observe the whole picture, including any floating pane opened from the dock and any scroll caused by visiting a tab. */
export function settleCapture(cdp: Cdp, scope: string, quietMs: number, loadingText?: string): Promise<null | { requests: number; fonts: string; quietFor: number; surfacePending: boolean; mounted: boolean; loading: boolean }> {
  return evaluate(cdp, `new Promise((resolve) => {
    const started = window.__captureStatus().now;
    const scope = ${JSON.stringify(scope)};
    const loadingText = ${JSON.stringify(loadingText ?? null)};
    const check = () => {
      const visible = (selector) => Array.from(document.querySelectorAll(selector)).some((node) => node.getClientRects().length > 0);
      const root = document.querySelector(scope);
      const body = scope === "body" ? root : root?.querySelector("[data-gloom-role=pane-body]");
      const mounted = !!body?.getClientRects().length;
      const loading = !!loadingText && !!body?.innerText.includes(loadingText);
      const quiet = visible("[data-gloom-status=loading], [data-gloom-ui=spinner]") ? Math.max(1200, ${quietMs}) : ${quietMs};
      const { now, ...state } = window.__captureStatus();
      const surfacePending = visible('[data-gloom-surface-renderer="webgl"]:not([data-gloom-surface-state="drawn"]):not([data-gloom-surface-state="blank"])');
      const status = { ...state, mounted, loading, surfacePending };
      if (now - started >= quiet && status.quietFor >= quiet && mounted && !loading && !status.requests && !surfacePending && status.fonts === "loaded") resolve(null);
      else if (now - started >= 6000) resolve(status);
      else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  })`, 12_000);
}
