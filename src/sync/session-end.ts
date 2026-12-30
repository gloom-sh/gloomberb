import { apiClient, type SessionOutcome } from "../api-client";
import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { createAccountWorkspaceStore, createSessionEndRecords, recordAccountCreation } from "./baseline";

/** How the last account's session here ended. `unknown`: nobody is signed in, and neither the server nor the person said why. */
export interface SessionEnd {
  reason: Exclude<SessionOutcome, "signed-in"> | "unknown";
  /** The person has been told, or there is nothing to tell them. */
  told: boolean;
}

export type SessionEndStore = ReturnType<typeof createSessionEndStore>;

/**
 * Remembers how the last session on this install ended until an account signs in again, so that a restart, another tab
 * and the sign-in walls can tell a session the server ended from one the person did. Only an end the server stated
 * itself, for an account that was signed in here, is one to tell them about.
 */
export function createSessionEndStore(
  pluginState: AppPluginStateStorePort,
  currentOutcome: () => SessionOutcome | null = () => apiClient.getSessionOutcome(),
) {
  const records = createSessionEndRecords(pluginState);
  const { owner, createdAccount } = createAccountWorkspaceStore(pluginState);

  const note = () => {
    const outcome = currentOutcome();
    if (!outcome) return;
    // A signup can end before email verification ever opens its workspace.
    if (outcome !== "signed-in" && createdAccount()) recordAccountCreation(pluginState, null);
    const last = records.load();
    if (outcome === "signed-in") {
      if (last) records.save(null);
    } else if (outcome === "ended") {
      // A browser asks with or without a session, and hears the same as a visitor who never had an account.
      const hadOne = typeof owner() === "string" || !apiClient.isCookieSessionMode();
      if (last ? last.reason === "unknown" : hadOne) records.save({ reason: outcome, told: false });
    } else if (last?.reason !== outcome && last?.reason !== "account-deleted") {
      records.save({ reason: outcome, told: true });
    }
  };

  return {
    /** Takes in what the server or the person last said about the session. */
    note,
    /** An account's workspace is about to make room for nobody's. */
    leaving(): void {
      if (currentOutcome() !== "signed-in") note();
      if (!records.load()) records.save({ reason: "unknown", told: true });
    },
    /** True once on an install that a release without this record left signed out: its person was never told. */
    noteEarlierRelease(): boolean {
      if (records.load() || owner() !== null || !records.hasArchivedAccount()) return false;
      records.save({ reason: "ended", told: false });
      return true;
    },
    isDue(): boolean {
      const last = records.load();
      return last?.reason === "ended" && !last.told;
    },
    markTold(): void {
      const last = records.load();
      if (last) records.save({ ...last, told: true });
    },
    /** Whether an account that may still exist was signed in here. */
    hadAccount(): boolean {
      const last = records.load();
      return last?.reason !== "account-deleted" && (last !== null || typeof owner() === "string" || records.hasArchivedAccount());
    },
  };
}
