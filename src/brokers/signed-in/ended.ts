import { getVerifiedCloudSession, type VerifiedCloudSession } from "../../api-client/verified-session";
import type { Portfolio } from "../../types/ticker";
import { fetchSignedInBrokerConnection, type SignedInBrokerConnection } from "./client";

/** A broker sign-in Gloom Cloud says has ended, and the Gloom account it belonged to. */
export interface EndedSignIn {
  cloudAccountId: string;
  /** The broker accounts it covered; empty once the connection itself is gone. */
  accountIds: readonly string[];
}

/**
 * Asks Gloom Cloud whether the broker sign-in of the account in use has ended. Only its own answer
 * counts: offline, a failed request and signed out of Gloom say nothing about the broker, so they read
 * as null, like a live sign-in, and so does an end this device works out from the clock.
 */
export async function readEndedSignIn(
  brokerId: string,
  deps: {
    getSession?: () => VerifiedCloudSession | null;
    fetchConnection?: (brokerId: string) => Promise<SignedInBrokerConnection>;
  } = {},
): Promise<EndedSignIn | null> {
  const { getSession = getVerifiedCloudSession, fetchConnection = fetchSignedInBrokerConnection } = deps;
  const session = getSession();
  if (!session || !brokerId) return null;
  try {
    const { status, accountIds } = await fetchConnection(brokerId);
    if (session.signal.aborted || getSession() !== session) return null;
    return status === "reauth_required" || status === "not_connected"
      ? { cloudAccountId: session.accountId, accountIds }
      : null;
  } catch {
    return null;
  }
}

/** Whether the ended sign-in is the one that kept the portfolio, not another Gloom account's. */
export function endedSignInHeld(ended: EndedSignIn, portfolio: Pick<Portfolio, "cloudAccountId">, accountId: string): boolean {
  // One pulled from another device carries no owner: the connection lists the accounts it covered.
  return portfolio.cloudAccountId ? portfolio.cloudAccountId === ended.cloudAccountId : ended.accountIds.includes(accountId);
}
