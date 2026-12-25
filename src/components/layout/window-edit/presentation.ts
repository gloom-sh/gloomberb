import {
  getDockLeafLayouts,
  getDockResizeTargets,
  simulateDrop,
  type DockGeometryOptions,
  type FloatingRect,
  type FloatingResizeCorner,
  type LayoutBounds,
} from "../../../layout/pane-manager";
import {
  leafDropTarget,
  normalizeWindowEditFocus,
  pathKey,
  type WindowEditDockMovePosition,
  type WindowEditState,
} from "./mode";
import { getLanguage, type AppLanguage } from "../../../i18n";

export interface WindowEditDockMovePreview {
  targetId: string;
  position: WindowEditDockMovePosition;
  rect: LayoutBounds;
}

function windowEditLabel(
  state: WindowEditState,
  bounds: LayoutBounds,
  dockGeometryOptions: DockGeometryOptions,
  language: AppLanguage,
): string {
  const focus = normalizeWindowEditFocus(state.focus, state.previewLayout, state.paneId, state.mode, bounds, dockGeometryOptions);
  if (state.mode === "move") return language === "zh-CN" ? "移动窗口" : "WINDOW MOVE";
  if (focus.kind === "floating-resize") return language === "zh-CN"
    ? `调整窗口大小（${cornerText(focus.corner)}）`
    : `WINDOW RESIZE ${focus.corner}`;
  if (focus.kind !== "dock-resize") return language === "zh-CN" ? "调整窗口大小（无控制点）" : "WINDOW RESIZE no handles";
  const targets = getDockResizeTargets(state.previewLayout, state.paneId, bounds, dockGeometryOptions);
  const index = targets.findIndex((target) => pathKey(target.path) === focus.pathKey);
  return language === "zh-CN"
    ? `调整窗口大小（分隔条 ${Math.max(1, index + 1)}/${Math.max(1, targets.length)}）`
    : `WINDOW RESIZE divider ${Math.max(1, index + 1)}/${Math.max(1, targets.length)}`;
}

function cornerText(corner: FloatingResizeCorner): string {
  return corner === "top-left" ? "左上" : corner === "top-right" ? "右上"
    : corner === "bottom-left" ? "左下" : "右下";
}

function windowPositionText(position: WindowEditDockMovePosition): string {
  return position === "left" ? "左" : position === "right" ? "右" : position === "above" ? "上方" : "下方";
}

function windowEditNoticeText(notice: string, language: AppLanguage): string {
  if (language !== "zh-CN") return notice;
  const noPane = /^No pane (.+)$/.exec(notice);
  if (noPane) return `${noPane[1] === "left" ? "左" : noPane[1] === "right" ? "右" : noPane[1] === "above" ? "上" : noPane[1] === "below" ? "下" : noPane[1]}方向没有面板`;
  const axis = /^Use (.+) for selected divider$/.exec(notice);
  if (axis) return `所选分隔条请使用 ${axis[1] === "left/right" ? "左/右" : axis[1] === "up/down" ? "上/下" : axis[1]}`;
  if (notice === "No divider to resize") return "没有可调整的分隔条";
  return notice;
}

export function windowEditStatusLine(
  state: WindowEditState,
  title: string,
  bounds: LayoutBounds,
  dockGeometryOptions: DockGeometryOptions,
  targetTitle?: string,
  language: AppLanguage = getLanguage(),
): string {
  const target = state.mode === "move" && state.focus.kind === "dock-move" && targetTitle
    ? ` -> ${targetTitle} ${language === "zh-CN" ? windowPositionText(state.focus.position) : state.focus.position}`
    : "";
  const notice = state.notice ? ` · ${windowEditNoticeText(state.notice, language)}` : "";
  return `${windowEditLabel(state, bounds, dockGeometryOptions, language)}${notice} · ${title}${target}`;
}

/**
 * The keys window mode answers to, most needed first: how to leave comes
 * before how to move, so a narrow banner or panel that cuts the list short
 * still says it. Callers supply configured direction labels; Tab stands for w too.
 */
export function windowEditHelpItems(
  state: WindowEditState,
  pending: boolean,
  directions = "arrows",
  language: AppLanguage = getLanguage(),
): string[] {
  if (language === "zh-CN") {
    const z = (text: string) => windowEditHelpChinese(text, directions);
    const leave = pending ? ["Enter 应用", "Esc 取消"] : ["Esc 退出"];
    const snap = ["1-4 四分之一", "5-8 一半"];
    if (state.mode === "move") {
      if (state.focus.kind === "dock-move") {
        return [...leave, z(`${directions} side`), "Tab：目标", "m：窗口", "d：浮动", "r：缩放", ...snap];
      }
      const floating = state.previewLayout.floating.some((entry) => entry.instanceId === state.paneId);
      return floating
        ? [...leave, z(`${directions} move`), "Shift：快速", "Tab：窗口", "d：布局", "r：缩放", ...snap]
        : [...leave, z(`${directions} target`), "Tab：窗口", "d：浮动", "r：缩放", ...snap];
    }
    if (state.focus.kind === "floating-resize") {
      return [...leave, z(`${directions} resize`), "Shift：快速", "Tab：角", "w：窗口", "m：移动"];
    }
    return [...leave, z(`${directions} divider`), "Shift：快速", "Tab：分隔条", "w：窗口", "m：移动"];
  }
  const leave = pending ? ["Enter apply", "Esc cancel"] : ["Esc exit"];
  const snap = ["1-4 quarter", "5-8 half"];
  if (state.mode === "move") {
    if (state.focus.kind === "dock-move") {
      return [...leave, `${directions} side`, "Tab target", "m window", "d float", "r resize", ...snap];
    }
    const floating = state.previewLayout.floating.some((entry) => entry.instanceId === state.paneId);
    return floating
      ? [...leave, `${directions} move`, "Shift fast", "Tab window", "d layout", "r resize", ...snap]
      : [...leave, `${directions} target`, "Tab window", "d float", "r resize", ...snap];
  }
  if (state.focus.kind === "floating-resize") {
    return [...leave, `${directions} resize`, "Shift fast", "Tab corner", "w window", "m move"];
  }
  return [...leave, `${directions} divider`, "Shift fast", "Tab divider", "w window", "m move"];
}

function windowEditHelpChinese(text: string, directions: string): string {
  if (text === `${directions} side`) return `${directions === "arrows" ? "方向键" : directions}：侧边`;
  if (text === `${directions} move`) return `${directions === "arrows" ? "方向键" : directions}：移动`;
  if (text === `${directions} target`) return `${directions === "arrows" ? "方向键" : directions}：目标`;
  if (text === `${directions} resize`) return `${directions === "arrows" ? "方向键" : directions}：缩放`;
  if (text === `${directions} divider`) return `${directions === "arrows" ? "方向键" : directions}：分隔条`;
  return text;
}

export function windowEditHelpText(
  state: WindowEditState,
  pending: boolean,
  directions = "arrows",
  language: AppLanguage = getLanguage(),
): string {
  return windowEditHelpItems(state, pending, directions, language).join("  ");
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
