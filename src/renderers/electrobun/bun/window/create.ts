import { BrowserWindow } from "electrobun/bun";
import { TITLEBAR_OVERLAY_HEIGHT_PX } from "../../../../components/layout/titlebar-overlay";
import { measurePerf } from "../../../../utils/perf-marks";
import { trackWindowAttention } from "./attention";
import {
  applyNativeWindowFrame,
  applyWindowMoveEvent,
  applyWindowResizeEvent,
  updateWindowFrameCache,
  type WindowMoveEvent,
  type WindowResizeEvent,
} from "./events";
import type { WindowFrame, WindowMinimumSize } from "./frame";
import { drawWindowsAtDisplayRate } from "./macos-frame-rate";
import { applyNativeMinimumSize } from "./native-min-size";
import { applyWindowsCustomChrome } from "./windows-custom-chrome";
import { applyWindowsWindowIcon } from "./windows-icons";
import { fitPageToClientArea, windowsBootBackground } from "./windows-native";

type DesktopTitleBarStyle = "default" | "hidden" | "hiddenInset";
type DesktopWindowStyleMask = {
  Borderless?: boolean;
  Closable?: boolean;
  Miniaturizable?: boolean;
  Titled?: boolean;
  FullSizeContentView?: boolean;
};

/** No native title bar: the header is the title bar. */
function desktopTitleBarStyle(): DesktopTitleBarStyle {
  return process.platform === "linux" ? "hidden" : "hiddenInset";
}

function desktopWindowStyleMask(): DesktopWindowStyleMask {
  if (process.platform !== "win32") return {};
  return {
    Borderless: true,
    Closable: false,
    Miniaturizable: false,
    Titled: false,
    FullSizeContentView: true,
  };
}

const APP_VIEW_URL = "views://mainview/index.html";

/**
 * Electrobun's Windows webview takes a page load that starts while Ctrl is down for a Ctrl+click on a
 * link: it cancels the load and asks for a new window instead.
 */
function loadAgainWhenTakenForCtrlClick(window: BrowserWindow): void {
  (window.webview as { on: (name: string, handler: (event: unknown) => void) => void }).on("new-window-open", (event) => {
    const detail = (event as { data?: { detail?: { url?: unknown } } }).data?.detail;
    if (detail?.url === APP_VIEW_URL) window.webview.loadURL(APP_VIEW_URL);
  });
}

interface AppWindowOptions {
  title: string;
  /** Already normalized to at least `minSize`. */
  frame: WindowFrame;
  rpc: NonNullable<ConstructorParameters<typeof BrowserWindow>[0]>["rpc"];
  minSize: WindowMinimumSize;
  /** Runs after each move or resize has been applied to the cached frame. */
  onFrameChange?: () => void;
  /** Script run in the page before its own. */
  preload?: string;
  /** The saved main window theme, available before the app loads its config. */
  bootStyle?: string;
}

/**
 * Opens a window on the app view with this platform's chrome and icon, keeps its cached frame current
 * as it moves, and holds it to `minSize`: the system does while it is resized, and a resize that still ends under it is undone.
 */
export function createAppWindow({ title, frame, rpc, minSize, onFrameChange, preload, bootStyle }: AppWindowOptions): BrowserWindow {
  drawWindowsAtDisplayRate();
  // Opening a window waits on the native layer, the webview's creation included.
  const window = measurePerf("native.window.create", () => new BrowserWindow({
    title,
    frame,
    url: APP_VIEW_URL,
    ...(preload ? { preload } : {}),
    renderer: "native",
    ...(process.platform === "win32" ? { beforeWebview: windowsBootBackground(bootStyle) } : {}),
    rpc,
    styleMask: desktopWindowStyleMask(),
    titleBarStyle: desktopTitleBarStyle(),
    navigationRules: JSON.stringify(["views://*"]),
    sandbox: false,
  }));
  if (process.platform === "darwin") {
    // AppKit's 14-point buttons share the command field's center line, with equal top and left insets.
    const inset = (TITLEBAR_OVERLAY_HEIGHT_PX - 14) / 2;
    window.setWindowButtonPosition(inset, inset);
  }
  applyWindowsWindowIcon(title);
  applyWindowsCustomChrome(title);
  applyNativeMinimumSize(window, minSize);
  if (process.platform === "win32") {
    loadAgainWhenTakenForCtrlClick(window);
    // The page exists once it has loaded; until then there is nothing to fit.
    window.webview.on("dom-ready", () => {
      const handle = window.ptr;
      if (handle) fitPageToClientArea(handle);
    });
  }
  updateWindowFrameCache(window, frame, minSize);
  trackWindowAttention(window);
  const readsNativeFrame = process.platform === "win32";
  (window as any).on?.("move", (event: WindowMoveEvent) => {
    if (readsNativeFrame) {
      if (!applyNativeWindowFrame(window, minSize)) return;
    } else {
      applyWindowMoveEvent(window, event);
    }
    onFrameChange?.();
  });
  (window as any).on?.("resize", (event: WindowResizeEvent) => {
    if (readsNativeFrame) {
      if (!applyNativeWindowFrame(window, minSize)) return;
    } else {
      applyWindowResizeEvent(window, event, minSize);
    }
    onFrameChange?.();
  });
  return window;
}
