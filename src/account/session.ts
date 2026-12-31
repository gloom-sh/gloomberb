import { apiClient, type PersistedAuthUser, type SessionOutcome } from "../api-client";

/** Session persistence and realtime wiring supplied by the host's session owner. */
export interface ExternalSessionOptions {
  /** Keep browser cookie identity unresolved while clearing the previous account before a peer replacement check settles. */
  pendingCookieIdentity?: boolean;
}

interface AccountSession {
  adoptSession(sessionToken: string, user: PersistedAuthUser): void;
  applyExternalSession(
    sessionToken: string | null,
    user: PersistedAuthUser | null,
    options?: ExternalSessionOptions,
  ): void;
  /** `afterRefusal`: another service refused the session (401), which asks about it far less often than every time. */
  refreshSession(options?: { afterRefusal?: boolean }): Promise<void>;
  refreshExternalSession(): Promise<void>;
}

// The session owner registers its singleton during module initialization, before any host renders an account surface.
export let accountSession: AccountSession;

export function registerAccountSession(session: AccountSession): void {
  accountSession = session;
}

/**
 * Applies a session change reported by another window or tab without writing
 * back to local persistence. Falls back to `apiClient` when no chat session
 * owner is registered (e.g. isolated unit tests).
 *
 * `outcome` is how the session ended there. A window that does not say it is taken to have logged out: only one that
 * heard it from the server may tell the person their session ended.
 */
export function applyExternalAccountSession(
  sessionToken: string | null,
  user: PersistedAuthUser | null,
  outcome: SessionOutcome = "log-out",
  options?: ExternalSessionOptions,
): void {
  // An account being deleted may still look signed in elsewhere: only the server's own answer takes that back.
  if (!sessionToken) apiClient.noteSessionOutcome(outcome);
  else if (apiClient.getSessionOutcome() !== "account-deleted") apiClient.noteSessionOutcome("signed-in");
  if (accountSession) {
    accountSession.applyExternalSession(sessionToken, user, options);
    return;
  }
  const token = typeof sessionToken === "string" && sessionToken.length > 0 ? sessionToken : null;
  apiClient.invalidatePendingSessionCheck();
  apiClient.setSessionToken(token, !token && options?.pendingCookieIdentity ? { cookieIdentity: "pending" } : undefined);
  apiClient.setWebSocketToken(null);
  if (token || !options?.pendingCookieIdentity) {
    apiClient.restoreCachedUser(token ? user : null);
  }
}

/** Re-reads the session after another tab established or updated the shared browser cookie. */
export function refreshExternalAccountSession(): Promise<void> {
  if (accountSession) {
    return accountSession.refreshExternalSession();
  }
  apiClient.invalidatePendingSessionCheck();
  return apiClient.getSession().then(() => {});
}
