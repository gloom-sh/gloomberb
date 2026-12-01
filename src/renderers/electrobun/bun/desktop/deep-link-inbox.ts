import { isDesktopDeepLinkHost } from "../../../../app/runtime/deeplink-hosts";

/** How many links wait for the main window at most; the oldest goes first. */
export const MAX_PENDING_DEEP_LINKS = 20;

/** A `gloomberb:` URL, the only kind of link the OS hands the app that it opens. */
function isGloomberbDeepLink(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    return new URL(rawUrl).protocol === "gloomberb:";
  } catch {
    // Intentional ignore: a URL that does not parse is no gloomberb: deep link.
    return false;
  }
}

/**
 * What a log line may say about a link: a kind the app opens, never its path
 * or query. Any other host is only the scheme, since a host the app does not
 * know can be anything.
 */
function describeLink(url: string): string {
  const { hostname, pathname } = new URL(url);
  // gloomberb:ticker/AAPL names its kind in the path.
  const host = (hostname || pathname.split("/").find(Boolean) || "").trim().toLowerCase();
  return isDesktopDeepLinkHost(host) ? `gloomberb://${host}` : "gloomberb:";
}

function describeRejected(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return typeof rawUrl;
  return rawUrl ? `${rawUrl.length} characters` : "empty";
}

export interface DeepLinkInbox {
  /** Takes a link the OS handed over: delivers it now, or once `flush` can. Anything but a gloomberb: link is logged and dropped. */
  receive(rawUrl: unknown): void;
  /** Delivers the links that wait, oldest first, while the main window takes them. */
  flush(): void;
}

export interface DeepLinkInboxOptions {
  /** Shows the link in the main window; false while it cannot yet, before trying anything. */
  deliver: (url: string) => boolean;
  log: (message: string) => void;
}

/**
 * The links the OS hands the desktop app. A link can come before the main
 * window can take it, above all the one that started the app: it waits until
 * `flush`, which the main window's start calls. Each link is delivered once.
 */
export function createDeepLinkInbox({ deliver, log }: DeepLinkInboxOptions): DeepLinkInbox {
  const pending: string[] = [];
  return {
    receive(rawUrl) {
      if (!isGloomberbDeepLink(rawUrl)) {
        log(`[desktop] ignored a link that is not a gloomberb: link (${describeRejected(rawUrl)})`);
        return;
      }
      // Behind links that already wait, so they open in the order they came.
      if (pending.length === 0 && deliver(rawUrl)) return;
      pending.push(rawUrl);
      if (pending.length > MAX_PENDING_DEEP_LINKS) pending.shift();
      log(`[desktop] holding a ${describeLink(rawUrl)} link until the main window is ready`);
    },
    flush() {
      while (pending.length > 0) {
        // Out of the queue before delivery: a delivery that throws is not repeated.
        const url = pending.shift()!;
        if (!deliver(url)) {
          pending.unshift(url);
          return;
        }
        log(`[desktop] opened the held ${describeLink(url)} link`);
      }
    },
  };
}
