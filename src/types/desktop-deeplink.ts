/** @public */
export interface DesktopDeepLink {
  url: string;
  /**
   * The visitor arrived on this link (the address the web app was opened from), often signed out: the view it opens
   * is opened again once signing in has put the account's workspace on screen (app/runtime/landing-view.ts).
   */
  landing?: boolean;
}

export interface DesktopDeepLinkBridge {
  subscribe(listener: (deeplink: DesktopDeepLink) => void): () => void;
}
