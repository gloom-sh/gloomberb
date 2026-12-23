import { apiClient } from ".";
import { createListenerSet } from "../utils/listeners";

export interface VerifiedCloudSession {
  accountId: string;
  signal: AbortSignal;
}

const listeners = createListenerSet();
let identity: object | null = null;
let controller: AbortController | null = null;
let session: VerifiedCloudSession | null = null;
let version = 0;

function update(): void {
  const next = apiClient.getVerifiedSessionIdentity();
  if (next === identity) return;
  const previous = controller;
  identity = next;
  const accountId = next ? apiClient.getCurrentUser()?.id : null;
  controller = accountId ? new AbortController() : null;
  session = accountId && controller ? { accountId, signal: controller.signal } : null;
  version += 1;
  previous?.abort();
  listeners.notify();
}

apiClient.subscribeCurrentUser(update);
update();

export const getVerifiedCloudSession = (): VerifiedCloudSession | null => session;
export const getVerifiedCloudSessionVersion = (): number => version;
export const subscribeVerifiedCloudSession = listeners.subscribe;

/**
 * Whether it is settled that no verified session is in use: signed out, or an account whose email is not
 * verified. Not while one is being restored, checked or changed, or could not be checked.
 */
export const isCloudSignedOut = (): boolean => !apiClient.getVerifiedSessionIdentity()
  && !apiClient.isChangingSession() && !apiClient.isDisplayScopePending() && !apiClient.isCookieIdentityUnavailable()
  && (!apiClient.getCurrentUser() || !!apiClient.getConfirmedDisplayUser());
