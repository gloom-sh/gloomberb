import { dlopen, FFIType, ptr } from "bun:ffi";
import { Utils } from "electrobun/bun";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { errorMessage } from "../../../../utils/errors";

/**
 * Microsoft Edge WebView2 draws the app's windows on Windows. Windows 11 comes
 * with it and nearly every Windows 10 has got it since. Without it Electrobun
 * opens a window that stays empty and says nothing, so the app looks before it
 * opens one and offers to install it. An app that updated itself from a build
 * with a Chromium of its own needs this as much as a new one, so it is here
 * rather than in the installer.
 */

const WEBVIEW2_CLIENT = "Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
/** Microsoft's bootstrapper: 2 MB that fetch and install the build for this PC, for this user without admin rights. */
const WEBVIEW2_SETUP_URL = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
const WEBVIEW2_PAGE_URL = "https://developer.microsoft.com/microsoft-edge/webview2/consumer/";
const DOWNLOAD_TIMEOUT_MS = 60_000;

const HKEY_CURRENT_USER = -2147483647n;
const HKEY_LOCAL_MACHINE = -2147483646n;
const RRF_RT_REG_SZ = 0x2;

function wide(text: string): Uint16Array {
  return Uint16Array.from(`${text}\0`, (char) => char.charCodeAt(0));
}

/** WebView2's version as its updater records it for the PC or this user, or null when neither has one. */
function installedWebView2(): string | null {
  const advapi32 = dlopen("advapi32.dll", {
    RegGetValueW: {
      args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  try {
    const name = wide("pv");
    for (const [root, folder] of [[HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node"], [HKEY_CURRENT_USER, "Software"]] as const) {
      const key = wide(`${folder}\\${WEBVIEW2_CLIENT}`);
      const value = new Uint16Array(64);
      const size = new Uint32Array([value.byteLength]);
      if (advapi32.symbols.RegGetValueW(root, ptr(key), ptr(name), RRF_RT_REG_SZ, null, ptr(value), ptr(size)) !== 0) continue;
      const version = String.fromCharCode(...value.subarray(0, value.indexOf(0)));
      // An uninstall can leave the entry with no version or this one.
      if (version && version !== "0.0.0.0") return version;
    }
    return null;
  } finally {
    advapi32.close();
  }
}

async function installWebView2(): Promise<void> {
  const response = await fetch(WEBVIEW2_SETUP_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The download answered ${response.status}`);
  const folder = await mkdtemp(join(tmpdir(), "gloom-webview2-"));
  try {
    const setup = join(folder, "MicrosoftEdgeWebview2Setup.exe");
    await writeFile(setup, new Uint8Array(await response.arrayBuffer()));
    // Not `/silent`: its own window shows how far it is, and nothing else would for a minute. That
    // window can stay up once it is done, so what counts is WebView2 being there.
    const installer = Bun.spawn([setup, "/install"], { stdio: ["ignore", "ignore", "ignore"] });
    while (true) {
      const code = installer.exitCode;
      if (installedWebView2()) return;
      if (code !== null) throw new Error(`Its installer ended with ${code}`);
      await Bun.sleep(500);
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {
      // Intentional ignore: a virus scan can hold the file; Windows clears its temp folder.
    });
  }
}

/** Resolves to whether a window can open: at once where WebView2 is, else once it is installed, or to false when the user leaves. */
export async function ensureWebView2(): Promise<boolean> {
  if (process.platform !== "win32") return true;
  try {
    if (installedWebView2()) return true;
  } catch (error) {
    // The registry could not be read: far likelier that WebView2 is there than not.
    console.error("[desktop] could not look for WebView2", errorMessage(error));
    return true;
  }
  let failure = "";
  while (true) {
    const { response } = await Utils.showMessageBox({
      type: failure ? "warning" : "info",
      title: "Gloom",
      message: failure ? "WebView2 could not be installed" : "Gloom needs Microsoft Edge WebView2",
      detail: failure
        ? `${failure}\n\nTry again, or install it from ${WEBVIEW2_PAGE_URL} and open Gloom again.`
        : "Windows uses it to show apps, and this PC does not have it yet. Gloom opens once it is installed, in about a minute.",
      buttons: [failure ? "Try again" : "Install", "Quit"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return false;
    try {
      await installWebView2();
      return true;
    } catch (error) {
      failure = errorMessage(error);
      console.error("[desktop] could not install WebView2", failure);
    }
  }
}
