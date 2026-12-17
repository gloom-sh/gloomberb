/** @public */
export interface DesktopDeepLink {
  url: string;
}

export interface DesktopDeepLinkBridge {
  subscribe(listener: (deeplink: DesktopDeepLink) => void): () => void;
  /**
   * A link here is where a visitor arrives (the web app's address), often signed out: the view it opened is opened
   * again once signing in has put the account's workspace on screen (app/runtime/landing-view.ts).
   */
  keepsLandingView?: boolean;
}
