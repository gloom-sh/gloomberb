import { accountSession } from "../../../account/session";
import { apiClient } from "../../../api-client";
import { ApiRequestError } from "../../../api-client/errors";
import type { SyncTransport } from "../../../sync/types";
import { logFailure } from "../../../utils/log-failure";

/**
 * Sync asks the server every few seconds, so it is often the first to hear that the session ended while the app is
 * open. The refusal alone settles nothing: it has the session itself asked about, which the session's owner spaces out
 * while the server goes on refusing.
 */
async function checkingSession<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      accountSession.refreshSession({ afterRefusal: true }).catch(logFailure("cloud.sync", "Check the session after sync was refused failed"));
    }
    throw error;
  }
}

/** The workspace's copy in Gloom Cloud, for the signed-in account. */
export const cloudSyncTransport: SyncTransport = {
  id: "gloomberb-cloud",
  isAvailable: () => apiClient.getVerifiedSessionIdentity() !== null,
  pullSnapshot: () => checkingSession(apiClient.getSyncSnapshot()),
  pushSnapshot: (snapshot, options) => checkingSession(apiClient.putSyncSnapshot(snapshot, options)),
};
