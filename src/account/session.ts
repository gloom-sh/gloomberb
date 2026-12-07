import { apiClient, type PersistedAuthUser } from "../api-client";

/** Session persistence and realtime wiring supplied by the host's session owner. */
interface AccountSession {
  adoptSession(sessionToken: string, user: PersistedAuthUser): void;
  applyExternalSession(sessionToken: string | null, user: PersistedAuthUser | null): void;
  refreshSession(): Promise<void>;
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
 */
export function applyExternalAccountSession(
  sessionToken: string | null,
  user: PersistedAuthUser | null,
): void {
  if (accountSession) {
    accountSession.applyExternalSession(sessionToken, user);
    return;
  }
  const token = typeof sessionToken === "string" && sessionToken.length > 0 ? sessionToken : null;
  apiClient.invalidatePendingSessionCheck();
  apiClient.setSessionToken(token);
  apiClient.setWebSocketToken(null);
  apiClient.restoreCachedUser(token ? user : null);
}

/** Re-reads the session after another tab established or updated the shared browser cookie. */
export function refreshExternalAccountSession(): Promise<void> {
  if (accountSession) {
    return accountSession.refreshExternalSession();
  }
  apiClient.invalidatePendingSessionCheck();
  return apiClient.getSession().then(() => {});
}
