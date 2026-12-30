import { dlopen, FFIType } from "bun:ffi";
import { dirname, join } from "path";
import { logFailure } from "../../../../utils/log-failure";

// Built beside the app's own Bun (scripts/electrobun-url-open-relay.ts).
const LIBRARY = "liburl-open-relay.dylib";

// Kept for as long as the app runs: every web view made calls into it.
let library: ReturnType<typeof load> | null = null;

function load() {
  return dlopen(join(dirname(process.execPath), LIBRARY), {
    web_view_frame_rate_install: { args: [], returns: FFIType.bool },
  });
}

/**
 * macOS: windows opened from now on draw at the display's rate rather than the 60 frames a second
 * WebKit keeps to (native/web-view-frame-rate.c). Without the library they open as before.
 */
export function drawWindowsAtDisplayRate(): void {
  if (library || process.platform !== "darwin") return;
  try {
    library = load();
    if (!library.symbols.web_view_frame_rate_install()) throw new Error("WKWebView has no initializer to change");
  } catch (error) {
    logFailure("desktop-native", "The window draws at 60 frames a second at most")(error);
  }
}
