import { logFailure } from "../utils/log-failure";
import { getCurrentPluginTarget } from "../plugins/current-target";
import { ApiRequestError, isHardSessionInvalidMessage } from "./errors";
import { SESSION_COOKIE_NAMES } from "./session-cookie";
import { reportAccountAction, type SessionOutcome } from "./session-outcome";
import type {
  AccountProfile,
  AccountProfileUpdate,
  AuthUser,
  CalendarFeed,
  CloudAccountPlan,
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

export function isDeletionRefused(error: unknown): error is ApiRequestError {
  return error instanceof ApiRequestError && error.status !== undefined && error.status >= 400 && error.status < 500;
}

interface CloudAuthApiOptions {
  getCurrentUser(): AuthUser | null;
  getSessionToken(): string | null;
  hasSessionCredential(): boolean;
  isCookieSessionMode(): boolean;
  getSessionOutcome(): SessionOutcome | null;
  noteSessionOutcome(outcome: SessionOutcome): void;
  request: CloudApiRequest;
  requireCapturedSession(message: string): void;
  setCurrentUser(user: AuthUser | null, confirmSession?: boolean): void;
  setSessionToken(
    token: string | null,
    options?: {
      cookieIdentity?: "ready" | "pending" | "unconfirmed-sign-out";
      pendingSignOutToken?: string | null;
      pendingSignOutAmbientAllowed?: boolean;
    },
  ): void;
  retireCookieToken?: () => void;
  onLocalCookieEstablished?: () => void;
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
    signal?: AbortSignal,
  ): Promise<AuthUser> {
    const previousToken = this.options.getSessionToken();
    const result = await this.options.request<{ user: AuthUser }>(
      "/auth/sign-up/email",
      {
        method: "POST",
        body: JSON.stringify({ email, username, name, password }),
        ...(signal ? { signal } : {}),
      },
      isCurrent,
    );
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    if (this.options.isCookieSessionMode() && previousToken !== null && this.options.getSessionToken() === previousToken) {
      this.options.retireCookieToken?.();
    }
    this.options.requireCapturedSession(
      "Account created, but Gloom could not save the login session. Please try logging in again.",
    );
    await reportAccountAction({ kind: "created", accountId: result.user.id })
      .catch(logFailure("cloud.auth", "Record the account change failed"));
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    this.options.noteSessionOutcome("signed-in");
    this.options.onLocalCookieEstablished?.();
    this.options.setCurrentUser(result.user);
    return result.user;
  }

  async signIn(
    email: string,
    password: string,
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<AuthUser> {
    const previousToken = this.options.getSessionToken();
    const result = await this.options.request<{ user: AuthUser }>(
      "/auth/sign-in/email",
      {
        method: "POST",
        body: JSON.stringify({ email, password }),
        ...(signal ? { signal } : {}),
      },
      isCurrent,
    );
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    if (this.options.isCookieSessionMode() && previousToken !== null && this.options.getSessionToken() === previousToken) {
      this.options.retireCookieToken?.();
    }
    this.options.requireCapturedSession(
      "Logged in, but Gloom could not save the login session. Please try again.",
    );
    await reportAccountAction({ kind: "login", accountId: result.user.id })
      .catch(logFailure("cloud.auth", "Record the account change failed"));
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    this.options.noteSessionOutcome("signed-in");
    this.options.onLocalCookieEstablished?.();
    this.options.setCurrentUser(result.user);
    return result.user;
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

  /** Polls a pending device sign-in. */
  async pollDeviceSignIn(deviceCode: string): Promise<DeviceAuthTokenResponse> {
    return this.options.request<DeviceAuthTokenResponse>("/auth/device/token", {
      method: "POST",
      body: JSON.stringify({ deviceCode }),
    });
  }

  async signOut(
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
    retryCookieToken: string | null = null,
  ): Promise<void> {
    const activeToken = this.options.getSessionToken();
    const targetToken = activeToken ?? retryCookieToken;
    const headers = !activeToken && retryCookieToken
      ? { Cookie: SESSION_COOKIE_NAMES.map((name) => `${name}=${retryCookieToken}`).join("; ") }
      : undefined;
    let confirmed = false;
    let blockedPreDispatch = false;
    try {
      await this.options.request(
        "/auth/sign-out",
        {
          method: "POST",
          ...(headers ? { headers } : {}),
          ...(signal ? { signal } : {}),
        },
        isCurrent,
      );
      confirmed = true;
    } catch (error) {
      blockedPreDispatch = error instanceof ApiRequestError && error.code === "cookie_fence";
      throw error;
    } finally {
      if (isCurrent()) {
        this.options.setSessionToken(
          null,
          !confirmed && this.options.isCookieSessionMode()
            ? {
              cookieIdentity: "unconfirmed-sign-out",
              pendingSignOutToken: targetToken,
              pendingSignOutAmbientAllowed: targetToken === null && !blockedPreDispatch,
            }
            : undefined,
        );
      }
    }
  }

  async getSession(
    isCurrent: () => boolean,
    onValidated?: () => void,
  ): Promise<{ user: AuthUser | null; validated: boolean }> {
    // The answer describes whichever credential was on the wire when the request left.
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
      if (credentialChanged()) return this.getSession(isCurrent, onValidated);
      if (this.options.getCurrentUser() !== previousUser) return retainedSession();
      const user = result?.user ?? null;
      // A native session keeps its token through a null answer until another endpoint refuses it.
      if (user) this.options.noteSessionOutcome("signed-in");
      else if (this.options.isCookieSessionMode()) this.options.noteSessionOutcome("ended");
      onValidated?.();
      this.options.setCurrentUser(user);
      return { user, validated: true };
    } catch (error) {
      if (!isCurrent()) return retainedSession();
      if (credentialChanged()) return this.getSession(isCurrent, onValidated);
      if (this.options.getCurrentUser() !== previousUser) return retainedSession();
      const accountGone = error instanceof ApiRequestError && isHardSessionInvalidMessage(error.message);
      if (accountGone || (error instanceof ApiRequestError && error.status === 401 && this.options.isCookieSessionMode())) {
        this.options.noteSessionOutcome(accountGone ? "account-deleted" : "ended");
        onValidated?.();
        this.options.setSessionToken(null);
        return { user: null, validated: true };
      }
      throw error;
    }
  }

  /** Emails a password reset link. */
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
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<void> {
    const previousToken = this.options.getSessionToken();
    const previousUser = this.options.getCurrentUser();
    let result: { user?: AuthUser } | undefined;
    try {
      result = await this.options.request<{ user?: AuthUser }>(
        "/auth/change-password",
        {
          method: "POST",
          body: JSON.stringify({
            currentPassword,
            newPassword,
            revokeOtherSessions: false,
          }),
          ...(signal ? { signal } : {}),
        },
        isCurrent,
      );
    } finally {
      if (
        isCurrent()
        && this.options.isCookieSessionMode()
        && previousToken !== null
        && this.options.getSessionToken() === previousToken
      ) {
        this.options.retireCookieToken?.();
      }
    }
    if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
    const nextUser = result?.user
      ? (previousUser && result.user.id === previousUser.id ? { ...previousUser, ...result.user } : result.user)
      : previousUser;
    if (nextUser) this.options.setCurrentUser(nextUser);
  }

  /** A session signed in more than a day ago sends the account's password. */
  async deleteAccount(
    password?: string,
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<void> {
    const accountId = this.options.getCurrentUser()?.id;
    const credential = this.options.getSessionToken();
    const ownsSession = () => isCurrent()
      && this.options.getCurrentUser()?.id === accountId
      && this.options.getSessionToken() === credential;
    if (!accountId || !ownsSession()) throw new Error("Another sign-in replaced this request.");
    const asked = this.options.getSessionOutcome() === "account-deleted";
    const requestId = crypto.randomUUID();
    let sent = false;
    // A pop-out records the intent before sending. A browser can wait for the
    // result so a replacement session never inherits a pending deletion.
    const browser = this.options.isCookieSessionMode();
    if (!browser) this.options.noteSessionOutcome("account-deleted");
    try {
      await reportAccountAction({ kind: "deleting", accountId, requestId });
      if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
      sent = true;
      await this.options.request("/account", {
        method: "DELETE",
        body: JSON.stringify(password ? { password } : {}),
        signal,
      }, ownsSession);
    } catch (error) {
      const refused = !sent || isDeletionRefused(error);
      if (!asked && refused) {
        // A cancelled pop-out handoff may have recorded intent in both windows.
        const cancelledHandoff = !browser && !sent && isCurrent() && this.options.getCurrentUser()?.id === accountId;
        if ((ownsSession() || cancelledHandoff) && this.options.getSessionOutcome() === "account-deleted") {
          this.options.noteSessionOutcome("signed-in");
        }
        await reportAccountAction({ kind: "refused", accountId, requestId })
          .catch(logFailure("cloud.auth", "Record refused deletion failed"));
      } else if (!refused && browser && ownsSession()) {
        this.options.noteSessionOutcome("account-deleted");
      }
      throw error;
    }
    if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
    this.options.noteSessionOutcome("account-deleted");
    if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
    // Clearing the credential also clears its user in one notification.
    this.options.setSessionToken(null);
  }
}
