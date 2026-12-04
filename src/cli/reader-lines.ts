/**
 * The pane's words as a reader takes them, a line each, for a rendered-view
 * report of a pane that is not a table (`fn DES`): what one line of the pane
 * says joined as it reads, a labelled value as `Label: value`, a range as
 * `Day Range: SGD66.35 to SGD67.18`, and an icon by its label (`20m delayed`).
 * The pane's chrome is left out: its title bar and tab strip (the report
 * names the open tab), buttons, a chart's drawing (its legend stays) and the
 * footer, which the report's source line says. Self-contained so the
 * screenshot runner can evaluate it in the browser.
 */
export function readReaderLines(root: HTMLElement): string[] {
  const view = root.ownerDocument.defaultView!;
  const chrome = [
    "button", '[role="tablist"]', '[data-gloom-role="tab-list"]', '[data-gloom-role="pane-header"]',
    '[data-gloom-role="pane-footer"]', '[data-gloom-role="pane-footer-notes"]', '[aria-hidden="true"]',
    "svg", "canvas", "img", "video", "input", "textarea", "select",
  ].join(", ");
  // A chart says what its legend and an empty chart's message say; its axes' ticks and tools are drawing.
  const chartWords = '[data-gloom-role="composite-chart-legend"], [data-gloom-role="composite-chart-empty"]';
  const pairs = '[data-gloom-ui="key-value-row"], [data-gloom-role="stat-grid-cell"]';
  const clean = (text: string | null | undefined) => (text ?? "").replace(/[\s ]+/g, " ").trim();
  const units: Array<{ top: number; bottom: number; left: number; right: number; text: string; own: boolean }> = [];
  const shown = (element: Element) => {
    const style = view.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) !== 0;
  };
  const add = (rect: DOMRect | undefined, text: string, own: boolean) => {
    if (!rect || rect.width <= 0 || rect.height <= 0 || !text) return;
    units.push({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, text, own });
  };
  // What an element says once its chrome is left out, its parts joined as `innerText` would.
  const said = (element: HTMLElement): string[] => {
    // A wrapper of one box (a figure that opens its function) says what the box holds.
    let parts: Element = element;
    while (parts.children.length === 1 && parts.firstElementChild instanceof HTMLElement && clean(parts.firstElementChild.innerText) === clean((parts as HTMLElement).innerText)) {
      parts = parts.firstElementChild;
    }
    return Array.from(parts.children)
      .filter((child) => child instanceof HTMLElement && shown(child) && !child.matches(chrome))
      .map((child) => clean((child as HTMLElement).innerText))
      .filter(Boolean);
  };
  const visit = (node: Node): void => {
    if (node.nodeType === 3) {
      const text = clean(node.textContent);
      if (!text) return;
      const range = root.ownerDocument.createRange();
      range.selectNodeContents(node);
      add(Array.from(range.getClientRects()).find((rect) => rect.width > 0 && rect.height > 0), text, false);
      return;
    }
    if (!(node instanceof HTMLElement) || !shown(node)) return;
    const label = node.getAttribute("aria-label");
    if (node.getAttribute("role") === "img" && label) {
      add(node.getBoundingClientRect(), clean(label), false);
      return;
    }
    if (node.matches(chrome)) return;
    if (node.getAttribute("data-gloom-role") === "composite-chart") {
      Array.from(node.querySelectorAll(chartWords)).forEach(visit);
      return;
    }
    if (node.matches(pairs)) {
      const parts = said(node);
      const text = parts.length > 1 ? `${parts[0]}: ${parts.slice(1).join(" ")}` : clean(node.innerText);
      add(node.getBoundingClientRect(), text, true);
      return;
    }
    // A grid under a header row reads a line a row, each figure named by its column (`Venue: Hyperliquid, Mark: 149.57
    // USDC, Premium: -0.66%`): its cells set two spaces apart read as one run of words otherwise.
    if (node.matches('[data-gloom-ui="column-grid"][data-gloom-header="first-row"]')) {
      const [head, ...body] = Array.from(node.children).filter((row) => row.getAttribute("data-gloom-ui") === "column-grid-row");
      const cellsOf = (row: Element) => Array.from(row.children)
        .filter((cell): cell is HTMLElement => cell instanceof HTMLElement && shown(cell) && cell.hasAttribute("data-gloom-column"))
        .map((cell) => ({ column: cell.getAttribute("data-gloom-column")!, text: clean(cell.innerText), rect: cell.getBoundingClientRect() }));
      const names = new Map((head ? cellsOf(head) : []).map((cell) => [cell.column, cell.text]));
      for (const row of body) {
        const cells = cellsOf(row).filter((cell) => cell.text && cell.rect.width > 0);
        if (!cells.length) continue;
        const text = cells.map((cell) => names.get(cell.column) ? `${names.get(cell.column)}: ${cell.text}` : cell.text).join(", ");
        const rect = { top: Math.min(...cells.map((cell) => cell.rect.top)), bottom: Math.max(...cells.map((cell) => cell.rect.bottom)),
          left: Math.min(...cells.map((cell) => cell.rect.left)), right: Math.max(...cells.map((cell) => cell.rect.right)) };
        units.push({ ...rect, text, own: true });
      }
      return;
    }
    if (node.getAttribute("data-gloom-role") === "range-row") {
      const [name, low, high, ...rest] = said(node);
      const text = high ? `${name}: ${low} to ${high}${rest.length ? ` (${rest.join(", ")})` : ""}` : [name, low].filter(Boolean).join(": ");
      add(node.getBoundingClientRect(), text, true);
      return;
    }
    Array.from(node.childNodes).forEach(visit);
  };
  visit(root);
  const lines: string[] = [];
  let line: (typeof units)[number] | null = null;
  for (const unit of units) {
    // On the line before: beside it, a word's gap apart or a column's (`1M -8.61% from 30 Oct, 3M -13.11% from 1 Sep`).
    const middle = (unit.top + unit.bottom) / 2;
    if (line && !line.own && !unit.own && middle > line.top && middle < line.bottom && unit.left >= line.right - 1) {
      const cell = (line.right - line.left) / Math.max(1, line.text.length);
      line.text += unit.left - line.right > cell * 2.5 ? `, ${unit.text}` : ` ${unit.text}`;
      line.right = unit.right;
      lines[lines.length - 1] = line.text;
      continue;
    }
    line = { ...unit };
    lines.push(unit.text);
  }
  return lines;
}
