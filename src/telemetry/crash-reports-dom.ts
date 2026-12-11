import type { StorageLike } from "../data/json-storage";
import { isBenignWindowError } from "./benign-window-error";
import { flushCrashReports, reportCrash } from "./crash-reports";

/** The desktop view and the web terminal: window-level errors and the browser's install id. */

const INSTALL_ID_STORAGE_KEY = "gloomberb.web.install-id";
const INSTALL_ID = /^[a-f0-9-]{36}$/;

/** A random id kept in local storage, created on first use; crash reports and usage counts carry it, nothing else. */
export function readOrCreateBrowserInstallId(storage: StorageLike | undefined = readLocalStorage()): string | null {
  try {
    const stored = storage?.getItem(INSTALL_ID_STORAGE_KEY);
    if (stored && INSTALL_ID.test(stored)) return stored;
    const created = crypto.randomUUID();
    storage?.setItem(INSTALL_ID_STORAGE_KEY, created);
    return created;
  } catch {
    // Private browsing may refuse storage; a per-load id still identifies the report.
    return crypto.randomUUID();
  }
}

function readLocalStorage(): StorageLike | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // Intentional ignore: Private browsing can deny storage; the reporter accepts absent storage.
    return undefined;
  }
}

/** The browser's own opt-out signals, the web equivalent of `DO_NOT_TRACK=1`. */
export function browserDoNotTrack(): boolean {
  try {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    return nav.doNotTrack === "1" || nav.globalPrivacyControl === true;
  } catch {
    // Intentional ignore: Non-browser runtimes have no navigator privacy signals.
    return false;
  }
}

/** The user agent's platform, the closest a browser context has to an OS name. */
export function describeBrowserOs(): string {
  try {
    const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
    return data?.platform || navigator.platform || "";
  } catch {
    // Intentional ignore: Non-browser runtimes have no navigator platform metadata.
    return "";
  }
}

const BROWSER_FAMILIES = [
  ["Edge", /\bEdg(?:e|A|iOS)?\/(\d{1,3})\b/i],
  ["Opera", /\b(?:OPR|Opera|OPiOS)\/(\d{1,3})\b/i],
  ["Samsung Internet", /\bSamsungBrowser\/(\d{1,3})\b/i],
  ["Firefox", /\b(?:Firefox|FxiOS)\/(\d{1,3})\b/i],
  ["Chrome", /\b(?:Chrome|CriOS|HeadlessChrome)\/(\d{1,3})\b/i],
  ["Chromium", /\bChromium\/(\d{1,3})\b/i],
  ["Safari", /\bVersion\/(\d{1,3})\b.*\bSafari\//i],
] as const;

const OS_FAMILIES = [
  ["iOS", /\b(?:iPhone|iPad|iPod)\b/i],
  ["Android", /\bAndroid\b/i],
  ["Windows", /\bWindows\b/i],
  ["macOS", /\b(?:Macintosh|Mac OS X)\b/i],
  ["ChromeOS", /\bCrOS\b/i],
  ["Linux", /\bLinux\b/i],
] as const;

/** Fixed labels and the browser's major version, never the raw user agent. */
export function describeBrowserClient(
  nav: Pick<Navigator, "userAgent"> & Partial<Pick<Navigator, "webdriver">> | undefined = globalThis.navigator,
) {
  const agent = nav?.userAgent ?? "";
  let browser = "unknown";
  for (const [family, pattern] of BROWSER_FAMILIES) {
    const match = pattern.exec(agent);
    if (match) {
      browser = `${family} ${match[1]}`;
      break;
    }
  }
  const os = OS_FAMILIES.find(([, pattern]) => pattern.test(agent))?.[0] ?? "unknown";
  const automation = /\b(?:HeadlessChrome|PhantomJS)\//i.test(agent) ? "headless-ua"
    : nav?.webdriver === true ? "webdriver"
    : /\b(?:Googlebot|bingbot|DuckDuckBot|Baiduspider|Bytespider|GPTBot|ClaudeBot|facebookexternalhit|Meta-ExternalAgent)\b/i.test(agent) ? "crawler-ua"
    : "not-detected";
  return { browser, os, automation };
}

/** Reports what escapes React: errors thrown outside a render, and promise rejections nobody handled. */
export function installWindowCrashListeners(target: Window = window): () => void {
  const onError = (event: ErrorEvent) => {
    if (isBenignWindowError(event.error) || isBenignWindowError(event.message)) return;
    reportCrash(event.error ?? event.message, { kind: "uncaught" });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    reportCrash(event.reason, { kind: "unhandled-rejection" });
  };
  const onPageHide = () => {
    void flushCrashReports({ timeoutMs: 1_000 });
  };
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("pagehide", onPageHide);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("pagehide", onPageHide);
  };
}
