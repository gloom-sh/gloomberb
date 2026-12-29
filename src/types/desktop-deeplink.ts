/** @public */
export interface DesktopDeepLink {
  url: string;
  /**
   * The visitor arrived on this link (the address the web app was opened from), often signed out: the view it opens
   * is opened again once signing in has put the account's workspace on screen (app/runtime/landing-view.ts).
   */
  landing?: boolean;
  /** The browser is restoring a workspace with its own last research address. */
  restoring?: boolean;
}

/** The link a visitor arrived on, and when. */
interface LandingLink {
  url: string;
  at: number;
}

/** Where the link a visitor arrived on is kept, so that a reload of the page does not forget it. */
export interface LandingLinkStore {
  load(): LandingLink | null;
  save(link: LandingLink | null): void;
}

export interface DesktopDeepLinkBridge {
  subscribe(listener: (deeplink: DesktopDeepLink) => void): () => void;
  landingLinks?: LandingLinkStore;
}
