/**
 * Content a pane draws where no one can read it, measured in the page: text,
 * a chart or a picture past the bottom of a box that cuts it off
 * (`overflow: hidden` or `clip`, or the window), with no box between the two
 * that scrolls. A scroll box shows the rest when scrolled; only a box that
 * clips loses it. A scroll box sitting partly below a box that cuts it counts
 * too: the rows of it that would show its end are out of reach.
 *
 * Two cuts are a pane's own choice and do not count: a one-line row that
 * wraps, so what does not fit beside the first item goes to a line it hides
 * (a card's ticker beside a long name), and a drawing's own edge, as a map
 * draws places outside what it shows until it is panned there.
 *
 * `terminal-reach-measure.ts` reads the terminal's renderables the same way
 * (`bun run check:terminal-reach`). The UI audit takes this measure with the
 * window cut to a short height (ui-audit.ts, `--reach-height`), and
 * `bun run check:ui-tokens` fails a view that has any (ui-tokens.ts, measure
 * `reach`).
 */
export interface ReachEntry {
  /** How far past the cutting box's bottom the content runs, px. */
  px: number;
  /** The component that drew the content cut off, and the named components around it. */
  component: string;
  chain: string;
  /** The first words cut off, or the kind of picture. */
  sample: string;
  /** The box that cuts it, as DOM roles and tags from the pane body down. */
  path: string;
}

export interface ReachMeasure {
  missing?: boolean;
  /** The pane body's height, px: what the window left the pane. */
  bodyHeight: number;
  unreachable: ReachEntry[];
}

/** The measuring script for one pane, by instance id. */
export const REACH_MEASURE = (paneId: string) => `(() => {
  const pane = document.querySelector(${JSON.stringify(`[data-gloom-pane-id="${paneId}"]`)});
  const body = pane && pane.querySelector("[data-gloom-role=pane-body]");
  if (!body) return { missing: true };
  const cellH = parseFloat(getComputedStyle(document.body).getPropertyValue("--cell-h")) || 18;
  const styles = new Map();
  const css = (el) => { let s = styles.get(el); if (!s) { s = getComputedStyle(el); styles.set(el, s); } return s; };
  const shown = new Map();
  const visible = (el) => {
    if (!el || el === document.documentElement) return true;
    if (shown.has(el)) return shown.get(el);
    const s = css(el);
    const v = !(s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse" || parseFloat(s.opacity) <= 0.01) && visible(el.parentElement);
    shown.set(el, v);
    return v;
  };
  const scrolls = (s) => s.overflowY === "auto" || s.overflowY === "scroll";
  const clips = (s) => s.overflowY === "hidden" || s.overflowY === "clip";

  // The lowest bottom edge among the boxes that clip an element, up to the
  // nearest one that scrolls (null: scrolling reaches it), or the window;
  // and where a one-line row that wraps starts hiding its lines (dropsFrom).
  const cuts = new Map();
  const cutOf = (el) => {
    if (cuts.has(el)) return cuts.get(el);
    let cut = { bottom: innerHeight, box: null };
    let dropsFrom = null;
    for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const s = css(e);
      if (scrolls(s)) { cut = null; break; }
      // A box that clamps its lines ends in an ellipsis of its own.
      if (s.webkitLineClamp && s.webkitLineClamp !== "none") { cut = null; break; }
      if (s.position === "fixed") break;
      if (clips(s)) {
        const r = e.getBoundingClientRect();
        const bottom = r.bottom - (parseFloat(s.borderBottomWidth) || 0);
        if (s.flexWrap === "wrap" && r.height < cellH * 1.5) { if (dropsFrom === null) dropsFrom = bottom; continue; }
        if (bottom < cut.bottom) cut = { bottom, box: e };
      }
    }
    if (cut) cut = { ...cut, dropsFrom };
    cuts.set(el, cut);
    return cut;
  };
  const dropped = (cut, top) => cut.dropsFrom !== null && top >= cut.dropsFrom - 1;

  const fiberKey = (el) => { for (const k in el) if (k.startsWith("__reactFiber$")) return k; return null; };
  const PRIMITIVE = /^(Web[A-Z]\\w*|Text|Box|ScrollBox|Span|TextLines|Fragment|Suspense|StrictMode|AsciiText|ThemeProvider|.*Provider|.*Context|.*Boundary|PaneRenderTrace|PluginSlot)$/;
  const nameOf = (f) => {
    const t = f.type;
    if (typeof t === "function") return t.displayName || t.name || "";
    if (t && typeof t === "object") { const inner = t.render || t.type; if (typeof inner === "function") return inner.displayName || inner.name || ""; }
    return "";
  };
  const componentsOf = (el) => {
    const k = fiberKey(el);
    let f = k ? el[k] : null;
    const names = [];
    let first = "";
    for (let depth = 0; f && depth < 80 && names.length < 8; depth++, f = f.return) {
      const n = nameOf(f);
      if (!n || n === names[names.length - 1]) continue;
      if (!first && !PRIMITIVE.test(n)) first = n;
      names.push(n);
    }
    return { component: first || names[0] || "", chain: names.join("<") };
  };
  const pathOf = (box) => {
    if (!box) return "window";
    const out = [];
    for (let e = box; e && e !== pane && out.length < 6; e = e.parentElement) {
      const role = e.getAttribute("data-gloom-role") || e.getAttribute("data-gloom-ui") || e.getAttribute("role");
      out.unshift(role ? e.tagName.toLowerCase() + "[" + role + "]" : e.tagName.toLowerCase());
    }
    return out.join(" > ");
  };

  // One entry per cutting box and component: the most it cuts off.
  const found = new Map();
  const note = (el, cut, px, sample) => {
    const { component, chain } = componentsOf(el);
    const key = pathOf(cut.box) + "|" + component;
    const entry = found.get(key);
    if (entry) { entry.px = Math.max(entry.px, px); if (!entry.sample) entry.sample = sample; return; }
    found.set(key, { px: Math.round(px), component, chain, sample, path: pathOf(cut.box) });
  };

  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent || "";
    if (!text.trim()) continue;
    const el = node.parentElement;
    if (!el || el.closest("svg") || !visible(el)) continue;
    const cut = cutOf(el);
    if (!cut) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    // A line counts once most of it is out of view: a few pixels short is the layout checks' (clipped).
    let worst = 0;
    for (const q of range.getClientRects()) {
      if (q.height <= 0 || q.width <= 0 || dropped(cut, q.top)) continue;
      const hidden = q.bottom - Math.max(q.top, cut.bottom);
      if (hidden >= q.height / 2) worst = Math.max(worst, q.bottom - cut.bottom);
    }
    if (worst > 0) note(el, cut, worst, text.trim().replace(/\\s+/g, " ").slice(0, 60));
  }
  for (const el of body.querySelectorAll("canvas, svg, img, video")) {
    if (el.parentElement?.closest("svg") || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.height <= 0 || r.width <= 0) continue;
    const cut = cutOf(el);
    if (!cut || dropped(cut, r.top)) continue;
    const hidden = r.bottom - Math.max(r.top, cut.bottom);
    if (hidden >= cellH / 2) note(el, cut, hidden, el.tagName.toLowerCase());
  }
  // A scroll box below the edge of a box around it: the rows that would show its end.
  for (const el of body.querySelectorAll("*")) {
    const s = css(el);
    if (!scrolls(s) || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.height <= 0 || r.width <= 0) continue;
    const cut = cutOf(el);
    if (!cut || dropped(cut, r.top)) continue;
    const needed = Math.min(r.bottom, r.top + el.scrollHeight);
    const hidden = needed - Math.max(r.top, cut.bottom);
    if (hidden >= cellH / 2) note(el, cut, needed - cut.bottom, "scroll box");
  }
  return { bodyHeight: Math.round(body.getBoundingClientRect().height), unreachable: [...found.values()] };
})()`;

/** One line per entry, for a summary: what is cut, by how much and by which box. */
export function describeReach(entry: ReachEntry): string {
  const sample = entry.sample ? ` "${entry.sample.slice(0, 40)}"` : "";
  return `${entry.px}px of ${entry.component || "content"}${sample} past the bottom of ${entry.path}, with nothing to scroll it into view`;
}
