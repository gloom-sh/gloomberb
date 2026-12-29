/**
 * The app's own tooltips. Any element that says something in `title` shows it here instead of in the system's
 * grey box: in the theme, soon after the pointer rests, at once when it moves on to the next one, and gone on a
 * press, a key or a scroll. The attribute is taken off only while its element is under the pointer, which is
 * what keeps the browser from drawing its own.
 */
const SHOW_DELAY_MS = 420;
/** Moving on to another control this soon after a tooltip shows the next one without the wait. */
const WARM_MS = 400;
/** Sent, with the tooltip's text as its `detail`, to an element whose tooltip has been up for {@link READ_MS}: it has been read, not passed over. */
export const TOOLTIP_READ_EVENT = "gloom-tooltip-read";
const READ_MS = 900;
const GAP_PX = 6;
const EDGE_PX = 8;
/** A box wider than this (a row, a headline) shows its tooltip by the pointer, not in its middle. */
const WIDE_ANCHOR_PX = 240;

interface Held {
  element: Element;
  title: string;
}

/** Whether any of the element's text is cut short, by itself, by what it holds or by the cell it sits in. */
function textIsCut(element: Element): boolean {
  const cut = (node: Element) => node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0;
  if (cut(element) || (element.parentElement && cut(element.parentElement))) return true;
  return [...element.querySelectorAll("*")].slice(0, 12).some(cut);
}

/** A title that only repeats words already in view says nothing; table cells carry one for when they are cut. */
function repeatsItself(element: Element, title: string): boolean {
  const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
  return flat(element.textContent) === flat(title) && !textIsCut(element);
}

export function installTooltips(doc: Document): () => void {
  let held: Held | null = null;
  let layer: HTMLDivElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastShown = -Infinity;
  let pointer = { x: 0, y: 0 };

  const hide = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!layer) return;
    lastShown = performance.now();
    layer.remove();
    layer = null;
  };

  const release = () => {
    hide();
    if (!held) return;
    // A render meanwhile may have written a new one, which stands.
    if (!held.element.hasAttribute("title")) held.element.setAttribute("title", held.title);
    held = null;
  };

  const show = () => {
    timer = null;
    if (!held || !held.element.isConnected || repeatsItself(held.element, held.title)) return;
    // The words may have changed under the pointer (a countdown, a toggled button).
    const fresh = held.element.getAttribute("title");
    if (fresh) {
      held.title = fresh;
      held.element.removeAttribute("title");
    }
    const box = doc.createElement("div");
    box.className = "gloom-tooltip";
    box.setAttribute("role", "tooltip");
    box.textContent = held.title;
    doc.body.append(box);
    layer = box;
    const anchor = held.element.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = box;
    const { innerWidth, innerHeight } = doc.defaultView ?? window;
    const centre = anchor.width > WIDE_ANCHOR_PX ? pointer.x : anchor.left + anchor.width / 2;
    const left = Math.max(EDGE_PX, Math.min(centre - width / 2, innerWidth - width - EDGE_PX));
    const tall = anchor.height > 60;
    const below = (tall ? pointer.y + 12 : anchor.bottom) + GAP_PX;
    const above = (tall ? pointer.y : anchor.top) - GAP_PX - height;
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(below + height <= innerHeight - EDGE_PX ? below : Math.max(EDGE_PX, above))}px`;
    const { element, title } = held;
    timer = setTimeout(() => {
      timer = null;
      element.dispatchEvent(new CustomEvent(TOOLTIP_READ_EVENT, { detail: title }));
    }, READ_MS);
  };

  const over = (event: PointerEvent) => {
    pointer = { x: event.clientX, y: event.clientY };
    const target = event.target instanceof Element ? event.target : null;
    if (held && target && held.element.contains(target)) {
      // A titled part inside a titled whole has its own say.
      const inner = target.closest("[title]");
      if (!inner || !held.element.contains(inner)) return;
    }
    release();
    // Only a pointer at rest asks: a finger has no hover, and a drag is busy.
    if (event.pointerType === "touch" || event.buttons !== 0) return;
    const element = target?.closest("[title]") ?? null;
    const title = element?.getAttribute("title")?.trim();
    // An SVG's own <title> and a frame's name are not tooltips to redraw.
    // A ticker shows its card instead (ticker-hover-card.tsx).
    if (!element || !title || element.tagName === "IFRAME" || element.closest("[data-gloom-ticker]")) return;
    held = { element, title };
    element.removeAttribute("title");
    timer = setTimeout(show, performance.now() - lastShown < WARM_MS ? 0 : SHOW_DELAY_MS);
  };
  const move = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; };
  const leave = (event: PointerEvent) => { if (!event.relatedTarget) release(); };

  const options = { capture: true, passive: true } as const;
  doc.addEventListener("pointerover", over, options);
  doc.addEventListener("pointermove", move, options);
  doc.addEventListener("pointerout", leave, options);
  // A list elsewhere that scrolls itself (news arriving) leaves the tooltip alone.
  const scrolled = (event: Event) => {
    if (held && event.target instanceof Node && event.target.contains(held.element)) hide();
  };
  doc.addEventListener("scroll", scrolled, options);
  for (const type of ["pointerdown", "keydown", "wheel"] as const) doc.addEventListener(type, hide, options);
  doc.defaultView?.addEventListener("blur", release);
  return () => {
    release();
    doc.removeEventListener("pointerover", over, options);
    doc.removeEventListener("pointermove", move, options);
    doc.removeEventListener("pointerout", leave, options);
    doc.removeEventListener("scroll", scrolled, options);
    for (const type of ["pointerdown", "keydown", "wheel"] as const) doc.removeEventListener(type, hide, options);
    doc.defaultView?.removeEventListener("blur", release);
  };
}
