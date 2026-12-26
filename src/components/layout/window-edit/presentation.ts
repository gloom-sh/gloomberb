import {
  getDockLeafLayouts,
  getDockResizeTargets,
  simulateDrop,
  type DockGeometryOptions,
  type FloatingRect,
  type FloatingResizeCorner,
  type LayoutBounds,
} from "../../../layout/pane-manager";
import { scopedTemplate, scopedText } from "../../../i18n/scoped-display";
import { sentenceReader } from "../../../i18n/sentences";
import {
  leafDropTarget,
  normalizeWindowEditFocus,
  pathKey,
  type WindowEditDockMovePosition,
  type WindowEditState,
} from "./mode";

export interface WindowEditDockMovePreview {
  targetId: string;
  position: WindowEditDockMovePosition;
  rect: LayoutBounds;
}

const SCOPE = "window mode:";
const text = (english: string) => scopedText(SCOPE, english);
const template = (english: string, params: Record<string, string | number>) => scopedTemplate(SCOPE, english, params);
/** What the mode answers a key it cannot follow, with the word that changes. */
const readNotice = sentenceReader(["No pane {position}", "Use {axis} for selected divider"]);

function noticeText(notice: string): string {
  const read = readNotice(notice);
  if (!read) return text(notice);
  return template(read.template, Object.fromEntries(Object.entries(read.params).map(([name, word]) => [name, text(word)])));
}

function windowEditLabel(state: WindowEditState, bounds: LayoutBounds, dockGeometryOptions: DockGeometryOptions): string {
  const focus = normalizeWindowEditFocus(state.focus, state.previewLayout, state.paneId, state.mode, bounds, dockGeometryOptions);
  if (state.mode === "move") return text("WINDOW MOVE");
  if (focus.kind === "floating-resize") return template("WINDOW RESIZE {corner}", { corner: text(focus.corner) });
  if (focus.kind !== "dock-resize") return text("WINDOW RESIZE no handles");
  const targets = getDockResizeTargets(state.previewLayout, state.paneId, bounds, dockGeometryOptions);
  const index = targets.findIndex((target) => pathKey(target.path) === focus.pathKey);
  return template("WINDOW RESIZE divider {index}/{count}", { index: Math.max(1, index + 1), count: Math.max(1, targets.length) });
}

export function windowEditStatusLine(
  state: WindowEditState,
  title: string,
  bounds: LayoutBounds,
  dockGeometryOptions: DockGeometryOptions,
  targetTitle?: string,
): string {
  const target = state.mode === "move" && state.focus.kind === "dock-move" && targetTitle
    ? ` -> ${targetTitle} ${text(state.focus.position)}`
    : "";
  const notice = state.notice ? ` · ${noticeText(state.notice)}` : "";
  return `${windowEditLabel(state, bounds, dockGeometryOptions)}${notice} · ${title}${target}`;
}

/**
 * The keys window mode answers to, most needed first: how to leave comes
 * before how to move, so a narrow banner or panel that cuts the list short
 * still says it. Callers supply configured direction labels; Tab stands for w too.
 */
export function windowEditHelpItems(state: WindowEditState, pending: boolean, directions = "arrows"): string[] {
  const leave = pending ? [text("Enter apply"), text("Esc cancel")] : [text("Esc exit")];
  const snap = [text("1-4 quarter"), text("5-8 half")];
  const arrows = (english: string) => template(english, { directions: text(directions) });
  if (state.mode === "move") {
    if (state.focus.kind === "dock-move") {
      return [...leave, arrows("{directions} side"), text("Tab target"), text("m window"), text("d float"), text("r resize"), ...snap];
    }
    const floating = state.previewLayout.floating.some((entry) => entry.instanceId === state.paneId);
    return floating
      ? [...leave, arrows("{directions} move"), text("Shift fast"), text("Tab window"), text("d layout"), text("r resize"), ...snap]
      : [...leave, arrows("{directions} target"), text("Tab window"), text("d float"), text("r resize"), ...snap];
  }
  if (state.focus.kind === "floating-resize") {
    return [...leave, arrows("{directions} resize"), text("Shift fast"), text("Tab corner"), text("w window"), text("m move")];
  }
  return [...leave, arrows("{directions} divider"), text("Shift fast"), text("Tab divider"), text("w window"), text("m move")];
}

export function windowEditHelpText(state: WindowEditState, pending: boolean, directions = "arrows"): string {
  return windowEditHelpItems(state, pending, directions).join("  ");
}

export function resolveWindowEditDockMovePreview(
  state: WindowEditState | null,
  bounds: LayoutBounds,
  dockGeometryOptions: DockGeometryOptions,
): WindowEditDockMovePreview | null {
  if (!state || state.mode !== "move" || state.focus.kind !== "dock-move") return null;
  const focus = state.focus;
  const leaves = getDockLeafLayouts(state.previewLayout, bounds, dockGeometryOptions);
  const selectedDocked = leaves.some((leaf) => leaf.instanceId === state.paneId);
  const targetDocked = leaves.some((leaf) => leaf.instanceId === focus.targetId && leaf.instanceId !== state.paneId);
  if (!selectedDocked || !targetDocked) return null;

  const simulation = simulateDrop(
    state.previewLayout,
    state.paneId,
    leafDropTarget(focus.targetId, focus.position),
    bounds,
    dockGeometryOptions,
  );
  if (!simulation.previewRect) return null;
  return {
    targetId: focus.targetId,
    position: focus.position,
    rect: simulation.previewRect,
  };
}

export function getFloatingResizeCornerPosition(rect: FloatingRect, corner: FloatingResizeCorner): { x: number; y: number; marker: string } {
  switch (corner) {
    case "top-left":
      return { x: rect.x, y: rect.y, marker: "◤" };
    case "top-right":
      return { x: rect.x + rect.width - 1, y: rect.y, marker: "◥" };
    case "bottom-left":
      return { x: rect.x, y: rect.y + rect.height - 1, marker: "◣" };
    case "bottom-right":
      return { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1, marker: "◢" };
  }
}
