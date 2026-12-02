import { getCurrentPluginTarget } from "../plugins/current-target";
import { ApiRequestError, isHardSessionInvalidMessage } from "./errors";
import type {
  AccountProfile,
  AccountProfileUpdate,
  AuthUser,
  BuildoutAccountResponse,
  BuildoutTokenResponse,
  CalendarFeed,
  CloudAccountPlan,
  CloudBrowserHandoffResponse,
  CloudPricing,
  CloudVerificationResponse,
  CreatedMcpKey,
  DeviceAuthStartResponse,
  DeviceAuthTokenResponse,
  McpKeyScope,
  PersistedAuthUser,
  ReferralInvite,
} from "./types";

type CloudApiRequest = <T>(path: string, options?: RequestInit, canApplySession?: () => boolean) => Promise<T>;

interface CloudAuthApiOptions {
  getCurrentUser(): AuthUser | null;
  getSessionToken(): string | null;
  hasSessionCredential(): boolean;
  isCookieSessionMode(): boolean;
  request: CloudApiRequest;
  requireCapturedSession(message: string): void;
  setCurrentUser(user: AuthUser | null, confirmSession?: boolean): void;
  setSessionToken(token: string | null): void;
  updateCurrentUser(updater: (user: AuthUser) => AuthUser): void;
}

export class CloudAuthApi {
  constructor(private readonly options: CloudAuthApiOptions) {}

  restoreCachedUser(user: PersistedAuthUser | null, confirmSession = true): void {
    if (!this.options.hasSessionCredential() || !user?.id) {
      this.options.setCurrentUser(null, confirmSession);
      return;
    }
    this.options.setCurrentUser({
      id: user.id,
      name:
        typeof user.name === "string" && user.name.length > 0
          ? user.name
          : (user.username ?? "User"),
      email: typeof user.email === "string" ? user.email : "",
      username: typeof user.username === "string" ? user.username : null,
      emailVerified: user.emailVerified === true,
      image: typeof user.image === "string" ? user.image : null,
      plan: user.plan,
      trialEndsAt:
        typeof user.trialEndsAt === "string" ? user.trialEndsAt : null,
      effectivePlan: user.effectivePlan,
      tier: user.tier,
      syncEnabled: user.syncEnabled === false ? false : true,
      weeklyRoundupEnabled: user.weeklyRoundupEnabled === false ? false : true,
      positionAlertsEnabled:
        user.positionAlertsEnabled === false ? false : true,
      chatEmailNotificationsEnabled:
        user.chatEmailNotificationsEnabled === false ? false : true,
      lastSyncAt: typeof user.lastSyncAt === "string" ? user.lastSyncAt : null,
      lastRoundupEmailAt:
        typeof user.lastRoundupEmailAt === "string"
          ? user.lastRoundupEmailAt
          : null,
      createdAt: typeof user.createdAt === "string" ? user.createdAt : "",
      updatedAt: typeof user.updatedAt === "string" ? user.updatedAt : "",
    }, confirmSession);
  }

  async signUp(
    email: string,
    username: string,
    name: string,
    password: string,
    isCurrent: () => boolean = () => true,
  ): Promise<AuthUser> {
    const result = await this.options.request<{ user: AuthUser }>(
      "/auth/sign-up/email",
      {
        method: "POST",
        body: JSON.stringify({ email, username, name, password }),
      },
      isCurrent,
    );
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    this.options.requireCapturedSession(
      "Account created, but Gloom could not save the login session. Please try logging in again.",
    );
    this.options.setCurrentUser(result.user);
    return result.user;
  }

  async signIn(email: string, password: string, isCurrent: () => boolean = () => true): Promise<AuthUser> {
    const result = await this.options.request<{ user: AuthUser }>(
      "/auth/sign-in/email",
      {
        method: "POST",
        body: JSON.stringify({ email, password }),
      },
      isCurrent,
    );
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    this.options.requireCapturedSession(
      "Logged in, but Gloom could not save the login session. Please try again.",
    );
    this.options.setCurrentUser(result.user);
    return result.user;
  }

  /**
   * Signs in, or up, with the ID token Google One Tap handed the web
   * terminal. The server checks it against its Google client and answers the
   * way an email login does: the user, and the session in a cookie.
   */
  async signInWithGoogle(idToken: string, isCurrent: () => boolean = () => true): Promise<AuthUser> {
    const result = await this.options.request<{ user: AuthUser }>(
      "/auth/one-tap/callback",
      {
        method: "POST",
        body: JSON.stringify({ idToken }),
      },
      isCurrent,
    );
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    this.options.requireCapturedSession(
      "Signed in with Google, but Gloom could not save the login session. Please try again.",
    );
    this.options.setCurrentUser(result.user);
    return result.user;
  }

  /** The Google client One Tap runs on; fails while the server has One Tap off. */
  async getOneTapConfig(): Promise<{ clientId: string }> {
    return this.options.request<{ clientId: string }>("/cloud/one-tap", { method: "GET" });
  }

  /** Starts a QR / device sign-in; the mobile app approves the returned user code. */
  async startDeviceSignIn(body: {
    clientName?: string;
    clientPlatform?: string;
  }): Promise<DeviceAuthStartResponse> {
    return this.options.request<DeviceAuthStartResponse>("/auth/device/start", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /**
   * Polls a pending device sign-in. Unlike the email flow, approval hands back
   * a raw session token in the body instead of a Set-Cookie header; the caller
   * installs it through the same path boot restoration uses.
   */
  async pollDeviceSignIn(deviceCode: string): Promise<DeviceAuthTokenResponse> {
    return this.options.request<DeviceAuthTokenResponse>("/auth/device/token", {
      method: "POST",
      body: JSON.stringify({ deviceCode }),
    });
  }

  async signOut(isCurrent: () => boolean = () => true): Promise<void> {
    try {
      await this.options.request("/auth/sign-out", { method: "POST" }, isCurrent);
    } finally {
      if (isCurrent()) this.options.setSessionToken(null);
    }
  }

  async getSession(isCurrent: () => boolean): Promise<{ user: AuthUser | null; validated: boolean }> {
    // The answer describes whichever credential was on the wire when the
    // request left. On boot a check can go out before the persisted token is
    // installed; by the time "no session" comes back, the token and the cached
    // user are in place, and applying that answer wiped them. Re-check with the
    // credential that exists now instead of trusting an answer about one that
    // no longer does.
    const credential = this.options.getSessionToken();
    const previousUser = this.options.getCurrentUser();
    const retainedSession = () => ({ user: this.options.getCurrentUser(), validated: false });
    const credentialChanged = () =>
      this.options.getSessionToken() !== credential;
    try {
      const result = await this.options.request<{ user: AuthUser }>(
        "/auth/get-session",
        {
          method: "GET",
        },
        () => isCurrent() && this.options.getCurrentUser() === previousUser,
      );
      if (!isCurrent()) return retainedSession();
      if (credentialChanged()) return this.getSession(isCurrent);
      if (this.options.getCurrentUser() !== previousUser) return retainedSession();
      const user = result?.user ?? null;
      this.options.setCurrentUser(user);
      return { user, validated: true };
    } catch (error) {
      if (!isCurrent()) return retainedSession();
      if (credentialChanged()) return this.getSession(isCurrent);
      if (this.options.getCurrentUser() !== previousUser) return retainedSession();
      if (
        error instanceof ApiRequestError &&
        ((error.status === 401 && this.options.isCookieSessionMode()) || isHardSessionInvalidMessage(error.message))
      ) {
        this.options.setSessionToken(null);
        return { user: null, validated: true };
      }
      throw error;
    }
  }

  /**
   * Emails a password reset link. The reset itself completes on the gloom.sh
   * site, so the app only ever sends the email. The server answers the same
   * way whether or not the address exists.
   */
  async requestPasswordReset(email: string): Promise<void> {
    await this.options.request("/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
  }

  async sendVerification(): Promise<CloudVerificationResponse> {
    return this.options.request<CloudVerificationResponse>(
      "/cloud/auth/send-verification",
      {
        method: "POST",
        body: JSON.stringify({
          returnTo:
            getCurrentPluginTarget() === "web" ? location.href : undefined,
        }),
      },
    );
  }

  /**
   * Creates a short-lived browser handoff for the captured native session.
   * The server deliberately returns an opaque one-time URL, never the session cookie.
   */
  async createBrowserHandoff(): Promise<CloudBrowserHandoffResponse> {
    return this.options.request<CloudBrowserHandoffResponse>(
      "/cloud/auth/browser-handoff",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  }

  async getAccountProfile(isCurrent: () => boolean = () => true): Promise<AccountProfile> {
    const previousUser = this.options.getCurrentUser();
    const result = await this.options.request<{ profile: AccountProfile }>(
      "/account/profile",
      {
        method: "GET",
      },
      () => isCurrent() && this.options.getCurrentUser() === previousUser,
    );
    return result.profile;
  }

  /** Public Cloud Pro pricing and trial length. */
  async getCloudPricing(): Promise<CloudPricing> {
    return this.options.request<CloudPricing>("/pricing", { method: "GET" });
  }

  /** The signed-in account's plan, trial eligibility and billing state. */
  async getCloudAccountPlan(): Promise<CloudAccountPlan> {
    return this.options.request<CloudAccountPlan>("/account/cloud", { method: "GET" });
  }

  async getBuildoutAccount(): Promise<BuildoutAccountResponse> {
    return this.options.request<BuildoutAccountResponse>("/account/buildout", {
      method: "GET",
    });
  }

  async getBuildoutToken(): Promise<BuildoutTokenResponse> {
    return this.options.request<BuildoutTokenResponse>(
      "/account/buildout/token",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  }

  /** The account's invite link and the free months it has earned. */
  async getReferralInvite(): Promise<ReferralInvite> {
    return this.options.request<ReferralInvite>("/account/referral", { method: "GET" });
  }

  /** The private calendar feed link, or null until it is first created. */
  async getCalendarFeed(): Promise<CalendarFeed | null> {
    const result = await this.options.request<{ feed: CalendarFeed | null }>(
      "/account/calendar-feed",
      { method: "GET" },
    );
    return result.feed;
  }

  /** The calendar feed link, created on first use. */
  async ensureCalendarFeed(): Promise<CalendarFeed> {
    const result = await this.options.request<{ feed: CalendarFeed }>(
      "/account/calendar-feed",
      { method: "POST", body: JSON.stringify({}) },
    );
    return result.feed;
  }

  /**
   * Creates an MCP key for an agent, the same call as Cloud settings, Agents.
   * Needs Pro (402 otherwise) and fails with 409 at the per-account limit. The
   * token in the answer is never returned again, so callers show it once and
   * keep it out of logs and storage.
   */
  async createMcpKey(input: { name: string; scope: McpKeyScope }): Promise<CreatedMcpKey> {
    return this.options.request<CreatedMcpKey>("/account/mcp/keys", {
      method: "POST",
      body: JSON.stringify({ name: input.name, scope: input.scope }),
    });
  }

  /** A new calendar feed link; the old one stops working. */
  async rotateCalendarFeed(): Promise<CalendarFeed> {
    const result = await this.options.request<{ feed: CalendarFeed }>(
      "/account/calendar-feed/rotate",
      { method: "POST", body: JSON.stringify({}) },
    );
    return result.feed;
  }

  async updateAccountProfile(
    update: AccountProfileUpdate,
  ): Promise<AccountProfile> {
    const result = await this.options.request<{ profile: AccountProfile }>(
      "/account/profile",
      {
        method: "PATCH",
        body: JSON.stringify(update),
      },
    );
    const profile = result.profile;
    if (this.options.getCurrentUser()?.id === profile.id) {
      this.options.updateCurrentUser((currentUser) => ({
        ...currentUser,
        name: profile.name,
        username: profile.username,
        plan: profile.plan,
        company: profile.company,
        title: profile.title,
        bio: profile.bio,
        profilePublic: profile.profilePublic,
        publicEmail: profile.publicEmail,
        xAccount: profile.xAccount,
        sharedPortfolioId: profile.sharedPortfolioId,
        acceptUnknownDms: profile.acceptUnknownDms,
        chatEmailNotificationsEnabled: profile.chatEmailNotificationsEnabled,
        portfolioAnalytics: profile.portfolioAnalytics,
        syncEnabled: profile.syncEnabled,
        weeklyRoundupEnabled: profile.weeklyRoundupEnabled,
        positionAlertsEnabled: profile.positionAlertsEnabled,
        lastSyncAt: profile.lastSyncAt,
        lastRoundupEmailAt: profile.lastRoundupEmailAt,
        updatedAt: profile.updatedAt ?? currentUser.updatedAt,
      }));
    }
    return profile;
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    await this.options.request("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({
        currentPassword,
        newPassword,
        revokeOtherSessions: false,
      }),
    });
  }

  /**
   * A session signed in more than a day ago sends the account's password;
   * without it the server refuses with 403 and says in `confirm` whether to
   * ask for the password or to log in again (see deleteAccountRefusal).
   */
  async deleteAccount(password?: string): Promise<void> {
    await this.options.request("/account", {
      method: "DELETE",
      body: JSON.stringify(password ? { password } : {}),
    });
    this.options.setSessionToken(null);
    this.options.setCurrentUser(null);
  }
}
