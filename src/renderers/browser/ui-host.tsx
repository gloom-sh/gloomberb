/** @jsxImportSource react */
import type { RendererHost, UiHost } from "../../ui/host";
import { safeExternalUrl } from "../../utils/external-url";
import { desktopAppOpensLinks } from "../../utils/platform";
import { createDomUiHost } from "../dom/dom-ui-host";
import { subscribeBrowserAppActivity } from "./activity";
import { browserNotifications } from "./notifications";

export const browserUiHost: UiHost = createDomUiHost("browser", {
  nativePaneChrome: true,
  titleBarOverlay: true,
  nativeWindowChrome: false,
  nativeContextMenu: false,
  publicSharing: true,
});

const DESKTOP_APP_FRAME_ID = "gloom-desktop-app-link";

/**
 * Opens a `gloomberb://` link from a frame nobody sees, never from the page:
 * Chrome and Firefox fire `beforeunload` on a page that navigates to an app's
 * link, which this app takes for its own end (native-renderer.ts), and Safari
 * puts up "address is invalid" over a page whose link no app answers. In a
 * frame an unanswered link does nothing at all. The Worker's `frame-src`
 * names the scheme for it. The frame stays until the next link replaces it:
 * the browser's "Open Gloom?" question belongs to it.
 */
function openInDesktopApp(link: string): void {
  if (!link.startsWith("gloomberb://")) return;
  document.getElementById(DESKTOP_APP_FRAME_ID)?.remove();
  const frame = document.createElement("iframe");
  frame.id = DESKTOP_APP_FRAME_ID;
  frame.style.display = "none";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.src = link;
  document.body.appendChild(frame);
}

export const browserRendererHost: RendererHost = {
  supportsNativeDesktopNotifications: false,
  requestExit() {},
  canExit: false,
  notify() {},
  notifyInBackground: browserNotifications.notify,
  subscribeAppActivity: subscribeBrowserAppActivity,
  async openExternal(rawUrl) {
    const url = safeExternalUrl(rawUrl);
    if (!url) return;
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (opened) opened.opener = null;
  },
  ...(desktopAppOpensLinks() ? { openInDesktopApp } : {}),
  async copyText(text) {
    await navigator.clipboard.writeText(text);
  },
  async readText() {
    return navigator.clipboard.readText();
  },
  async saveTextFile({ name, text, mimeType }) {
    const url = URL.createObjectURL(new Blob([text], { type: mimeType }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return `Downloads/${name}`;
  },
  async copyPngImage(pngBase64) {
    const ClipboardItemCtor = globalThis.ClipboardItem;
    if (!ClipboardItemCtor || !navigator.clipboard.write) {
      throw new Error("Image clipboard is unavailable in this browser.");
    }
    const bytes = Uint8Array.from(atob(pngBase64), (char) => char.charCodeAt(0));
    await navigator.clipboard.write([
      new ClipboardItemCtor({ "image/png": new Blob([bytes], { type: "image/png" }) }),
    ]);
  },
};
