import { connectionHealth, GLOOM_CLOUD_HTTP_CONNECTION_ID } from "../core/connection-health";
import { getLanguage } from "../i18n";
import { logFailure } from "../utils/log-failure";
import {
  isMarketplaceLayoutId,
  parseMarketplaceLayoutEntry,
  parseMarketplaceLayoutList,
  type LayoutMarketplaceEntry,
  type LayoutMarketplacePayload,
} from "../shares/portable-layout";
import {
  type CloudLayoutEntry,
  type LayoutRequirement,
  LayoutRevisionConflictError,
  parseCloudLayoutEntry,
  parseCloudLayoutList,
} from "../layout-marketplace/cloud";
import { SyncRevisionConflictError, type SyncSnapshot } from "../sync/types";
import { withDeadline } from "../utils/async-deadline";
import { createListenerSet } from "../utils/listeners";
import { sliceWholeCharacters } from "../utils/untrusted-text";
import { CloudASKGApi } from "./askg";
import { CloudAuthApi, isDeletionRefused } from "./auth";
import type { SessionOutcome } from "./session-outcome";
import { CloudChatApi } from "./chat";
import { CloudDataApi } from "./data";
import { ApiRequestError, isProRequired, nullOnNotFound } from "./errors";
import { hasProAccess } from "./plan-rules";
import { CloudApiRequestTransport, pause, putWithRevision } from "./request";
import { isCloudOff, onCloudSwitch } from "./cloud-switch";
import { CloudApiSocket } from "./socket";
import { CloudCollectionsApi } from "./collections";
import { CloudFeedbackApi } from "./feedback";
import { CloudRoadmapApi } from "./roadmap";
import { CloudWaitlistApi } from "./product-waitlist";
import { CloudHeardFromApi } from "./heard-from";
import { CloudNotesApi } from "./notes";
import { CloudTeamsApi } from "./teams";
import { CloudTelemetryApi } from "./telemetry";
import { CloudThesesApi } from "./theses";
import { CloudViewsApi } from "./views";
import { readYearlyPlanStatus, readYearlyResult, readYearlyReview } from "./yearly-plan";
import type { CommandSearchReport } from "./telemetry";
import type {
  AssistCommandDescriptor,
  AssistCommandResponse,
  AuthUser,
  CloudCancelFeedback,
  CloudRetentionOffer,
  CloudRetentionOfferAnswer,
  CloudSyncPushResponse,
  CloudYearlyPlanStatus,
  CloudYearlyResult,
  CloudYearlyReview,
  CloudSyncSnapshotResponse,
  PaidCloudPlan,
  PersistedAuthUser
} from "./types";

export { setCloudApiFetchTransport, setCloudApiUploadTransport } from "./request";
export type { ChatAttachmentUpload } from "./chat";
export type { ChatPaneLink } from "./chat-pane-link";
export { NoteConflictError } from "./notes";
export { ThesisConflictError, ThesisGoalpostError } from "./theses";
export { TeamRevisionConflictError } from "./views";
export { yearlyRefusalCode } from "./yearly-plan";
export type * from "./types";
export type { SessionOutcome } from "./session-outcome";
export type {
  CommandSearchChoice,
  CommandSearchOutcome,
  CrashReportError,
  CrashReportKind,
  CrashReportSurface,
  CrashReportsPayload,
  FunctionUsageCount,
  InstallExperimentAnswer,
  InstallExperimentReport,
  UpdateFailureReport,
  UsageCountsPayload,
  UsageCountsSurface,
} from "./telemetry";

/** Server-side caps for `/assist/command`; enforced here so a 422 is never sent. */
const ASSIST_QUERY_MAX_LENGTH = 200;
const ASSIST_COMMAND_LIMIT = 150;
/** The futures curve's root list is the longest a command sends: 76. */
export const ASSIST_ARG_OPTION_LIMIT = 128;
/** The longest cancel note the server keeps, in UTF-16 units as its schema counts them. */
export const CLOUD_CANCEL_COMMENT_MAX = 500;

/** The reason and note a cancel step sends, the note trimmed to what the server keeps. */
function cancelFeedbackBody(feedback: CloudCancelFeedback): CloudCancelFeedback {
  const comment = feedback.comment === undefined ? undefined : sliceWholeCharacters(feedback.comment.trim(), CLOUD_CANCEL_COMMENT_MAX);
  return {
    ...(feedback.reason ? { reason: feedback.reason } : {}),
    ...(comment ? { comment } : {}),
  };
}
const ASSIST_ARG_OPTION_VALUE_MAX_LENGTH = 40;
const ASSIST_ARG_OPTION_LABEL_MAX_LENGTH = 60;
const ASSIST_REQUEST_TIMEOUT_MS = 6_000;
/** Under the 64 KiB a browser lets requests that outlive their page hold between them. */
const MAX_KEEPALIVE_BYTES = 60_000;
/** How long an account that has Pro waits before asking again for a read refused for want of it. */
const REFUSED_PRO_READ_RETRY_MS = 1_000;
const SESSION_REVALIDATION_INITIAL_MS = 1_000;
const SESSION_REVALIDATION_MAX_MS = 30_000;

/** Fits a command's argument values inside the server caps. */
function capAssistArgOptions(command: AssistCommandDescriptor): AssistCommandDescriptor {
  if (!command.arg?.options) return command;
  const { options, ...arg } = command.arg;
  const capped = options
    .filter(({ value }) => value.length > 0 && value.length <= ASSIST_ARG_OPTION_VALUE_MAX_LENGTH)
    .map(({ value, label }) => ({ value, label: label.slice(0, ASSIST_ARG_OPTION_LABEL_MAX_LENGTH) }));
  const fits = capped.length > 0 && capped.length <= ASSIST_ARG_OPTION_LIMIT;
  return { ...command, arg: fits ? { ...arg, options: capped } : arg };
}

/** Whether a socket's account fields differ from the user held now; a field it leaves out changes nothing. */
function changesUser(current: AuthUser, update: Partial<AuthUser>): boolean {
  const held = current as unknown as Record<string, unknown>;
  return Object.entries(update).some(([key, value]) => {
    const before = held[key];
    if (Object.is(before, value)) return false;
    if (!before || !value || typeof before !== "object" || typeof value !== "object") return true;
    return JSON.stringify(before) !== JSON.stringify(value);
  });
}

interface BrowserCookieFence {
  isBlocked: () => boolean;
  isPeerTransitionActive: () => boolean;
  getScope: () => string;
  getEpoch: () => string | null;
  markEpochVerified: (epoch: string) => void;
  markLocalTransitionEstablished?: () => void;
  beginSessionTransition: () => () => void;
  beginAdoptedTokenCheck?: (token: string | null) => (() => void) | null;
  noteExternalNavigation?: () => () => void;
  getSocketSessionBinding?: () => string | null;
  onSocketHandshakeFailed?: () => void;
  onSocketIdentityMismatch?: () => void;
}

interface PendingSessionRequest {
  promise: Promise<AuthUser | null>;
  consumers: Array<() => boolean>;
  isCurrent: () => boolean;
  user: AuthUser | null;
  credential: string | null;
}

type SubApiMethods<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K];
};

type MappedSubApi<T, M extends Record<string, keyof T>> = {
  -readonly [K in keyof M]: T[M[K]];
};

const CHAT_METHOD_MAP = {
  getChannels: "getChannels",
  getChatPresence: "getPresence",
  getChatState: "getState",
  getChatMentionCandidates: "getMentionCandidates",
  subscribeChatMentionCandidatesChanged: "subscribeMentionCandidatesChanged",
  updateChatChannelState: "updateChannelState",
  markChatNotificationsDelivered: "markNotificationsDelivered",
  getUnseenChatNotificationIds: "getUnseenNotificationIds",
  openDirectChannel: "openDirectChannel",
  openGroupChannel: "openGroupChannel",
  getMessages: "getMessages",
  sendMessage: "sendMessage",
  uploadChatAttachment: "uploadAttachment",
  chatAttachmentsSupported: "attachmentsSupported",
  subscribeChatAttachmentSupport: "subscribeAttachmentSupport",
  editMessage: "editMessage",
  setChatReaction: "setReaction",
  subscribeChatReactions: "subscribeReactions",
  connectChannel: "connectChannel",
  subscribeChatNotifications: "subscribeNotifications",
  subscribeChatChannelState: "subscribeChannelState",
  subscribeChatPresence: "subscribePresence",
  getChatDiscordLink: "getDiscordLink",
  unlinkChatDiscord: "unlinkDiscord",
  setChatDiscordMirror: "setDiscordMirror",
} as const satisfies Record<string, keyof CloudChatApi>;

const SOCKET_METHOD_MAP = {
  subscribeQuotes: "subscribeQuotes",
  subscribeSocketConnection: "subscribeConnection",
  sendSocketFrame: "sendFrame",
  socketServerOffers: "serverOffers",
  subscribeTape: "subscribeTape",
  subscribeScanner: "subscribeScanner",
} as const satisfies Record<string, keyof CloudApiSocket>;

const NOTES_METHOD_MAP = {
  listCloudNotes: "listNotes",
  getCloudNote: "getNote",
  putCloudNote: "putNote",
  deleteCloudNote: "deleteNote",
} as const satisfies Record<string, keyof CloudNotesApi>;

/**
 * Auth methods the client runs itself rather than forwards: each changes or reads the session (a
 * sign-in goes through withSessionTransition) or the user it holds.
 */
const AUTH_OWN_METHODS = ["restoreCachedUser", "signUp", "signIn", "signOut", "changePassword", "deleteAccount", "getSession"] as const satisfies readonly (keyof CloudAuthApi)[];
/** Sent only with a signed-in session, which the client checks first. */
const TELEMETRY_OWN_METHODS = ["reportCommandSearch"] as const satisfies readonly (keyof CloudTelemetryApi)[];

function parseRetentionOfferBase(body: { offer?: unknown; extendedTrialEndsAt?: unknown } | null): {
  offer: CloudRetentionOffer | null;
  extendedTrialEndsAt: string | null;
} {
  return {
    offer: body?.offer === "discount" || body?.offer === "trial_extension" ? body.offer : null,
    extendedTrialEndsAt: typeof body?.extendedTrialEndsAt === "string" ? body.extendedTrialEndsAt : null,
  };
}

function requireLayoutData<T>(value: T | null, errorMessage: string): T {
  if (!value) throw new Error(errorMessage);
  return value;
}

interface GloomApiClient
  extends Omit<SubApiMethods<CloudAuthApi>, (typeof AUTH_OWN_METHODS)[number]>,
    SubApiMethods<CloudDataApi>,
    SubApiMethods<CloudTeamsApi>,
    SubApiMethods<CloudThesesApi>,
    SubApiMethods<CloudCollectionsApi>,
    SubApiMethods<CloudViewsApi>,
    SubApiMethods<CloudFeedbackApi>,
    SubApiMethods<CloudRoadmapApi>,
    SubApiMethods<CloudWaitlistApi>,
    SubApiMethods<CloudHeardFromApi>,
    Omit<SubApiMethods<CloudTelemetryApi>, (typeof TELEMETRY_OWN_METHODS)[number]>,
    MappedSubApi<CloudChatApi, typeof CHAT_METHOD_MAP>,
    MappedSubApi<CloudApiSocket, typeof SOCKET_METHOD_MAP>,
    MappedSubApi<CloudNotesApi, typeof NOTES_METHOD_MAP> {}

type CloudCheckout = { url: string; link?: string; trialSessionId?: string };

type TrialCheck =
  | { state: "checking" | "none" | "started" | "trial_unavailable" }
  | { state: "declined" | "limited"; reason: string };

// The transport replaces the caller signal with a deadline signal. Keep the
// original mutation signal on the request without putting it in HTTP headers.
const mutationSignal = Symbol("mutationSignal");
type SessionMutationRequest = RequestInit & { [mutationSignal]?: AbortSignal };

class GloomApiClient {
  private currentUser: AuthUser | null = null;
  /** Local user/credential binding, masked until verified and never serialized. */
  private verifiedSessionIdentity: object | null = null;
  private verifiedSessionCredential: string | null = null;
  private socketUnverifiedUser: AuthUser | null = null;
  private sessionTransitions = 0;
  private readonly activeSessionTransitionControllers = new Set<AbortController>();
  private sessionOutcome: SessionOutcome | null = null;
  private sessionTransition: Promise<void> | null = null;
  private pendingDeletion: {
    signal: AbortSignal | null;
    settled: Promise<void>;
    ownsSession: () => boolean;
  } | null = null;
  /** Device adoption and external session installs supersede pending email auth. */
  private sessionInstallationGeneration = 0;
  /** Set while this client replaces the credential itself: it tells listeners once its own state is in place. */
  private replacingCredential = false;
  private sessionRevalidationGeneration = 0;
  private sessionRevalidationTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionChecked = false;
  private cookieIdentity: "ready" | "pending" | "unavailable" | "unconfirmed-sign-out" = "ready";
  /**
   * Keeps a failed browser sign-out bound to the credential it originally tried to revoke so
   * retries never fall back to sending a different ambient HttpOnly cookie.
   */
  private pendingCookieSignOut: { token: string | null; ambientAllowed: boolean } | null = null;
  private activeCookieSignOut: { signal: AbortSignal; hasToken: boolean; ownsSession: () => boolean } | null = null;
  /** When a session check last answered for the credential in place (`recentSession`). */
  private sessionCheckedAt: number | null = null;
  /** Last few session transitions, content-free, for app://auth. */
  private authTrace: Array<{ at: number; event: string; token: boolean; user: string }> = [];
  private sessionRequest: PendingSessionRequest | null = null;
  private sessionRequestGeneration = 0;
  /** Bumped on every session, entitlement, or browser cookie-fence change to scope read coalescing and retries. */
  private requestAuthScopeGeneration = 0;
  private browserCookieFence: BrowserCookieFence | null = null;
  private readonly currentUserListeners = createListenerSet();
  private readonly sessionOutcomeListeners = createListenerSet();
  private readonly transport = new CloudApiRequestTransport({
    onCredentialChange: () => this.credentialReplaced(),
    getRequestAuthScope: () => this.getRequestAuthScope(),
  });
  private readonly auth: CloudAuthApi = new CloudAuthApi({
    getCurrentUser: () => this.currentUser,
    getSessionToken: () => this.transport.getSessionToken(),
    hasSessionCredential: () => this.transport.hasSessionCredential(),
    isCookieSessionMode: () => this.transport.isCookieSessionMode(),
    getSessionOutcome: () => this.sessionOutcome,
    noteSessionOutcome: (outcome) => this.noteSessionOutcome(outcome),
    request: (path, options, canApplySession) => this.request(path, options, canApplySession),
    requireCapturedSession: (message) => this.requireCapturedSession(message),
    setCurrentUser: (user, confirmSession) => this.setCurrentUser(user, confirmSession),
    setSessionToken: (token, options) => this.installSessionToken(token, options),
    retireCookieToken: () => this.retireAdoptedCookieToken(),
    onLocalCookieEstablished: () => {
      if (this.transport.isCookieSessionMode()) {
        this.browserCookieFence?.markLocalTransitionEstablished?.();
      }
    },
    updateCurrentUser: (updater) => this.updateCurrentUser(updater),
  });
  private readonly socket: CloudApiSocket = new CloudApiSocket({
    getBaseUrl: () => this.transport.baseUrl,
    getSocketAuthToken: () => this.getSocketAuthToken(),
    getSocketSessionBinding: () => (
      this.transport.isCookieSessionMode() ? (this.browserCookieFence?.getSocketSessionBinding?.() ?? null) : null
    ),
    requiresSocketSessionBinding: () => (
      this.transport.isCookieSessionMode() && typeof this.browserCookieFence?.getSocketSessionBinding === "function"
    ),
    getExpectedUserId: () => this.currentUser?.id ?? null,
    hasSessionCredential: () => this.transport.hasSessionCredential(),
    hasVerifiedUser: () => this.getCurrentUser()?.emailVerified === true,
    isCookieIdentityUnresolved: () => this.isCookieIdentityUnresolved(),
    isCookieHandshakeBlocked: () => this.isCookieHandshakeBlocked(),
    isUsingWebSocketToken: () => !!this.transport.getWebSocketToken(),
    clearWebSocketTokenForFallback: () => this.transport.clearWebSocketTokenForFallback(),
    markCurrentUserUnverified: () => {
      if (this.currentUser && !this.socketUnverifiedUser) {
        this.socketUnverifiedUser = { ...this.currentUser, emailVerified: false };
        this.emitCurrentUserChange();
      }
    },
    updateCurrentUserFromSocket: (user, { resync }) => {
      // Every connection's hello repeats the account.
      if (!this.currentUser) return;
      if (typeof user.id === "string" && user.id !== this.currentUser.id) return;
      const confirmsVerification = this.socketUnverifiedUser !== null && typeof user.emailVerified === "boolean";
      if (!resync && !confirmsVerification && !changesUser(this.currentUser, user)) return;
      this.updateCurrentUser((currentUser) => ({
        ...currentUser,
        ...user,
      }), confirmsVerification);
    },
    onServiceAnswered: () => this.transport.noteServiceAnswered(),
    onHandshakeFailed: () => {
      if (this.transport.isCookieSessionMode()) {
        this.browserCookieFence?.onSocketHandshakeFailed?.();
      }
    },
    onIdentityMismatch: () => {
      if (this.transport.isCookieSessionMode()) {
        this.browserCookieFence?.onSocketIdentityMismatch?.();
      }
    },
  });
  private readonly chat: CloudChatApi = new CloudChatApi({
    request: (path, options) => this.request(path, options),
    upload: (path, body, options) => this.transport.upload(path, body, options),
    socket: this.socket,
  });
  private readonly teams: CloudTeamsApi = new CloudTeamsApi({
    request: (path, options) => this.request(path, options),
    socket: this.socket,
  });
  private readonly data: CloudDataApi = new CloudDataApi((path, options) => this.request(path, options));
  private readonly notes: CloudNotesApi = new CloudNotesApi((path, options) => this.request(path, options));
  private readonly feedback: CloudFeedbackApi = new CloudFeedbackApi((path, options) => this.request(path, options));
  private readonly roadmap: CloudRoadmapApi = new CloudRoadmapApi((path, options) => this.request(path, options));
  private readonly waitlist: CloudWaitlistApi = new CloudWaitlistApi((path, options) => this.request(path, options));
  private readonly heardFrom: CloudHeardFromApi = new CloudHeardFromApi((path, options) => this.request(path, options));
  private readonly telemetry: CloudTelemetryApi = new CloudTelemetryApi((path, options) => this.request(path, options));
  private readonly theses: CloudThesesApi = new CloudThesesApi((path, options) => this.request(path, options));
  private readonly collections: CloudCollectionsApi = new CloudCollectionsApi((path, options) => this.request(path, options));
  private readonly views: CloudViewsApi = new CloudViewsApi((path, options) => this.request(path, options));
  readonly askg: CloudASKGApi = new CloudASKGApi({
    request: (path, options) => this.request(path, options),
    openStream: (path, options) => this.transport.openStream(path, options),
    isStreamingSupported: () => this.transport.isStreamingSupported(),
  });

  getSessionToken(): string | null {
    return this.transport.getSessionToken();
  }

  getWebSocketToken(): string | null {
    return this.transport.getWebSocketToken();
  }

  /**
   * Changes each time the session credential is replaced (a token installed, changed or cleared, one
   * taken from a response's headers, the cookie mode switched), before the account it belongs to is known: a non-secret count, for answers that must not outlive the credential they were sent with.
   */
  getCredentialGeneration(): number {
    return this.transport.getCredentialGeneration();
  }

  /** The transport replaced the credential. */
  private credentialReplaced(): void {
    if (this.replacingCredential) return;
    this.requestAuthScopeGeneration += 1;
    this.traceAuth("sessionToken:fromResponse");
    this.emitCurrentUserChange();
  }

  private bumpRequestAuthScope(): void {
    this.requestAuthScopeGeneration += 1;
    this.transport.forgetSharedReads();
  }

  /** Registers browser-side cross-tab cookie fence/scope state (cleared on transport dispose). */
  setBrowserCookieFence(fence: BrowserCookieFence | null): void {
    this.browserCookieFence = fence;
    this.bumpRequestAuthScope();
  }

  /** Marks an outgoing top-level auth handoff so peer browser tabs fence before cookies change. */
  noteExternalAuthNavigation(): () => void {
    return this.browserCookieFence?.noteExternalNavigation?.() ?? (() => {});
  }

  /** Original adopted device token bound to an unconfirmed browser sign-out, if any. */
  getPendingCookieSignOutToken(): string | null {
    return this.cookieIdentity === "unconfirmed-sign-out" ? this.pendingCookieSignOut?.token ?? null : null;
  }

  /** Idle ambient sign-out requires a verified cookie or the original failed ambient attempt. */
  canSendAmbientCookieSignOut(): boolean {
    if (this.isChangingSession()) return false;
    if (!this.transport.isCookieSessionMode()) return true;
    if (this.transport.getSessionToken() !== null || this.browserCookieFence?.isBlocked()) return false;
    if (this.cookieIdentity === "unconfirmed-sign-out") {
      return this.pendingCookieSignOut?.token === null && this.pendingCookieSignOut.ambientAllowed;
    }
    return this.cookieIdentity === "ready" && (
      (this.verifiedSessionIdentity !== null && this.verifiedSessionCredential === null) || this.sessionChecked
    );
  }

  /** Only the sign-out that reserved the transition may use its cookie authorization. */
  canSendCookieSignOut(request: RequestInit, hasToken: boolean): boolean {
    const signal = (request as SessionMutationRequest)[mutationSignal];
    if (!signal) return !this.isChangingSession() && (hasToken || this.canSendAmbientCookieSignOut());
    // A delayed or repeated request cannot fall back to the current ambient cookie.
    const active = this.activeCookieSignOut;
    if (!active || active.signal !== signal) return false;
    this.activeCookieSignOut = null;
    return !active.signal.aborted && active.hasToken === hasToken && active.ownsSession();
  }

  /** Non-secret scope token for binding request retries, coalescing, and proxy dispatch to one logical session state. */
  getRequestAuthScope(): string {
    const credentialMode = this.isCookieHandshakeBlocked()
      || this.isCookieIdentityUnavailable()
      || this.isChangingSession()
      || this.isCookieIdentityUnresolved()
      ? "omit"
      : "include";
    const externalScope = this.transport.isCookieSessionMode() ? (this.browserCookieFence?.getScope() ?? "") : "";
    return [
      this.requestAuthScopeGeneration,
      this.transport.getCredentialGeneration(),
      this.transport.isCookieSessionMode() ? "cookie" : "token",
      this.cookieIdentity,
      this.sessionTransitions > 0 ? "changing" : "idle",
      credentialMode,
      this.socketEntitlementKey(this.getCurrentUser()),
      this.verifiedSessionIdentity !== null ? "confirmed" : "unconfirmed",
      externalScope,
    ].join("|");
  }

  /**
   * Retires a previously adopted raw device token once a browser cookie-based
   * auth mutation (email sign-in, sign-up, password change) or peer-tab cookie
   * change takes over, because Fetch hides HttpOnly Set-Cookie headers from
   * `extractSessionCookie` and peer reconciliation must read the shared cookie.
   */
  retireAdoptedCookieToken(clearVerifiedIdentity = false): void {
    const previousToken = this.transport.getSessionToken();
    if (!this.transport.isCookieSessionMode() || !previousToken) return;
    this.replaceCredential(() => this.transport.setSessionToken(null));
    if (clearVerifiedIdentity) {
      this.verifiedSessionIdentity = null;
      this.verifiedSessionCredential = null;
    } else if (this.verifiedSessionIdentity !== null && this.verifiedSessionCredential === previousToken) {
      this.verifiedSessionCredential = null;
    }
    this.bumpRequestAuthScope();
    this.traceAuth("retireAdoptedCookieToken");
    this.socket.syncAuthState({ reconnect: true });
    this.emitCurrentUserChange();
  }

  /** Replaces the credential in the transport without telling listeners: the caller does, once its state is set. */
  private replaceCredential(replace: () => void): void {
    this.replacingCredential = true;
    try {
      replace();
    } finally {
      this.replacingCredential = false;
    }
  }

  setCookieSessionMode(enabled: boolean): void {
    this.cancelSessionRevalidation();
    this.sessionInstallationGeneration += 1;
    this.sessionChecked = false;
    this.cookieIdentity = "ready";
    this.pendingCookieSignOut = null;
    this.activeCookieSignOut = null;
    this.sessionOutcome = null;
    this.verifiedSessionIdentity = null;
    this.replaceCredential(() => this.transport.setCookieSessionMode(enabled));
    this.bumpRequestAuthScope();
    this.abortSessionTransitions();
    this.emitCurrentUserChange();
  }

  setSessionToken(token: string | null, options?: { cookieIdentity?: "ready" | "pending" }): void {
    const supersede = this.transport.getSessionToken() !== token || !token || this.sessionTransitions > 0;
    if (supersede) {
      this.cancelSessionRevalidation();
      this.sessionInstallationGeneration += 1;
    }
    this.installSessionToken(token, options, supersede);
  }

  private abortSessionTransitions(): void {
    if (this.activeSessionTransitionControllers.size === 0) return;
    const reason = new Error("Another sign-in replaced this request.");
    const controllers = [...this.activeSessionTransitionControllers];
    this.activeSessionTransitionControllers.clear();
    for (const controller of controllers) {
      controller.abort(reason);
    }
  }

  private installSessionToken(
    token: string | null,
    options?: {
      cookieIdentity?: "ready" | "pending" | "unconfirmed-sign-out";
      pendingSignOutToken?: string | null;
      pendingSignOutAmbientAllowed?: boolean;
    },
    abortTransitions = false,
  ): void {
    const changed = this.transport.getSessionToken() !== token;
    const hadUser = this.getCurrentUser() !== null;
    this.sessionChecked = false;
    this.replaceCredential(() => this.transport.setSessionToken(token));
    if (changed) this.verifiedSessionIdentity = null;
    this.traceAuth(changed ? "setSessionToken:changed" : "setSessionToken:same");
    if (!token) {
      this.cancelSessionRevalidation();
      const nextCookieIdentity =
        this.transport.isCookieSessionMode()
        && (options?.cookieIdentity === "pending" || options?.cookieIdentity === "unconfirmed-sign-out")
          ? options.cookieIdentity
          : "ready";
      this.pendingCookieSignOut = nextCookieIdentity === "unconfirmed-sign-out"
        ? { token: options?.pendingSignOutToken ?? null, ambientAllowed: options?.pendingSignOutAmbientAllowed === true }
        : null;
      const identityChanged = hadUser || this.cookieIdentity !== nextCookieIdentity;
      this.currentUser = null;
      this.socketUnverifiedUser = null;
      this.verifiedSessionIdentity = null;
      this.cookieIdentity = nextCookieIdentity;
      if (changed || identityChanged) this.bumpRequestAuthScope();
    } else {
      this.pendingCookieSignOut = null;
      if (changed) this.bumpRequestAuthScope();
    }
    this.socket.syncAuthState({ reconnect: changed || (!token && hadUser) });
    if (abortTransitions) this.abortSessionTransitions();
    if (changed || !token) {
      this.emitCurrentUserChange();
    }
  }

  setWebSocketToken(token: string | null): void {
    const changed = this.transport.getWebSocketToken() !== token;
    this.transport.setWebSocketToken(token);
    this.socket.syncAuthState({ reconnect: changed });
  }

  getCurrentUser(): AuthUser | null {
    return this.socketUnverifiedUser ?? this.currentUser;
  }

  /** Whether a signed-in session exists on this surface. */
  isSignedIn(): boolean {
    return !!this.transport.getSessionToken() || !!this.currentUser;
  }

  /**
   * Whether a request sent now carries a session: the token this client
   * holds, or, in the browser, the cookie it cannot see and assumes is there.
   */
  hasSessionCredential(): boolean {
    return this.transport.hasSessionCredential();
  }

  /** Whether the browser holds the session, so that only the server can say if there is one. */
  isCookieSessionMode(): boolean {
    return this.transport.isCookieSessionMode();
  }

  /** What the server or the person last said about the session here; null until either has. */
  getSessionOutcome(): SessionOutcome | null {
    return this.sessionOutcome;
  }

  /**
   * A session the person ended stays ended by them whatever the server answers afterwards, until it confirms an account
   * again. Said before the credential or user it is about changes, so whoever hears of that change can read why.
   */
  noteSessionOutcome(outcome: SessionOutcome): void {
    const current = this.sessionOutcome;
    if (outcome === current) return;
    if (outcome === "ended" && (current === "log-out" || current === "account-deleted")) return;
    if (outcome === "log-out" && current === "account-deleted") return;
    this.sessionOutcome = outcome;
    this.sessionOutcomeListeners.notify();
  }

  subscribeSessionOutcome(listener: () => void): () => void {
    return this.sessionOutcomeListeners.subscribe(listener);
  }

  /** Notifies when the user or credential changes, including plan and trial entitlement. */
  subscribeCurrentUser(listener: () => void): () => void {
    return this.currentUserListeners.subscribe(listener);
  }

  restoreCachedUser(user: PersistedAuthUser | null, confirmSession = true): void {
    this.auth.restoreCachedUser(user, confirmSession);
  }

  waitForCookieIdentity(): void {
    this.cookieIdentity = "pending";
    this.bumpRequestAuthScope();
    this.socket.syncAuthState();
    this.emitCurrentUserChange();
  }

  finishCookieIdentityBoot(): void {
    if (this.cookieIdentity !== "pending" || this.sessionTransitions > 0) return;
    const generation = this.sessionRevalidationGeneration;
    if (!this.currentUser) {
      this.cookieIdentity = "unavailable";
      this.bumpRequestAuthScope();
      this.socket.syncAuthState();
      this.emitCurrentUserChange();
    }
    this.scheduleSessionRevalidation(generation);
  }

  isCookieIdentityUnavailable(): boolean {
    return this.cookieIdentity === "unavailable";
  }

  isCookieIdentityUnresolved(): boolean {
    return this.transport.isCookieSessionMode()
      && !this.getCurrentUser()?.id
      && (this.cookieIdentity !== "ready" || this.sessionTransitions > 0 || this.browserCookieFence?.isBlocked() === true);
  }

  /**
   * Whether a browser request that cannot omit same-origin cookies
   * (WebSocket handshakes and XHR uploads) must not start yet because the
   * browser cookie state is unconfirmed or changing (including during a
   * signed-in transition, peer-tab mutation, or after an inconclusive recovery).
   */
  isCookieHandshakeBlocked(): boolean {
    return this.transport.isCookieSessionMode()
      && (this.cookieIdentity !== "ready"
        || this.sessionTransitions > 0
        || this.browserCookieFence?.isBlocked() === true);
  }

  isChangingSession(): boolean {
    return this.sessionTransitions > 0;
  }

  isDisplayScopePending(): boolean {
    return !this.getCurrentUser()?.id && (this.cookieIdentity === "pending" || this.isSignedIn());
  }

  isVerified(): boolean {
    return this.transport.hasSessionCredential() && !!this.getCurrentUser()?.emailVerified;
  }

  /** Null while a replacement credential still awaits its matching user. */
  getVerifiedSessionIdentity(): object | null {
    return this.isVerified() && this.getConfirmedDisplayUser() ? this.verifiedSessionIdentity : null;
  }

  getConfirmedDisplayUser(): AuthUser | null {
    return !this.socketUnverifiedUser
      && this.sessionTransitions === 0
      && !this.isCookieHandshakeBlocked()
      && this.verifiedSessionIdentity !== null
      && this.verifiedSessionCredential === this.transport.getSessionToken()
      ? this.currentUser : null;
  }

  /** What this client currently believes about its session, with no secrets. */
  describeAuthState(): {
    hasSessionCredential: boolean;
    hasSessionToken: boolean;
    sessionChecked: boolean;
    sessionRequestInFlight: boolean;
    trace: Array<{ at: number; event: string; token: boolean; user: string }>;
    currentUser: {
      id: string;
      emailVerified: boolean;
      plan: string | null;
      effectivePlan: string | null;
      trialEndsAt: string | null;
    } | null;
  } {
    const user = this.getCurrentUser();
    return {
      hasSessionCredential: this.transport.hasSessionCredential(),
      hasSessionToken: !!this.transport.getSessionToken(),
      sessionChecked: this.sessionChecked,
      sessionRequestInFlight: !!this.sessionRequest,
      trace: [...this.authTrace],
      currentUser: user
        ? {
          id: user.id,
          emailVerified: user.emailVerified === true,
          plan: user.plan ?? null,
          effectivePlan: user.effectivePlan ?? null,
          trialEndsAt: user.trialEndsAt ?? null,
        }
        : null,
    };
  }

  private traceAuth(event: string, user: AuthUser | null = this.currentUser): void {
    this.authTrace.push({
      at: Date.now(),
      event,
      token: !!this.transport.getSessionToken(),
      user: user ? (user.emailVerified ? "verified" : "unverified") : "none",
    });
    if (this.authTrace.length > 24) this.authTrace.shift();
  }

  private setCurrentUser(user: AuthUser | null, confirmSession = true, confirmVerification = confirmSession): void {
    const sameAccount = this.currentUser?.id === user?.id;
    const previous = this.getCurrentUser();
    const previousCookieIdentity = this.cookieIdentity;
    const previousConfirmed = this.verifiedSessionIdentity !== null;
    this.traceAuth("setCurrentUser", user);
    this.currentUser = user;
    if (confirmVerification || !sameAccount || !user) this.socketUnverifiedUser = null;
    else if (this.socketUnverifiedUser) this.socketUnverifiedUser = { ...user, emailVerified: false };
    const changed = this.socketEntitlementKey(previous) !== this.socketEntitlementKey(this.getCurrentUser());
    if (confirmSession) {
      this.cookieIdentity = "ready";
      this.pendingCookieSignOut = null;
      this.clearSessionRevalidationTimer();
      const credential = this.transport.getSessionToken();
      // The same account on the same credential, confirmed again, is the same
      // session: every launch restores one and then checks it, and a new
      // identity for that answer retired the first sync while it was reading
      // the workspace, which was then read a second time before it applied.
      const sameSession = sameAccount && this.verifiedSessionIdentity !== null && this.verifiedSessionCredential === credential;
      if (!user) this.verifiedSessionIdentity = null;
      else if (!sameSession) this.verifiedSessionIdentity = {};
      this.verifiedSessionCredential = credential;
    } else if (!sameAccount || !user) {
      this.verifiedSessionIdentity = null;
    }
    // Another account, a plan change, or leaving a fenced/unconfirmed cookie boot reads other answers:
    // no later read may join one sent before, and retries must stay within the same scope.
    if (changed || this.cookieIdentity !== previousCookieIdentity || (this.verifiedSessionIdentity !== null) !== previousConfirmed) {
      this.bumpRequestAuthScope();
    }
    this.socket.syncAuthState({ reconnect: changed });
    this.emitCurrentUserChange();
  }

  private emitCurrentUserChange(): void {
    this.currentUserListeners.notify();
  }

  private updateCurrentUser(updater: (user: AuthUser) => AuthUser, confirmVerification = false): void {
    if (!this.currentUser) return;
    // A socket/profile update is metadata, not proof that a replacement
    // credential belongs to this user. Keep its existing binding, even null.
    this.setCurrentUser(updater(this.currentUser), false, confirmVerification);
  }

  private socketEntitlementKey(user: AuthUser | null): string {
    if (!user) return "anonymous";
    return [
      user.id,
      user.emailVerified === true ? "verified" : "unverified",
      user.plan,
      // A trial starting or lapsing changes the stream entitlement without touching `plan`.
      user.effectivePlan,
      user.tier,
    ].join(":");
  }

  private requireCapturedSession(message: string): void {
    if (this.transport.hasSessionCredential()) return;
    this.transport.setWebSocketToken(null);
    this.setCurrentUser(null);
    throw new Error(message);
  }

  private async request<T>(path: string, options?: RequestInit, canApplySession?: () => boolean): Promise<T> {
    const authScopeAtStart = this.getRequestAuthScope();
    if (options?.signal && (
      options.signal === this.pendingDeletion?.signal || options.signal === this.activeCookieSignOut?.signal
    )) {
      const mutation: SessionMutationRequest = { ...options, [mutationSignal]: options.signal };
      options = mutation;
    }
    try {
      return await this.transport.request<T>(path, options, canApplySession);
    } catch (error) {
      // A session the service could not read for a moment is answered as if it had no plan, so an account that has
      // Pro is asked for once more before its read counts as refused.
      const reads = (options?.method ?? "GET").toUpperCase() === "GET";
      if (!reads || !isProRequired(error) || !hasProAccess(this.currentUser)) throw error;
      if (!path.startsWith("/auth/") && this.getRequestAuthScope() !== authScopeAtStart) throw error;
      await pause(REFUSED_PRO_READ_RETRY_MS, options?.signal);
      if (!path.startsWith("/auth/") && this.getRequestAuthScope() !== authScopeAtStart) throw error;
      if (!hasProAccess(this.currentUser)) throw error;
      return this.transport.request<T>(path, options, canApplySession);
    }
  }

  /** Executes a Gloom Cloud API request using the active session and renderer transport. */
  async requestJson<T>(path: string, options?: RequestInit): Promise<T> {
    return this.request<T>(path, options);
  }

  private getSocketAuthToken(): string | null {
    return this.transport.getSocketAuthToken();
  }

  async ensureVerifiedSession(): Promise<AuthUser | null> {
    if (!this.transport.hasSessionCredential()) return null;
    if (!this.currentUser && !this.sessionChecked) await this.getSession();
    const user = this.getCurrentUser();
    return user?.emailVerified ? user : null;
  }

  signUp(email: string, username: string, name: string, password: string) {
    return this.withSessionTransition((isCurrent, signal) => this.auth.signUp(email, username, name, password, isCurrent, signal));
  }
  signIn(email: string, password: string) {
    return this.withSessionTransition((isCurrent, signal) => this.auth.signIn(email, password, isCurrent, signal));
  }
  signOut(): Promise<void> {
    const deletion = this.pendingDeletion;
    if (deletion && this.sessionTransition === deletion.settled) {
      // A deletion can itself end the session. Only sign out a surviving
      // session if it still belongs to the original request.
      return deletion.settled.then(() => {
        if (!this.currentUser) return;
        if (!deletion.ownsSession() || !this.getConfirmedDisplayUser()) {
          throw new Error("Another sign-in replaced this request.");
        }
        return this.signOut();
      });
    }
    // Never queue a sign-out behind a login, even if the old credential is
    // still visible while the replacement response body is being read.
    if (this.isChangingSession()) {
      return Promise.reject(new ApiRequestError("Your session is updating. Please wait a moment and try again.", 409, undefined, "cookie_fence"));
    }
    const browser = this.transport.isCookieSessionMode();
    const token = this.transport.getSessionToken();
    const userId = this.currentUser?.id;
    const identity = this.cookieIdentity;
    const retry = this.pendingCookieSignOut;
    const retryToken = token === null ? this.getPendingCookieSignOutToken() : null;
    const hasToken = token !== null || retryToken !== null;
    if (browser && this.browserCookieFence?.isBlocked()) {
      return Promise.reject(new ApiRequestError("Your session is updating in another tab. Try again in a moment.", 409, undefined, "cookie_fence"));
    }
    if (browser && !hasToken && !this.canSendAmbientCookieSignOut()) {
      return Promise.reject(new ApiRequestError("Cannot sign out until the active browser session is verified.", 409, undefined, "cookie_fence"));
    }
    return this.withSessionTransition(async (isCurrent, signal) => {
      const ownsSession = () => isCurrent()
        && this.currentUser?.id === userId
        && this.transport.getSessionToken() === token
        && this.cookieIdentity === identity
        && this.pendingCookieSignOut === retry;
      if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
      if (browser && this.browserCookieFence?.isBlocked()) {
        throw new ApiRequestError("Your session is updating in another tab. Try again in a moment.", 409, undefined, "cookie_fence");
      }
      // A deliberate log-out supersedes a previous inconclusive deletion.
      if (this.currentUser && this.sessionOutcome === "account-deleted") {
        this.noteSessionOutcome("signed-in");
        if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
      }
      this.noteSessionOutcome("log-out");
      if (!ownsSession()) throw new Error("Another sign-in replaced this request.");
      if (browser) this.activeCookieSignOut = { signal, hasToken, ownsSession };
      try {
        return await this.auth.signOut(ownsSession, signal, retryToken);
      } finally {
        this.activeCookieSignOut = null;
      }
    }, false);
  }
  changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const initiatingUser = this.getConfirmedDisplayUser();
    if (!initiatingUser || this.isChangingSession() || this.isCookieHandshakeBlocked()) {
      return Promise.reject(new Error("Your session is updating. Please wait a moment and try again."));
    }
    const initiatingUserId = initiatingUser.id;
    const initiatingCredential = this.transport.getSessionToken();
    return this.withSessionTransition((isCurrent, signal) => {
      if (this.currentUser?.id !== initiatingUserId || this.transport.getSessionToken() !== initiatingCredential) {
        throw new Error("Another sign-in replaced this request.");
      }
      return this.auth.changePassword(currentPassword, newPassword, isCurrent, signal);
    }, true, { retireAdoptedCookieTokenBeforeRequest: false });
  }

  /** Only the deletion request itself may carry cookies while its session is changing. */
  consumeAccountDeletionAuthorization(request: RequestInit): boolean {
    const deletion = this.pendingDeletion;
    if (
      !this.isChangingSession()
      || !deletion?.signal
      || deletion.signal.aborted
      || deletion.signal !== (request as SessionMutationRequest)[mutationSignal]
      || !deletion.ownsSession()
    ) return false;
    deletion.signal = null;
    return true;
  }

  async deleteAccount(password?: string): Promise<void> {
    if (this.transport.isCookieSessionMode() && this.browserCookieFence?.isBlocked()) {
      throw new ApiRequestError("Your session is updating in another tab. Try again in a moment.", 409, undefined, "cookie_fence");
    }
    const user = this.getConfirmedDisplayUser();
    if (!user) {
      if (!this.currentUser && !this.isChangingSession() && !this.isCookieHandshakeBlocked()) {
        throw new ApiRequestError("Unauthorized", 401);
      }
      throw new ApiRequestError("Your session is updating. Please wait a moment and try again.", 409, undefined, "cookie_fence");
    }
    const credential = this.transport.getSessionToken();
    const ownsDeletion = () => this.currentUser?.id === user.id && this.transport.getSessionToken() === credential;
    return this.withSessionTransition((isCurrent, signal) => {
      if (!ownsDeletion()) throw new Error("Another sign-in replaced this request.");
      return this.auth.deleteAccount(password, isCurrent, signal);
    }, true, { retireAdoptedCookieTokenBeforeRequest: false, ownsDeletion });
  }

  /** Cookies can change before an auth response's body arrives, including ones the browser hides. */
  private async withSessionTransition<T>(
    run: (isCurrent: () => boolean, signal: AbortSignal) => Promise<T>,
    reconcileFailure = true,
    options?: { retireAdoptedCookieTokenBeforeRequest?: boolean; ownsDeletion?: () => boolean },
  ): Promise<T> {
    const releaseCookieFence = this.transport.isCookieSessionMode()
      ? this.browserCookieFence?.beginSessionTransition()
      : undefined;
    const previous = this.sessionTransition;
    this.cancelSessionRevalidation();
    let revalidationGeneration = this.sessionRevalidationGeneration;
    const generation = this.sessionInstallationGeneration;
    const isCurrent = () => generation === this.sessionInstallationGeneration;
    const controller = new AbortController();
    // Reserve the queue before notifying listeners, which can start another mutation.
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    this.sessionTransition = settled;
    const ownsDeletion = options?.ownsDeletion;
    if (ownsDeletion) {
      this.pendingDeletion = { signal: controller.signal, settled, ownsSession: () => isCurrent() && ownsDeletion() };
    }
    this.activeSessionTransitionControllers.add(controller);
    const initiatingIdentity = this.verifiedSessionIdentity;
    const wasChecked = this.sessionChecked;
    this.sessionTransitions += 1;
    this.sessionChecked = false;
    this.verifiedSessionIdentity = null;
    this.sessionRequestGeneration += 1;
    this.bumpRequestAuthScope();
    if (this.transport.isCookieSessionMode()) this.socket.syncAuthState();
    this.emitCurrentUserChange();
    let needsRevalidation = false;
    const operation = (async () => {
      // Serialize credential-changing requests so a late response cannot pair
      // one account's user with another request's installed cookie.
      if (previous) await previous;
      try {
        if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
        const retireBeforeRequest = options?.retireAdoptedCookieTokenBeforeRequest ?? reconcileFailure;
        if (retireBeforeRequest && this.transport.isCookieSessionMode() && this.transport.getSessionToken() !== null) {
          this.retireAdoptedCookieToken();
        }
        // An earlier queued sign-out may have retired retries while clearing its token.
        revalidationGeneration = this.sessionRevalidationGeneration;
        this.sessionRequestGeneration += 1;
        const result = await run(isCurrent, controller.signal);
        if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
        return result;
      } catch (error) {
        if (!isCurrent() || (ownsDeletion && !ownsDeletion())) {
          throw new Error("Another sign-in replaced this request.");
        }
        if (ownsDeletion) {
          // A refusal leaves the initiating session intact. Native credentials
          // also survive an unanswered request until the server rejects them.
          if (!this.transport.isCookieSessionMode() || (isDeletionRefused(error) && error.code !== "cookie_fence")) {
            this.verifiedSessionIdentity = initiatingIdentity;
            this.sessionChecked = wasChecked;
            throw error;
          }
          // The browser may have removed the cookie before the body failed.
          this.retireAdoptedCookieToken();
          if (!isCurrent()) throw new Error("Another sign-in replaced this request.");
        }
        this.verifiedSessionIdentity = null;
        this.sessionChecked = false;
        if (reconcileFailure && this.transport.hasSessionCredential()) {
          // A failed body may already have changed the cookie. A fresh session
          // check is the only way to resume; retry if it cannot validate yet.
          needsRevalidation = true;
          this.sessionRequestGeneration += 1;
          await this.revalidateSession(() => isCurrent()
            && revalidationGeneration === this.sessionRevalidationGeneration, true).catch((failure) => {
            if (!isCurrent()) return;
            this.verifiedSessionIdentity = null;
            logFailure("cloud.auth", "Could not restore the session after an auth request failed")(failure);
          });
        }
        throw error;
      } finally {
        this.activeSessionTransitionControllers.delete(controller);
        if (isCurrent()) this.sessionRequestGeneration += 1;
        this.sessionTransitions -= 1;
        if (isCurrent() && needsRevalidation) {
          if (this.sessionTransitions === 0 && !this.sessionChecked
            && this.transport.isCookieSessionMode() && this.cookieIdentity !== "unavailable") {
            this.cookieIdentity = "unavailable";
          }
          this.scheduleSessionRevalidation(revalidationGeneration);
        }
        releaseCookieFence?.();
        this.bumpRequestAuthScope();
        if (this.sessionTransitions === 0 && this.transport.isCookieSessionMode()) {
          this.socket.syncAuthState();
        }
        this.emitCurrentUserChange();
      }
    })();
    const finish = () => {
      if (this.pendingDeletion?.settled === settled) this.pendingDeletion = null;
      if (this.sessionTransition === settled) this.sessionTransition = null;
      resolve();
    };
    void operation.then(finish, finish);
    return operation;
  }

  private clearSessionRevalidationTimer(): void {
    if (this.sessionRevalidationTimer !== null) clearTimeout(this.sessionRevalidationTimer);
    this.sessionRevalidationTimer = null;
  }

  private cancelSessionRevalidation(): void {
    this.sessionRevalidationGeneration += 1;
    this.clearSessionRevalidationTimer();
  }

  /** Revalidate after an inconclusive auth response or browser boot. */
  private scheduleSessionRevalidation(generation: number, delay = SESSION_REVALIDATION_INITIAL_MS): void {
    const isCurrent = () => generation === this.sessionRevalidationGeneration;
    const needsRevalidation = () => isCurrent() && this.sessionTransitions === 0
      && !this.sessionChecked && this.verifiedSessionIdentity === null && this.transport.hasSessionCredential();
    if (!needsRevalidation() || this.sessionRevalidationTimer !== null) return;
    this.sessionRevalidationTimer = setTimeout(() => {
      this.sessionRevalidationTimer = null;
      if (!needsRevalidation()) return;
      void this.revalidateSession(isCurrent).catch((error) => {
        if (isCurrent()) logFailure("cloud.auth", "Retry session validation failed")(error);
      }).finally(() => {
        this.scheduleSessionRevalidation(generation, Math.min(delay * 2, SESSION_REVALIDATION_MAX_MS));
      });
    }, delay);
    this.sessionRevalidationTimer.unref?.();
  }

  private async revalidateSession(isCurrent: () => boolean, duringTransition = false): Promise<void> {
    const user = await this.readSession(isCurrent, duringTransition);
    const credential = this.getSessionToken();
    if (user || !credential || !isCurrent()) return;
    // A native null-session response can retain a usable token. Validate it
    // through the account endpoint, without pairing it with a cached user.
    this.sessionChecked = false;
    const previousUser = this.currentUser;
    const canApply = () => isCurrent() && this.getSessionToken() === credential && this.currentUser === previousUser;
    try {
      const profile = await this.auth.getAccountProfile(canApply);
      if (!canApply()) return;
      this.sessionChecked = true;
      this.auth.restoreCachedUser({ ...profile, updatedAt: profile.updatedAt ?? undefined });
    } catch (error) {
      if (!canApply()) return;
      if (error instanceof ApiRequestError && error.status === 401) {
        this.noteSessionOutcome("ended");
        this.installSessionToken(null);
        return;
      }
      throw error;
    }
  }

  /** Drops any in-flight session read so a follow-up check sees a cookie changed in another tab. */
  invalidatePendingSessionCheck(): void {
    this.sessionRequestGeneration += 1;
    this.sessionRequest = null;
    this.sessionChecked = false;
    this.sessionCheckedAt = null;
  }

  /**
   * What a session check made within `maxAgeMs` found for the credential in place, or undefined when
   * none did and the server has to be asked.
   */
  recentSession(maxAgeMs: number): { user: AuthUser | null } | undefined {
    if (
      !this.sessionChecked
      || this.sessionCheckedAt === null
      || this.sessionTransitions > 0
      || this.isCookieHandshakeBlocked()
      || this.sessionRequest
      || this.socketUnverifiedUser
    ) return undefined;
    if (Date.now() - this.sessionCheckedAt > maxAgeMs) return undefined;
    return { user: this.currentUser };
  }

  async getSession(isCurrent: () => boolean = () => true): Promise<AuthUser | null> {
    return this.readSession(isCurrent, false);
  }

  private async readSession(isCurrent: () => boolean, allowDuringTransition: boolean): Promise<AuthUser | null> {
    if (!isCurrent()) return this.currentUser;
    if (!allowDuringTransition && this.sessionTransitions > 0) {
      this.traceAuth("getSession:fenced-transition");
      return this.currentUser;
    }
    const existing = this.sessionRequest;
    if (existing?.isCurrent()
      && existing.user === this.currentUser
      && existing.credential === this.getSessionToken()) {
      existing.consumers.push(isCurrent);
      this.traceAuth("getSession:joined-inflight");
      return existing.promise;
    }
    this.traceAuth("getSession:start");
    const fence = this.transport.isCookieSessionMode() ? this.browserCookieFence : null;
    if (this.transport.getSessionToken() !== null && fence?.getEpoch() === null) {
      throw new ApiRequestError("Cannot verify browser session storage.", 409, undefined, "cookie_fence");
    }
    if (fence?.isBlocked() && this.transport.getSessionToken() !== null) {
      this.retireAdoptedCookieToken(true);
    }
    const adoptedTokenTransition = fence?.beginAdoptedTokenCheck?.(this.transport.getSessionToken());
    try {
      const generation = ++this.sessionRequestGeneration;
      const peerActiveAtStart = fence?.isPeerTransitionActive() === true;
      const externalEpochAtStart = fence?.getEpoch();
      if (externalEpochAtStart === null) {
        throw new ApiRequestError("Cannot verify browser session storage.", 409, undefined, "cookie_fence");
      }
      const consumers = [isCurrent];
      const canApply = () => generation === this.sessionRequestGeneration
        && (allowDuringTransition || this.sessionTransitions === 0)
        && (!this.transport.isCookieSessionMode()
          || (!peerActiveAtStart
            && this.browserCookieFence === fence
            && !fence?.isPeerTransitionActive()
            && fence?.getEpoch() === externalEpochAtStart))
        && consumers.some((consumer) => consumer());
      const onValidated = () => {
        if (!this.transport.isCookieSessionMode() || !canApply()) return;
        const wasBlocked = this.isCookieHandshakeBlocked();
        if (externalEpochAtStart !== undefined) fence?.markEpochVerified(externalEpochAtStart);
        if (wasBlocked && !this.isCookieHandshakeBlocked()) {
          this.bumpRequestAuthScope();
        }
      };
      const request: PendingSessionRequest = {
        consumers,
        isCurrent: canApply,
        user: this.currentUser,
        credential: this.getSessionToken(),
        promise: this.auth.getSession(canApply, onValidated)
          .then(({ user, validated }) => {
            if (validated && canApply()) {
              this.sessionChecked = true;
              this.sessionCheckedAt = Date.now();
              this.clearSessionRevalidationTimer();
              if (this.cookieIdentity !== "ready") {
                this.cookieIdentity = "ready";
                this.pendingCookieSignOut = null;
                this.bumpRequestAuthScope();
                this.socket.syncAuthState();
                this.emitCurrentUserChange();
              }
            }
            this.traceAuth(validated ? "getSession:done" : "getSession:retained", user);
            return user;
          })
          .catch((error) => {
            this.traceAuth(`getSession:error:${error instanceof Error ? error.message.slice(0, 60) : "unknown"}`);
            throw error;
          })
          .finally(() => {
            if (this.sessionRequest === request) this.sessionRequest = null;
            adoptedTokenTransition?.();
          }),
      };
      this.sessionRequest = request;
      return request.promise;
    } catch (error) {
      adoptedTokenTransition?.();
      throw error;
    }
  }

  /**
   * Creates a Stripe checkout session for a Cloud plan, Pro when none is named. `link` is a short link to
   * the same checkout, to read or scan on another device, and the page the
   * browser opens: it leads through the server, which sees what the browser
   * carries (an invite link it opened). `url` is Stripe's page, which older
   * servers send alone. `lang` is the app's language, for the text the server
   * adds to the checkout page.
   */
  async createCloudCheckout(
    returnTo?: string,
    interval: "month" | "year" = "month",
    plan: PaidCloudPlan = "pro",
  ): Promise<CloudCheckout> {
    return this.request<CloudCheckout>("/stripe/checkout", {
      method: "POST",
      // Pro is what a server from before Plus sells whatever it is sent, so it is left unsaid.
      body: JSON.stringify({ returnTo, interval, lang: getLanguage(), ...(plan === "plus" ? { plan } : {}) }),
    });
  }

  /**
   * A trial checkout for someone with no account yet: Stripe asks for the email and the account is made from
   * it. Only for a page on the web, whose cookie brings that account's sign-in back. Rejects when the server
   * wants an account first (someone is signed in, an invite was opened, or the server has it turned off).
   */
  async createGuestCheckout(plan: PaidCloudPlan, interval: "month" | "year", returnTo: string, visitorId?: string): Promise<{ url: string }> {
    return this.request<{ url: string }>("/stripe/cloud/guest-checkout", {
      method: "POST",
      body: JSON.stringify({ plan, interval, returnTo, lang: getLanguage(), ...(visitorId ? { visitorId } : {}) }),
    });
  }

  async checkCloudTrial(sessionId: string): Promise<TrialCheck> {
    return this.request("/stripe/cloud/trial-check", { method: "POST", body: JSON.stringify({ sessionId }) });
  }

  /** The server rechecks ownership, the decline, trial eligibility and the retry cap. */
  async retryCloudTrial(sessionId: string): Promise<CloudCheckout> {
    return this.request("/stripe/cloud/trial-check/retry", { method: "POST", body: JSON.stringify({ sessionId }) });
  }

  /**
   * Moves the account's own subscription to the other plan, on the billing
   * interval it has. Moving up charges the difference for the days left;
   * during a trial nothing is charged. Rejects with the server's reason when
   * the subscription cannot move (no subscription, a declined card).
   */
  async switchCloudPlan(
    plan: PaidCloudPlan,
    /** Set when the move is taken in the cancel flow instead of cancelling: why they were leaving. */
    leaving?: CloudCancelFeedback,
  ): Promise<{ plan: PaidCloudPlan; interval: "month" | "year"; amount: number; trialing: boolean }> {
    return this.request("/stripe/subscription/plan", {
      method: "POST",
      body: JSON.stringify(leaving ? { plan, source: "cancel_flow", ...cancelFeedbackBody(leaving) } : { plan, source: "plans" }),
    });
  }

  async recordResearchActivity(payload: {
    event: import("./research-activity").ResearchActivity; eventId: string;
    surface: "web" | "desktop" | "tui" | "cli"; anonymousId?: string;
    attribution?: Record<string, string>; feature?: import("./research-activity").ResearchFeature;
    tab?: string; desks?: readonly string[]; placement?: string;
    cta?: "login" | "signup"; reason?: string; dialogId?: string; errorCode?: string;
  }): Promise<void> {
    await this.request("/activity/research", { method: "POST", body: JSON.stringify(payload) });
  }

  /** Stores a verified user's public terminal snapshot or pane handoff. */
  async createTerminalShare(payload: unknown, signal?: AbortSignal): Promise<{ id: string; expiresAt: string }> {
    return this.request<{ id: string; expiresAt: string }>("/shares", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  }

  /**
   * A broker connection held by the Cloud account, under `/brokers/{broker}`.
   * Broker plugins reach it through `gloomberb/broker`, so the path is confined
   * to that prefix rather than the whole API.
   */
  async brokerRequest<T>(
    broker: string,
    path: string,
    options: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(broker)) throw new Error(`Invalid broker id "${broker}".`);
    // A path, or a query alone (`connectors` takes `?loopback=1`).
    if (path !== "" && (!/^[/?][A-Za-z0-9/_.~%?=&-]*$/.test(path) || path.includes(".."))) {
      throw new Error(`Invalid broker path "${path}".`);
    }
    return this.request<T>(`/brokers/${broker}${path}`, {
      method: options.method ?? "GET",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  /** Stripe billing portal for an account that already has a subscription. */
  async createBillingPortal(): Promise<{ url: string }> {
    return this.request<{ url: string }>("/stripe/portal", { method: "POST", body: JSON.stringify({}) });
  }

  async createInvoicePayment(): Promise<{ url: string }> {
    const result = await this.request<{ url: string }>("/stripe/pay-invoice", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const url = new URL(result.url);
    if (url.origin !== "https://invoice.stripe.com" || url.username || url.password) {
      throw new Error("Could not open invoice payment.");
    }
    return { url: url.href };
  }

  /** Whether this account's monthly Pro can move to yearly billing; reads only. */
  async getCloudYearlyPlan(): Promise<CloudYearlyPlanStatus> {
    return readYearlyPlanStatus(await this.request<unknown>("/stripe/subscription/yearly", { method: "GET" }));
  }

  /** The exact charge of switching to yearly now. Charges nothing. */
  async previewCloudYearlyPlan(): Promise<CloudYearlyReview> {
    const body = await this.request<{ review?: unknown }>("/stripe/subscription/yearly/preview", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const review = readYearlyReview(body?.review);
    if (!review) throw new Error("Couldn't work out the yearly total. Try again in a minute.");
    return review;
  }

  /**
   * Switches to yearly billing for exactly what `token`'s review showed. Call it
   * only after the person confirmed that review. Refusals (a total that moved,
   * a switch already going through) are ApiRequestErrors; `yearlyRefusalCode`
   * names them.
   */
  async confirmCloudYearlyPlan(token: string): Promise<CloudYearlyResult> {
    const body = await this.request<unknown>("/stripe/subscription/yearly/confirm", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
    const result = readYearlyResult(body);
    if (!result) throw new Error("We couldn't confirm the switch. Refresh your account before trying again.");
    return result;
  }

  /**
   * Ends the Pro trial and Pro now, unbilled. Call it only once the person
   * confirmed a warning that says so. `endedNow` is false when the server
   * scheduled the cancel at the period end instead: the subscription was no
   * longer in its trial, or the server predates ending a trial early. The
   * reason and note, when given, go to the billing provider with the cancel.
   */
  async endCloudTrial(feedback: CloudCancelFeedback = {}): Promise<{ canceled: boolean; endedNow?: boolean }> {
    return this.request<{ canceled: boolean; endedNow?: boolean }>("/stripe/subscription/cancel", {
      method: "POST",
      body: JSON.stringify({ ...cancelFeedbackBody(feedback), endTrialNow: true }),
    });
  }

  /**
   * Stops a paid Pro plan from renewing: it keeps Pro to the end of the period
   * it paid for. The same request gloom.sh's cancel window sends, the reason
   * and note with it when given. Call it only once the person confirmed.
   */
  async cancelCloudSubscription(feedback: CloudCancelFeedback = {}): Promise<{ canceled: boolean; endedNow?: boolean }> {
    return this.request<{ canceled: boolean; endedNow?: boolean }>("/stripe/subscription/cancel", {
      method: "POST",
      body: JSON.stringify(cancelFeedbackBody(feedback)),
    });
  }

  /**
   * The save offer and the kept price the cancel flow shows, read as it opens.
   * The server counts this as the cancel flow starting.
   */
  async getCloudRetentionOffer(options?: { signal?: AbortSignal }): Promise<CloudRetentionOfferAnswer> {
    const body = await this.request<Partial<CloudRetentionOfferAnswer> | null>("/stripe/subscription/retention-offer", {
      method: "GET",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const kept = body?.keptPrice;
    const plus = body?.plusOffer;
    return {
      ...parseRetentionOfferBase(body),
      keptPrice: kept && Number.isFinite(kept.amount) && Number.isFinite(kept.listAmount)
        && (kept.interval === "month" || kept.interval === "year")
        ? { amount: kept.amount, listAmount: kept.listAmount, interval: kept.interval }
        : null,
      // Plus instead of leaving; a server from before Plus sends none.
      plusOffer: plus && Number.isFinite(plus.amount) && (plus.interval === "month" || plus.interval === "year")
        ? { amount: plus.amount, interval: plus.interval }
        : null,
    };
  }

  /** Takes the save offer the cancel flow showed, with the reason and note picked. */
  async acceptCloudRetentionOffer(feedback: CloudCancelFeedback = {}): Promise<{ offer: CloudRetentionOffer | null; extendedTrialEndsAt: string | null }> {
    const body = await this.request<{ offer?: unknown; extendedTrialEndsAt?: unknown } | null>("/stripe/subscription/retention-offer", {
      method: "POST",
      body: JSON.stringify(cancelFeedbackBody(feedback)),
    });
    return parseRetentionOfferBase(body);
  }

  async getSyncSnapshot(): Promise<CloudSyncSnapshotResponse> {
    return this.request<CloudSyncSnapshotResponse>("/sync/snapshot", { method: "GET" });
  }

  /**
   * `baseRevision` goes out as If-Match: the server ignores the body field and
   * would replace a snapshot another device wrote since this one pulled. With
   * the header it refuses that write (409), raised as SyncRevisionConflictError
   * so the controller pulls again instead.
   */
  async putSyncSnapshot(snapshot: SyncSnapshot, options?: { baseRevision?: number | null; keepalive?: boolean }): Promise<CloudSyncPushResponse> {
    const baseRevision = options?.baseRevision ?? null;
    const body = JSON.stringify({ snapshot, baseRevision });
    try {
      return await this.request<CloudSyncPushResponse>("/sync/snapshot", {
        method: "PUT",
        ...(baseRevision !== null ? { headers: { "If-Match": String(baseRevision) } } : {}),
        body,
        // A browser refuses a larger one outright; sent as an ordinary request it still lands unless the page closes.
        ...(options?.keepalive && new Blob([body]).size <= MAX_KEEPALIVE_BYTES ? { keepalive: true } : {}),
      });
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) throw new SyncRevisionConflictError(error.message);
      throw error;
    }
  }

  async #fetchLayoutById<T>(id: string, query: string, parse: (raw: unknown) => T | null, options?: { signal?: AbortSignal }): Promise<T | null> {
    if (!isMarketplaceLayoutId(id)) return null;
    const raw = await nullOnNotFound(this.request<unknown>(`/layouts/${encodeURIComponent(id)}${query}`, { method: "GET", signal: options?.signal }));
    return raw === null ? null : parse(raw);
  }

  getMarketplaceLayout(id: string, options?: { signal?: AbortSignal }): Promise<LayoutMarketplaceEntry | null> {
    return this.#fetchLayoutById(id, "", parseMarketplaceLayoutEntry, options);
  }

  async listMarketplaceLayouts(options?: { signal?: AbortSignal }): Promise<LayoutMarketplaceEntry[]> {
    return requireLayoutData(
      parseMarketplaceLayoutList(await this.request<unknown>("/layouts", { method: "GET", signal: options?.signal })),
      "The layout marketplace returned invalid data.",
    );
  }

  async publishMarketplaceLayout(name: string, payload: LayoutMarketplacePayload, options?: { signal?: AbortSignal }): Promise<LayoutMarketplaceEntry> {
    return requireLayoutData(
      parseMarketplaceLayoutEntry(await this.request<unknown>("/layouts", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), ...payload }),
        signal: options?.signal,
      })),
      "The layout marketplace returned invalid data.",
    );
  }

  // Cloud layouts: the full, revisioned shape behind ?v=2 and the new routes.

  getCloudLayout(id: string, options?: { signal?: AbortSignal }): Promise<CloudLayoutEntry | null> {
    return this.#fetchLayoutById(id, "?v=2", parseCloudLayoutEntry, options);
  }

  async listTeamLayouts(teamId: string, options?: { signal?: AbortSignal }): Promise<CloudLayoutEntry[]> {
    return requireLayoutData(
      parseCloudLayoutList(await this.request<unknown>(`/teams/${encodeURIComponent(teamId)}/layouts`, { method: "GET", signal: options?.signal })),
      "The layout service returned invalid data.",
    );
  }

  async publishTeamLayout(
    teamId: string,
    name: string,
    payload: LayoutMarketplacePayload,
    options: { requires?: LayoutRequirement[]; note?: string | null; visibility?: "team" | "public" } = {},
  ): Promise<CloudLayoutEntry> {
    return requireLayoutData(
      parseCloudLayoutEntry(await this.request<unknown>(`/teams/${encodeURIComponent(teamId)}/layouts`, {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          ...payload,
          requires: options.requires ?? [],
          ...(options.note ? { note: options.note } : {}),
          ...(options.visibility ? { visibility: options.visibility } : {}),
        }),
      })),
      "The layout service returned invalid data.",
    );
  }

  /**
   * Appends a revision. `expectedRevision` is sent as If-Match; a 412 becomes
   * a LayoutRevisionConflictError carrying the revision the server holds now.
   */
  async publishLayoutRevision(
    id: string,
    payload: LayoutMarketplacePayload,
    options: { expectedRevision?: number; requires?: LayoutRequirement[]; note?: string | null; name?: string } = {},
  ): Promise<CloudLayoutEntry> {
    return requireLayoutData(
      parseCloudLayoutEntry(await putWithRevision<unknown, CloudLayoutEntry>(
        (path, init) => this.request(path, init),
        `/layouts/${encodeURIComponent(id)}`,
        {
          ...payload,
          requires: options.requires ?? [],
          ...(options.note ? { note: options.note } : {}),
          ...(options.name ? { name: options.name } : {}),
        },
        {
          expected: options.expectedRevision,
          loadCurrent: () => this.getCloudLayout(id),
          conflict: LayoutRevisionConflictError,
        },
      )),
      "The layout service returned invalid data.",
    );
  }

  /**
   * Resolves a natural-language command-bar query into runnable command-bar
   * inputs. Requires a verified session; free accounts are included. The
   * request is bounded client-side so a stalled upstream cannot hold the
   * command bar in its loading state. The server keeps the query and answers
   * with a `searchId` unless told `log: false`, so an opt-out has to be sent
   * explicitly.
   */
  async assistCommand(
    query: string,
    commands: AssistCommandDescriptor[],
    options?: { signal?: AbortSignal; log?: boolean },
  ): Promise<AssistCommandResponse> {
    const controller = new AbortController();
    const callerSignal = options?.signal;
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
      abortFromCaller();
    } else {
      callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
    }

    try {
      const request = this.request<AssistCommandResponse>("/assist/command", {
        method: "POST",
        body: JSON.stringify({
          query: query.trim().slice(0, ASSIST_QUERY_MAX_LENGTH),
          commands: commands.slice(0, ASSIST_COMMAND_LIMIT).map(capAssistArgOptions),
          ...(options?.log !== undefined ? { log: options.log } : {}),
        }),
        signal: controller.signal,
      });
      return await withDeadline(
        request,
        ASSIST_REQUEST_TIMEOUT_MS,
        `Assist request timed out after ${ASSIST_REQUEST_TIMEOUT_MS}ms`,
        (error) => controller.abort(error),
      );
    } finally {
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  }

  /**
   * Stores how a command-bar search ended, to improve search. Fire and
   * forget: sent only with a signed-in session, it never throws and never
   * waits, and a report that fails is dropped.
   */
  reportCommandSearch(report: CommandSearchReport): void {
    try {
      if (!this.isSignedIn()) return;
      void this.telemetry.reportCommandSearch(report).catch(logFailure("cloud-telemetry", "Command search report failed"));
    } catch (error) {
      logFailure("cloud-telemetry", "Command search reporting failed")(error);
      /* A report must never get in the way of the command bar. */
    }
  }

  /** Opens or closes the realtime connection to match what wants it now. */
  syncSocket(): void {
    this.socket.syncAuthState();
  }

  dispose(): void {
    this.cancelSessionRevalidation();
    this.sessionInstallationGeneration += 1;
    this.abortSessionTransitions();
    this.sessionRequestGeneration += 1;
    this.sessionRequest = null;
    this.pendingCookieSignOut = null;
    this.activeCookieSignOut = null;
    this.bumpRequestAuthScope();
    this.socket.dispose();
    this.transport.dispose();
  }

  /**
   * The sub-APIs' methods on the client, as the interface above declares
   * them: every method of a sub-API but the ones the client runs itself
   * (`own`), and the chat, socket and notes methods by their mapped names. A
   * name the client defines is never replaced.
   */
  static {
    const proto = GloomApiClient.prototype as unknown as Record<string, unknown>;
    const bind = (get: (client: GloomApiClient) => object, targetKey: string, sourceKey: string) => {
      if (targetKey in proto) return;
      proto[targetKey] = function (this: GloomApiClient | undefined, ...args: unknown[]) {
        return (get(this ?? apiClient) as Record<string, (...a: unknown[]) => unknown>)[sourceKey]!(...args);
      };
    };
    const forward = <Api extends object>(
      get: (client: GloomApiClient) => Api,
      ctor: { prototype: Api },
      own: readonly (keyof Api)[] = [],
    ) => {
      const sourceProto = ctor.prototype as Record<string, unknown>;
      const skipped = new Set<PropertyKey>(own);
      for (const key of Object.getOwnPropertyNames(sourceProto)) {
        if (key !== "constructor" && !skipped.has(key) && typeof sourceProto[key] === "function") bind(get, key, key);
      }
    };
    const forwardMap = (get: (client: GloomApiClient) => object, aliases: Record<string, string>) => {
      for (const [targetKey, sourceKey] of Object.entries(aliases)) bind(get, targetKey, sourceKey);
    };
    forward((c) => c.auth, CloudAuthApi, AUTH_OWN_METHODS);
    forward((c) => c.data, CloudDataApi);
    forward((c) => c.teams, CloudTeamsApi);
    forward((c) => c.theses, CloudThesesApi);
    forward((c) => c.collections, CloudCollectionsApi);
    forward((c) => c.views, CloudViewsApi);
    forward((c) => c.feedback, CloudFeedbackApi);
    forward((c) => c.roadmap, CloudRoadmapApi);
    forward((c) => c.waitlist, CloudWaitlistApi);
    forward((c) => c.heardFrom, CloudHeardFromApi);
    forward((c) => c.telemetry, CloudTelemetryApi, TELEMETRY_OWN_METHODS);
    forwardMap((c) => c.chat, CHAT_METHOD_MAP);
    forwardMap((c) => c.socket, SOCKET_METHOD_MAP);
    forwardMap((c) => c.notes, NOTES_METHOD_MAP);
  }
}

export const apiClient = new GloomApiClient();
/** Time for the app, and the desktop's own process, to take the plugin's sources back before panes ask again. */
const CLOUD_ON_RELOAD_DELAY_MS = 500;

// Turned off, the open connection closes; turned on, what still listens gets one, and what failed meanwhile loads.
onCloudSwitch(() => {
  apiClient.syncSocket();
  if (isCloudOff()) return;
  setTimeout(() => {
    if (!isCloudOff()) connectionHealth.reportRecovery(GLOOM_CLOUD_HTTP_CONNECTION_ID);
  }, CLOUD_ON_RELOAD_DELAY_MS);
});
