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

/** The OS the UI runs on. */
export function detectPlatform(hint?: string): DesktopPlatform {
  return classifyPlatform(hint?.trim()) ?? classifyPlatform(navigatorPlatform()) ?? "unknown";
}

/** A phone or a tablet, as its browser names itself. */
const HANDHELD = /android|iphone|ipad|ipod|mobile|tablet|silk|kindle|windows phone/i;

/** Whether the browser runs on a computer whose desktop app opens `gloomberb://` links. */
export function desktopAppOpensLinks(
  navigatorLike: NavigatorLike | undefined = (globalThis as { navigator?: NavigatorLike }).navigator,
): boolean {
  if (!navigatorLike) return false;
  if (navigatorLike.userAgentData?.mobile === true || HANDHELD.test(navigatorLike.userAgent ?? "")) return false;
  const platform = classifyPlatform(navigatorPlatform(navigatorLike));
  // An iPad can identify as a Mac. Windows laptops can have touchscreens too.
  return platform === "win32" || (platform === "darwin" && (navigatorLike.maxTouchPoints ?? 0) <= 1);
}
