import { apiClient } from "../../../../../api-client";
import { ApiRequestError } from "../../../../../api-client/errors";
import {
  DEFAULT_CHAT_CHANNEL_ID,
  type ChannelRuntimeState,
} from "./state";
import {
  normalizeSessionUser,
  type ChatSessionUser,
} from "./persistence";
import {
  clearSignedOutSessionChannels,
  getSessionIdentity,
  markChannelsViewedForIdentityChange,
  sessionUserFromApiSession,
} from "./session";
import type { ChatControllerStorage } from "./storage";

export interface ChatControllerSessionState {
  hydrated: boolean;
  sessionChecked: boolean;
  sessionToken: string | null;
  user: ChatSessionUser | null;
}

export function createChatControllerSessionState(): ChatControllerSessionState {
  return {
    hydrated: false,
    sessionChecked: false,
    sessionToken: null,
    user: null,
  };
}

interface HydrateChatControllerSessionOptions {
  session: ChatControllerSessionState;
  storage: ChatControllerStorage;
  setComposerAccount: (accountId: string | null) => void;
  syncVerificationPolling: () => void;
}

export function hydrateChatControllerSession({
  session,
  storage,
  setComposerAccount,
  syncVerificationPolling,
}: HydrateChatControllerSessionOptions): void {
  if (session.hydrated || !storage.hasPersistence()) return;
  session.hydrated = true;

  const storedSession = storage.readSessionState();
  const currentToken = apiClient.getSessionToken();
  const currentUser = apiClient.getCurrentUser();
  const storedToken = storedSession?.sessionToken ?? null;
  if (storedToken && !currentUser && !apiClient.isChangingSession()
    && (currentToken === storedToken || !apiClient.hasSessionCredential())) {
    if (currentToken !== storedToken) apiClient.setSessionToken(storedToken);
    apiClient.setWebSocketToken(null);
    apiClient.restoreCachedUser(storedSession?.user ?? null);
  }
  session.sessionToken = apiClient.getSessionToken();
  const confirmed = apiClient.getConfirmedDisplayUser();
  session.user = normalizeSessionUser(confirmed ?? (session.sessionToken ? null : currentUser));
  setComposerAccount(confirmed?.id ?? null);
  session.sessionChecked = true;
  storage.ensureChannelState(DEFAULT_CHAT_CHANNEL_ID);
  syncVerificationPolling();
}

interface ApplySignedOutChatControllerSessionOptions {
  channelStates: Iterable<ChannelRuntimeState>;
  closeAllConnections: () => void;
  emit: () => void;
  deleteSession: () => void;
  session: ChatControllerSessionState;
  stopRealtime: () => void;
}

export function applySignedOutChatControllerSession({
  channelStates,
  closeAllConnections,
  emit,
  deleteSession,
  session,
  stopRealtime,
}: ApplySignedOutChatControllerSessionOptions): void {
  stopRealtime();
  closeAllConnections();
  session.sessionToken = null;
  session.user = null;
  session.sessionChecked = true;
  clearSignedOutSessionChannels(channelStates);
  deleteSession();
  emit();
}

interface RefreshChatControllerSessionOptions {
  isCurrent: () => boolean;
  requireConfirmedIdentity: boolean;
  /** Use a session check the app made within this many milliseconds instead of asking again. */
  reuseCheckWithinMs?: number;
  applySignedOut: () => void;
  channelStates: Map<string, ChannelRuntimeState>;
  clearPendingAlerts: () => void;
  emit: () => void;
  ensureOpenChannelConnections: () => void;
  ensureRealtimeSubscriptions: () => void;
  persistChannelState: (channelId: string) => void;
  persistSession: (sessionToken: string | null, user: ChatSessionUser | null) => void;
  refreshChatState: (isCurrent?: () => boolean) => Promise<void>;
  scheduleSessionRetry: () => void;
  setSessionUser: (user: ChatSessionUser | null) => void;
  session: ChatControllerSessionState;
  stopRealtimeSubscriptions: () => void;
  stopSafetyRefresh: () => void;
  stopVerificationPolling: () => void;
  syncVerificationPolling: () => void;
}

export async function refreshChatControllerSession({
  isCurrent,
  requireConfirmedIdentity,
  reuseCheckWithinMs,
  applySignedOut,
  channelStates,
  clearPendingAlerts,
  emit,
  ensureOpenChannelConnections,
  ensureRealtimeSubscriptions,
  persistChannelState,
  persistSession,
  refreshChatState,
  scheduleSessionRetry,
  setSessionUser,
  session,
  stopRealtimeSubscriptions,
  stopSafetyRefresh,
  stopVerificationPolling,
  syncVerificationPolling,
}: RefreshChatControllerSessionOptions): Promise<void> {
  const cachedToken = session.sessionToken;
  const recent = reuseCheckWithinMs === undefined ? undefined : apiClient.recentSession(reuseCheckWithinMs);
  const apiSession = recent ? recent.user : await apiClient.getSession(isCurrent);
  if (!isCurrent()) return;
  if (requireConfirmedIdentity && (apiClient.isChangingSession()
    || (apiSession && apiClient.getConfirmedDisplayUser()?.id !== apiSession.id))) {
    scheduleSessionRetry();
    return;
  }
  if (!apiSession) {
    const persistedToken = apiClient.getSessionToken();
    // A 200 with no user used to mean the desktop backend had not received the
    // restored cookie yet, so do not discard a captured native session on that
    // response alone. Probe another authenticated endpoint: success validates
    // the token, a 401 proves it expired, and a transient failure keeps offline
    // startup from signing the user out.
    if (persistedToken) {
      session.sessionToken = persistedToken;
      // A failed sign-in can install another token before its user arrives.
      // Only the credential stored with a cached user can restore that user.
      const user = (cachedToken === persistedToken ? session.user : null) ?? normalizeSessionUser(apiClient.getConfirmedDisplayUser());
      setSessionUser(user);
      // getSession() clears the API client's cached user when the endpoint answers null.
      apiClient.restoreCachedUser(user);
      session.sessionChecked = true;
      persistSession(session.sessionToken, session.user);
      emit();

      if (!isCurrent()) return;
      const credentialIsCurrent = () =>
        isCurrent() && apiClient.getSessionToken() === persistedToken && session.sessionToken === persistedToken;
      const handleValidationError = (error: unknown) => {
        if (!credentialIsCurrent()) return;
        if (error instanceof ApiRequestError && error.status === 401) {
          apiClient.noteSessionOutcome("ended");
          apiClient.setSessionToken(null);
          session.sessionToken = null;
          applySignedOut();
          return;
        }
        if (error instanceof ApiRequestError && error.status === 403 && session.user) {
          session.user = { ...session.user, emailVerified: false };
          apiClient.restoreCachedUser(session.user);
          persistSession(session.sessionToken, session.user);
          emit();
          syncVerificationPolling();
          stopSafetyRefresh();
          stopRealtimeSubscriptions();
          return;
        }
        scheduleSessionRetry();
      };

      if (!session.user?.emailVerified) {
        try {
          const profile = await apiClient.getAccountProfile(credentialIsCurrent);
          if (!credentialIsCurrent()) return;
          const persistedProfile = {
            ...profile,
            updatedAt: profile.updatedAt ?? undefined,
          };
          setSessionUser(normalizeSessionUser(persistedProfile));
          apiClient.restoreCachedUser(persistedProfile);
          persistSession(session.sessionToken, session.user);
          emit();
        } catch (error) {
          handleValidationError(error);
          return;
        }

        if (!credentialIsCurrent()) return;
        if (!session.user?.emailVerified) {
          syncVerificationPolling();
          stopSafetyRefresh();
          stopRealtimeSubscriptions();
          return;
        }
      }

      try {
        await refreshChatState(credentialIsCurrent);
      } catch (error) {
        handleValidationError(error);
        return;
      }
      if (!credentialIsCurrent()) return;

      stopVerificationPolling();
      ensureRealtimeSubscriptions();
      ensureOpenChannelConnections();
      return;
    }
    session.sessionToken = null;
    applySignedOut();
    return;
  }

  const previousIdentity = getSessionIdentity(session.user);
  const nextUser = sessionUserFromApiSession(apiSession);
  session.sessionToken = apiClient.getSessionToken();
  setSessionUser(nextUser);
  const nextIdentity = getSessionIdentity(nextUser);
  if (previousIdentity && previousIdentity !== nextIdentity) {
    clearPendingAlerts();
    markChannelsViewedForIdentityChange(channelStates, persistChannelState);
  }
  session.sessionChecked = true;
  persistSession(session.sessionToken, session.user);
  emit();

  if (!isCurrent()) return;
  const currentToken = session.sessionToken;
  const credentialIsCurrent = () =>
    isCurrent()
    && apiClient.getSessionToken() === currentToken
    && session.sessionToken === currentToken
    && session.user?.id === nextUser.id
    && (!requireConfirmedIdentity || apiClient.getConfirmedDisplayUser()?.id === nextUser.id);
  if (nextUser?.emailVerified) {
    stopVerificationPolling();
    ensureRealtimeSubscriptions();
    await refreshChatState(credentialIsCurrent).catch(() => {
      if (credentialIsCurrent()) scheduleSessionRetry();
    });
    if (!credentialIsCurrent()) return;
    ensureOpenChannelConnections();
    return;
  }

  syncVerificationPolling();
  stopSafetyRefresh();
  stopRealtimeSubscriptions();
}
