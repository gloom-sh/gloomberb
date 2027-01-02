import type { AppConfig, InterfaceStyle } from "../types/config";

/**
 * How the desktop and web app draws its parts, apart from the theme's colours: `flat` separates them with lines,
 * `raised` with depth. What can be pressed or moved stands out, what holds data, typing or the chosen value sits
 * in, and the rest is flat (styles.css, "Raised"). A terminal has no depth to draw, so there it changes nothing.
 */
export const INTERFACE_STYLES: readonly InterfaceStyle[] = ["flat", "raised"];
/** The fallback for an omitted style in saved configs. New profiles set their style in createNewProfileConfig. */
export const DEFAULT_INTERFACE_STYLE: InterfaceStyle = "flat";

/** On the document root while Raised is active, for the stylesheet. */
export const STYLE_ATTRIBUTE = "data-gloom-style";
/** The same among the root's variables, which are all the launch frame keeps (boot-frame-page.ts). */
export const STYLE_VARIABLE = "--gloom-style";

export function isInterfaceStyle(value: unknown): value is InterfaceStyle {
  return INTERFACE_STYLES.includes(value as InterfaceStyle);
}

/** Flat has always been stored by omitting the field. */
export function storedInterfaceStyle(value: unknown): InterfaceStyle | undefined {
  return isInterfaceStyle(value) && value !== DEFAULT_INTERFACE_STYLE ? value : undefined;
}

/** Change the style without changing the colour theme. */
export function withInterfaceStyle(config: AppConfig, style: InterfaceStyle): AppConfig {
  const { style: _previous, ...rest } = config;
  const stored = storedInterfaceStyle(style);
  return stored ? { ...rest, style: stored } : rest;
}

interface StyledRoot {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): void };
}

let previewed: InterfaceStyle | null = null;
let chosen: InterfaceStyle | undefined;

const previewListeners = new Set<() => void>();

/** Shows a style without choosing it; null goes back to the chosen one. */
export function previewInterfaceStyle(style: InterfaceStyle | null): void {
  if (previewed === style) return;
  previewed = style;
  drawStyle(previewed ?? chosen);
  for (const listener of previewListeners) listener();
}

/** The style being tried in the theme picker, for what a stylesheet cannot reach (useInterfaceStyle). */
export function previewedInterfaceStyle(): InterfaceStyle | null {
  return previewed;
}

export function subscribeInterfaceStylePreview(listener: () => void): () => void {
  previewListeners.add(listener);
  return () => previewListeners.delete(listener);
}

/** Draws the page in the chosen style, unless another is being previewed. */
export function syncInterfaceStyle(style: InterfaceStyle | undefined): void {
  chosen = style;
  drawStyle(previewed ?? chosen);
}

/** Does nothing in the terminal, which has no document. */
function drawStyle(style: InterfaceStyle | undefined): void {
  const root = (globalThis as { document?: { documentElement?: Partial<StyledRoot> } }).document?.documentElement;
  if (!root?.getAttribute || !root.setAttribute || !root.removeAttribute || !root.style) return;
  const stored = storedInterfaceStyle(style);
  if ((root.getAttribute(STYLE_ATTRIBUTE) ?? undefined) === stored) return;
  if (stored) {
    root.setAttribute(STYLE_ATTRIBUTE, stored);
    root.style.setProperty(STYLE_VARIABLE, stored);
  } else {
    root.removeAttribute(STYLE_ATTRIBUTE);
    root.style.removeProperty(STYLE_VARIABLE);
  }
}
