/// <reference lib="dom" />

/** Screenshot branding for the DOM renderers. */
const SCREENSHOT_WATERMARK_ATTRIBUTE = "data-gloom-screenshot";

export const CHART_WATERMARK_ROLE = "chart-watermark";

export function isScreenshotWatermarkVisible(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute(SCREENSHOT_WATERMARK_ATTRIBUTE) === "true";
}

export function setScreenshotWatermarkVisible(visible: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (visible) root.setAttribute(SCREENSHOT_WATERMARK_ATTRIBUTE, "true");
  else root.removeAttribute(SCREENSHOT_WATERMARK_ATTRIBUTE);
}
