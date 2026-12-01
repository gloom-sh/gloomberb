/**
 * The kinds of `gloomberb://` link the app opens, by host: `gloomberb://ticker/AAPL`
 * is a ticker link. Kept apart from the link parser so the desktop backend can
 * name a link's kind in its log without loading the parser's command-bar code.
 */
const DESKTOP_DEEP_LINK_HOSTS = [
  "cloud",
  "ticker",
  "fn",
  "portfolio",
  "watchlist",
  "collection",
  "alert",
  "chat",
  "news",
  "share",
  "layout",
] as const;

export type DesktopDeepLinkHost = (typeof DESKTOP_DEEP_LINK_HOSTS)[number];

const KNOWN_HOSTS: ReadonlySet<string> = new Set(DESKTOP_DEEP_LINK_HOSTS);

export function isDesktopDeepLinkHost(host: string): host is DesktopDeepLinkHost {
  return KNOWN_HOSTS.has(host);
}
