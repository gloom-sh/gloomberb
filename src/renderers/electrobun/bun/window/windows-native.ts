import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import type { DesktopWindowResizeEdge } from "../../shared/protocol";
import { parseHex } from "../../../../theme/color-utils";
import { DEFAULT_THEME, getTheme } from "../../../../theme/themes";
import { logFailure } from "../../../../utils/log-failure";

const WINDOWS_HANDLE_MAX_ATTEMPTS = 20;
const WINDOWS_HANDLE_RETRY_DELAY_MS = 100;

export type Win32 = ReturnType<typeof loadWin32>;

let cachedWin32: Win32 | null | undefined;

function loadWin32() {
  return dlopen("user32.dll", {
    FindWindowW: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.ptr,
    },
    GetWindowThreadProcessId: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    LoadImageW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.int, FFIType.int, FFIType.u32],
      returns: FFIType.ptr,
    },
    SendMessageW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.ptr],
      returns: FFIType.ptr,
    },
    RedrawWindow: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
      returns: FFIType.bool,
    },
    SetClassLongPtrW: {
      args: [FFIType.ptr, FFIType.int, FFIType.ptr],
      returns: FFIType.ptr,
    },
    GetWindowLongPtrW: {
      args: [FFIType.ptr, FFIType.int],
      returns: FFIType.i64,
    },
    SetWindowLongPtrW: {
      args: [FFIType.ptr, FFIType.int, FFIType.i64],
      returns: FFIType.i64,
    },
    SetWindowPos: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.int, FFIType.int, FFIType.int, FFIType.int, FFIType.u32],
      returns: FFIType.bool,
    },
    GetCursorPos: {
      args: [FFIType.ptr],
      returns: FFIType.bool,
    },
    GetClientRect: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.bool,
    },
    PostMessageW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.i64],
      returns: FFIType.bool,
    },
    SendMessageTimeoutW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.i64, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.i64,
    },
    GetGUIThreadInfo: {
      args: [FFIType.u32, FFIType.ptr],
      returns: FFIType.bool,
    },
    GetAsyncKeyState: {
      args: [FFIType.int],
      returns: FFIType.i16,
    },
    IsZoomed: {
      args: [FFIType.ptr],
      returns: FFIType.bool,
    },
  });
}

function win32OrNull(): Win32 | null {
  if (process.platform !== "win32") return null;
  if (cachedWin32 !== undefined) return cachedWin32;

  try {
    cachedWin32 = loadWin32();
  } catch (error) {
    logFailure("desktop-native", "Could not load the Windows native library")(error);
    cachedWin32 = null;
  }
  return cachedWin32;
}

const WM_SIZE = 0x0005;

/** Electrobun opens a window's page at the size of the whole window and fits it to the client area on each WM_SIZE. */
export function fitPageToClientArea(windowHandle: Pointer): boolean {
  const win32 = win32OrNull();
  if (!win32) return false;
  const client = new Int32Array(4);
  if (!win32.symbols.GetClientRect(windowHandle, ptr(client))) return false;
  const size = (((client[3]! - client[1]!) & 0xffff) << 16) | ((client[2]! - client[0]!) & 0xffff);
  return win32.symbols.PostMessageW(windowHandle, WM_SIZE, 0n, BigInt(size >>> 0));
}

const WM_NCLBUTTONDOWN = 0x00a1;
const WM_LBUTTONUP = 0x0202;
const VK_LBUTTON = 0x01;
const VK_RBUTTON = 0x02;
const WM_CANCELMODE = 0x001f;
const SMTO_ABORTIFHUNG = 0x0002;
const RELEASE_MOUSE_TIMEOUT_MS = 200;
const HTCAPTION = 2;
/** HTTOP, HTTOPLEFT, HTTOPRIGHT. */
const TOP_EDGE_HIT_TESTS: Record<DesktopWindowResizeEdge, number> = { top: 12, "top-left": 13, "top-right": 14 };
/** GUITHREADINFO on 64-bit Windows: two DWORDs, six window handles, a RECT. */
const GUI_THREAD_INFO_SIZE = 72;
const GUI_THREAD_INFO_CAPTURE_OFFSET = 24;
const GUI_INMOVESIZE = 0x2;
/** How long a posted press can take to start the window's move or size loop, and how often to look at it. */
const MOVE_START_TIMEOUT_MS = 1_000;
const MOVE_POLL_MS = 25;

/** The window holding the mouse on `windowHandle`'s thread, if any, and whether a window there is being moved or resized. */
function mouseOnThreadOf(win32: Win32, windowHandle: Pointer): { capture: Pointer | null; moving: boolean } {
  const thread = win32.symbols.GetWindowThreadProcessId(windowHandle, null);
  const info = new DataView(new ArrayBuffer(GUI_THREAD_INFO_SIZE));
  info.setUint32(0, GUI_THREAD_INFO_SIZE, true);
  if (!thread || !win32.symbols.GetGUIThreadInfo(thread, ptr(info))) return { capture: null, moving: false };
  const capture = Number(info.getBigUint64(GUI_THREAD_INFO_CAPTURE_OFFSET, true));
  return { capture: capture ? capture as Pointer : null, moving: (info.getUint32(4, true) & GUI_INMOVESIZE) !== 0 };
}

/** Whether a mouse button is down now. The right one counts: it is the first button when they are swapped. */
function mouseButtonDown(win32: Win32): boolean {
  return [VK_LBUTTON, VK_RBUTTON].some((key) => win32.symbols.GetAsyncKeyState(key) < 0);
}

/**
 * Ends a move or resize whose button is up. The page's process can be the one told that it came up,
 * and the window would then follow the pointer until the next click.
 */
function endMoveWithButton(win32: Win32, windowHandle: Pointer, waited = 0): void {
  setTimeout(() => {
    const { moving } = mouseOnThreadOf(win32, windowHandle);
    if (moving && !mouseButtonDown(win32)) win32.symbols.PostMessageW(windowHandle, WM_LBUTTONUP, 0n, 0n);
    // Once it has begun, for as long as it lasts.
    else if (moving) endMoveWithButton(win32, windowHandle, MOVE_START_TIMEOUT_MS);
    else if (waited < MOVE_START_TIMEOUT_MS) endMoveWithButton(win32, windowHandle, waited + MOVE_POLL_MS);
  }, MOVE_POLL_MS);
}

/** Hands a press on the header to Windows as a press on a native title bar, from where the pointer is. */
export function startSystemWindowMove(windowHandle: Pointer): boolean {
  const win32 = win32OrNull();
  if (!win32) return false;
  return pressNonClientArea(win32, windowHandle, HTCAPTION);
}

/**
 * Hands a press on the page's top edge to Windows as a press on the frame's top edge, which the page
 * covers: its size loop then resizes the window until the button comes up.
 */
export function startSystemWindowResize(windowHandle: Pointer, edge: DesktopWindowResizeEdge): boolean {
  const win32 = win32OrNull();
  if (!win32) return false;
  const hitTest = win32.symbols.IsZoomed(windowHandle) ? HTCAPTION : TOP_EDGE_HIT_TESTS[edge];
  return pressNonClientArea(win32, windowHandle, hitTest);
}

/**
 * Presses the window's frame at `hitTest` where the pointer is, after the page lets go of the mouse.
 * A click is over by the time the page has passed it on, and presses nothing.
 */
function pressNonClientArea(win32: Win32, windowHandle: Pointer, hitTest: number): boolean {
  if (!mouseButtonDown(win32)) return true;
  const point = new Int32Array(2);
  if (!win32.symbols.GetCursorPos(ptr(point))) return false;
  const { capture } = mouseOnThreadOf(win32, windowHandle);
  // Sent and not posted: the page belongs to WebView2's process, and one that let go of the mouse
  // after the window had taken it would end the move as it began.
  if (capture && capture !== windowHandle) {
    win32.symbols.SendMessageTimeoutW(capture, WM_CANCELMODE, 0n, 0n, SMTO_ABORTIFHUNG, RELEASE_MOUSE_TIMEOUT_MS, null);
  }
  const position = BigInt((((point[1]! & 0xffff) << 16) | (point[0]! & 0xffff)) >>> 0);
  if (!win32.symbols.PostMessageW(windowHandle, WM_NCLBUTTONDOWN, BigInt(hitTest), position)) return false;
  endMoveWithButton(win32, windowHandle);
  return true;
}

export function wideString(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(`${value}\0`, "utf16le"));
}

function readWindowProcessId(win32: Win32, windowHandle: Pointer): number {
  const processIdBuffer = new Uint32Array(1);
  win32.symbols.GetWindowThreadProcessId(windowHandle, ptr(processIdBuffer));
  return processIdBuffer[0] ?? 0;
}

function findCurrentProcessWindow(win32: Win32, title: string): Pointer | null {
  const titleBuffer = wideString(title);
  const windowHandle = win32.symbols.FindWindowW(null, ptr(titleBuffer));
  if (!windowHandle) return null;
  if (readWindowProcessId(win32, windowHandle) !== process.pid) return null;
  return windowHandle;
}

/**
 * Runs `apply` on this process's window titled `title`. The native window shows
 * up a moment after BrowserWindow returns, so a missing handle or a failed
 * `apply` retries for a couple of seconds. Does nothing off Windows.
 */
export function withWindowHandle(
  title: string,
  apply: (win32: Win32, windowHandle: Pointer) => boolean,
  attempt = 1,
): void {
  const win32 = win32OrNull();
  if (!win32) return;

  const windowHandle = findCurrentProcessWindow(win32, title);
  if (windowHandle && apply(win32, windowHandle)) return;

  if (attempt < WINDOWS_HANDLE_MAX_ATTEMPTS) {
    setTimeout(() => withWindowHandle(title, apply, attempt + 1), WINDOWS_HANDLE_RETRY_DELAY_MS);
  }
}

const GCLP_HBRBACKGROUND = -10;
const RDW_INVALIDATE = 0x0001;
const RDW_ERASE = 0x0004;
const RDW_UPDATENOW = 0x0100;
// The window class owns its brush until Windows unregisters it. All the
// windows share that class and the WebView2 environment for this launch.
let bootBrush: Pointer | null = null;

function createBootBrush(style?: string): Pointer | null {
  // Match the page's boot frame, including a returning user's light theme.
  const background = /(?:^|;)\s*--gloom-bg:\s*(#[0-9a-f]{6})\s*(?:;|$)/i.exec(style ?? "")?.[1]
    ?? getTheme(DEFAULT_THEME).bg;
  // WebView2 reads the native process environment before creating its first
  // controller. The high byte is the opacity, followed by red, green and blue.
  const kernel = dlopen("kernel32.dll", {
    SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
  });
  try {
    const key = wideString("WEBVIEW2_DEFAULT_BACKGROUND_COLOR");
    const value = wideString("FF" + background.slice(1));
    if (!kernel.symbols.SetEnvironmentVariableW(ptr(key), ptr(value))) {
      logFailure("desktop-native", "Could not set the WebView2 background")(new Error("SetEnvironmentVariableW failed"));
    }
  } finally {
    kernel.close();
  }
  const gdi = dlopen("gdi32.dll", {
    CreateSolidBrush: { args: [FFIType.u32], returns: FFIType.ptr },
  });
  try {
    // Windows COLORREF stores red in the low byte.
    const [red, green, blue] = parseHex(background);
    return gdi.symbols.CreateSolidBrush(red | (green << 8) | (blue << 16));
  } finally {
    gdi.close();
  }
}

/** Prepare the brush before the window opens. Paint as soon as it has a handle, before WebView2 starts. */
export function windowsBootBackground(style?: string) {
  const win32 = win32OrNull();
  if (!win32) return;
  try {
    bootBrush ??= createBootBrush(style);
  } catch (error) {
    logFailure("desktop-native", "Could not set the Windows startup background")(error);
    return;
  }
  return (handle: Pointer | null) => {
    if (!handle || !bootBrush) return;
    win32.symbols.SetClassLongPtrW(handle, GCLP_HBRBACKGROUND, bootBrush);
    // Electrobun validates WM_PAINT without painting. Request an explicit
    // background erase while the client area is still uncovered.
    win32.symbols.RedrawWindow(handle, null, null, RDW_INVALIDATE | RDW_ERASE | RDW_UPDATENOW);
  };
}
