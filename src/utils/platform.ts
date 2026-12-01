export type DesktopPlatform = "darwin" | "win32" | "linux" | "unknown";

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string; mobile?: boolean };
  maxTouchPoints?: number;
};

// "darwin" contains "win", so macOS is matched first.
function classifyPlatform(raw: string | undefined): Exclude<DesktopPlatform, "unknown"> | null {
  if (!raw) return null;
  if (/(darwin|mac|iphone|ipad|ipod)/i.test(raw)) return "darwin";
  if (/win/i.test(raw)) return "win32";
  if (/(linux|x11|android|\bcros\b|bsd|\baix\b|sunos)/i.test(raw)) return "linux";
  return null;
}

function navigatorPlatform(
  navigatorLike: NavigatorLike | undefined = (globalThis as { navigator?: NavigatorLike }).navigator,
): string {
  return [
    navigatorLike?.userAgentData?.platform,
    navigatorLike?.platform,
    navigatorLike?.userAgent,
  ].filter(Boolean).join(" ");
}

/**
 * The OS the UI runs on. A `hint` that names an OS, such as the desktop host's
 * `process.platform`, wins. Anything else, including the web build's
 * `"browser"` sentinel, falls back to sniffing the navigator.
 */
export function detectPlatform(hint?: string): DesktopPlatform {
  return classifyPlatform(hint?.trim()) ?? classifyPlatform(navigatorPlatform()) ?? "unknown";
}

/** A phone or a tablet, as its browser names itself. */
const HANDHELD = /android|iphone|ipad|ipod|mobile|tablet|silk|kindle|windows phone/i;

/**
 * Whether the browser runs on a computer whose desktop app opens a
 * `gloomberb://` link, as the browser says: a Mac. The Windows app registers
 * no handler for the scheme, so a link there reaches no app; there is no app
 * for Linux or ChromeOS; and a phone or a tablet has none. An iPad asks for
 * desktop sites as a Mac, and an iPhone can; its touch screen tells it from
 * one, since no Mac has any.
 */
export function desktopAppOpensLinks(
  navigatorLike: NavigatorLike | undefined = (globalThis as { navigator?: NavigatorLike }).navigator,
): boolean {
  if (!navigatorLike) return false;
  if (navigatorLike.userAgentData?.mobile === true || HANDHELD.test(navigatorLike.userAgent ?? "")) return false;
  if (classifyPlatform(navigatorPlatform(navigatorLike)) !== "darwin") return false;
  return (navigatorLike.maxTouchPoints ?? 0) <= 1;
}
