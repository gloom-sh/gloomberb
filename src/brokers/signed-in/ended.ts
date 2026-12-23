import { cloudSessionGap, getVerifiedCloudSession, type VerifiedCloudSession } from "../../api-client/verified-session";
import type { Portfolio } from "../../types/ticker";
import { fetchSignedInBrokerConnection, type SignedInBrokerConnection } from "./client";

/** A broker's sign-in as Gloom Cloud answers for the Gloom account in use. */
export interface SignInRead {
  cloudAccountId: string;
  /** The broker ended it, or the connection is gone. */
  ended: boolean;
  /** The broker accounts it covers; empty once the connection is gone, or when the broker named none. */
  accountIds: readonly string[];
}

/**
 * Asks Gloom Cloud about the broker sign-in of the account in use. Only its own answer says that one is
 * live or over, never the clock here. Null while nothing is known yet: a session still being checked,
 * offline, a failed request. Without a verified Gloom account it is no such wait: nobody can be asked until
 * the user signs in or verifies the email.
 */
export async function readSignIn(
  brokerId: string,
  deps: {
    getSession?: () => VerifiedCloudSession | null;
    getSessionGap?: typeof cloudSessionGap;
    fetchConnection?: (brokerId: string) => Promise<SignedInBrokerConnection>;
  } = {},
): Promise<SignInRead | ReturnType<typeof cloudSessionGap>> {
  const { getSession = getVerifiedCloudSession, getSessionGap = cloudSessionGap, fetchConnection = fetchSignedInBrokerConnection } = deps;
  const session = getSession();
  if (!session) return getSessionGap();
  if (!brokerId) return null;
  try {
    const { status, accountIds } = await fetchConnection(brokerId);
    if (session.signal.aborted || getSession() !== session) return null;
    return { cloudAccountId: session.accountId, ended: status === "reauth_required" || status === "not_connected", accountIds };
  } catch {
    return null;
  }
}

/** Whether the sign-in is the one that holds the portfolio, rather than another Gloom account's. */
export function signInCovers(read: SignInRead, portfolio: Pick<Portfolio, "cloudAccountId">, accountId: string): boolean {
  if (portfolio.cloudAccountId) return portfolio.cloudAccountId === read.cloudAccountId;
  // One pulled from another device carries no owner: the connection lists the accounts it covers.
  return read.accountIds.includes(accountId) || (!read.ended && read.accountIds.length === 0);
}
