import { ScrollBoxRenderable, TextBufferRenderable, type Renderable } from "@opentui/core";

/**
 * Content the terminal draws past the bottom of a box that cuts it off, where
 * no scroll box between the two can bring it into view: rows a reader can
 * never reach. A scroll box's own rows count too, when a box around it is
 * shorter than the content it would show.
 */
export interface UnreachableContent {
  /** Rows past the bottom of the box that cuts them. */
  rows: number;
  /** The first words of what is cut, to find it by. */
  text: string;
  /** Renderable ids from the root down, for the box that cuts it. */
  path: string;
}

interface ClipFrame {
  kind: "scroll" | "clip";
  bottom: number;
  node: Renderable;
}

function nodeName(node: Renderable): string {
  const id = node.id;
  // Ids the renderer makes up say nothing; the class says what kind of box it is.
  return /^\d+$|^(box|text|scrollbox|renderable)-?\d*$/i.test(id) ? node.constructor.name : id;
}

function pathOf(node: Renderable): string {
  const names: string[] = [];
  for (let current: Renderable | null = node; current && names.length < 6; current = current.parent) names.unshift(nodeName(current));
  return names.join(" > ");
}

function textOf(node: Renderable): string {
  if (node instanceof TextBufferRenderable) return node.plainText;
  let text = "";
  for (const child of node.getChildren()) {
    if (text.length > 60) break;
    text += ` ${textOf(child)}`;
  }
  return text;
}

/**
 * Where a node can still be read: the lowest bottom edge of the boxes that
 * clip it, up to the nearest scroll box. Null when that scroll box comes
 * first, so scrolling reaches all of it.
 */
function reachBottom(frames: readonly ClipFrame[]): { bottom: number; node: Renderable } | null {
  let cut: { bottom: number; node: Renderable } | null = null;
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index]!;
    if (frame.kind === "scroll") break;
    if (!cut || frame.bottom < cut.bottom) cut = { bottom: frame.bottom, node: frame.node };
  }
  return cut;
}

/**
 * Every run of text and every scroll box under `root` that ends below the
 * box cutting it off. `screenHeight` is the bottom edge of the root itself,
 * the screen the renderer draws to.
 */
export function findUnreachableContent(root: Renderable, screenHeight: number): UnreachableContent[] {
  const found: UnreachableContent[] = [];
  const frames: ClipFrame[] = [{ kind: "clip", bottom: screenHeight, node: root }];

  const report = (node: Renderable, top: number, bottom: number) => {
    const cut = reachBottom(frames);
    if (!cut) return;
    const rows = bottom - Math.max(top, cut.bottom);
    if (rows < 1) return;
    found.push({ rows, text: textOf(node).replace(/\s+/g, " ").trim().slice(0, 60), path: pathOf(cut.node) });
  };

  const visit = (node: Renderable) => {
    if (!node.visible || node.height <= 0 || node.width <= 0) return;
    if (node instanceof ScrollBoxRenderable) {
      // The rows it shows once scrolled to its end: all of its viewport, or its content when that is shorter.
      const { viewport, content } = node;
      const shown = Math.min(viewport.height, node.scrollHeight);
      if (shown > 0) report(node, viewport.y, viewport.y + shown);
      // Its content grows with what it holds when it scrolls down; one that
      // only scrolls sideways is held to the viewport and cuts the rest.
      frames.push({ kind: "scroll", bottom: viewport.y + viewport.height, node });
      frames.push({ kind: "clip", bottom: content.y + content.height, node: content });
      for (const child of content.getChildren()) visit(child);
      frames.length -= 2;
      return;
    }
    if (node instanceof TextBufferRenderable) {
      if (node.plainText.trim()) report(node, node.y, node.y + node.height);
      return;
    }
    const clips = node.overflow !== "visible";
    if (clips) frames.push({ kind: "clip", bottom: node.y + node.height, node });
    for (const child of node.getChildren()) visit(child);
    if (clips) frames.pop();
  };

  visit(root);
  return found;
}
