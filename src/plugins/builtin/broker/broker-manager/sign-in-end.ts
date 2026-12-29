import { useCallback, useMemo, useSyncExternalStore } from "react";
import { apiClient } from "../../../../api-client";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { isFlexProfile } from "../../../../brokers/broker-portfolio-sync";
import { brokerFlexMode } from "../../../../brokers/directory";
import {
  type BrokerReplacePrompt,
  fetchSignedInBrokerConnection,
  type SignedInBrokerConnection,
} from "../../../../brokers/signed-in/client";
import { isSignedInBrokerProfile, signedInBrokerId } from "../../../../brokers/signed-in/profile";
import { tf } from "../../../../i18n";
import { useAsyncResource } from "../../../../react/async-resource";
import type { BrokerAdapter } from "../../../../types/broker";
import type { BrokerInstanceConfig } from "../../../../types/config";
import { formatDetailDate, formatShortDate } from "../../../../utils/datetime-format";
import { parseInstant } from "../../../../utils/utc-time";

/** Some brokers end a sign-in on their own clock, however often it was refreshed (IBKR: seven days after consent). */
export interface SignInEnd {
  endsAt: number;
  /** Gloom says it is time to renew: within its warning window, or past the end. */
  soon: boolean;
}

/** What Gloom says about a profile's sign-in: when it ends, whether it has, and what the broker asks on the next one. */
interface SignInRead {
  end: SignInEnd | null;
  /** Gloom holds no live sign-in for the broker any more. */
  ended?: boolean;
  /** Whether the broker will or may ask to replace the Gloom connection it lists when the user signs in again. */
  replacePrompt?: BrokerReplacePrompt | null;
}

export type SignInReads = ReadonlyMap<string, SignInRead>;

/** When the broker ends the live sign-in, and whether Gloom says to renew it now. */
function signInEndOf(connection: Pick<SignedInBrokerConnection, "expiresAt" | "expiresSoon">): SignInEnd | null {
  if (!connection.expiresAt) return null;
  const endsAt = parseInstant(connection.expiresAt);
  return Number.isFinite(endsAt) ? { endsAt, soon: connection.expiresSoon === true } : null;
}

/** What Gloom says about the account's connection to a broker. */
function signInReadOf(connection: SignedInBrokerConnection): SignInRead {
  const read: SignInRead = { end: signInEndOf(connection), ended: connection.status !== "connected" };
  return "replacePrompt" in connection ? { ...read, replacePrompt: connection.replacePrompt ?? null } : read;
}

/**
 * The installed adapter that can keep the profile's account going by Flex statement, once its sign-in
 * has ended or is about to. Null while the sign-in has time left or Gloom has not said, where nothing
 * installed offers Flex for that broker, and when a Flex profile for it is on already.
 */
export function flexAlternative(
  profile: BrokerInstanceConfig,
  read: SignInRead | undefined,
  profiles: readonly BrokerInstanceConfig[],
  getBrokerAdapter: (brokerType: string) => BrokerAdapter | null,
): BrokerAdapter | null {
  if (!isSignedInBrokerProfile(profile) || profile.enabled === false || !(read?.ended || read?.end?.soon)) return null;
  const adapter = getBrokerAdapter(signedInBrokerId(profile));
  if (!adapter || !brokerFlexMode(adapter)) return null;
  return profiles.some((entry) => entry.brokerType === adapter.id && entry.enabled !== false && isFlexProfile(entry)) ? null : adapter;
}

/** The profile row's status, in the place of "Connected": "Ends Oct 10". */
export function signInEndStatus(endsAt: number, now = Date.now()): string {
  const date = formatShortDate(endsAt, { year: false });
  return endsAt > now ? tf("Ends {date}", { date }) : tf("Ended {date}", { date });
}

/** The profile detail's note: "Sign-in ends Oct 10, 2026 at 3:00 PM EDT". */
export function signInEndNote(endsAt: number, now = Date.now()): string {
  const when = formatDetailDate(endsAt);
  return endsAt > now ? tf("Sign-in ends {when}", { when }) : tf("Sign-in ended {when}", { when });
}

/**
 * What Gloom says about each signed-in profile's sign-in, by instance id: when it ends, for a broker
 * that ends it on a clock, and whether the broker will ask to replace Gloom's connection on the next one.
 */
export function useSignInReads(
  instances: readonly BrokerInstanceConfig[],
): { reads: SignInReads; reload: () => void } {
  const profiles = useMemo(
    () => instances.flatMap((instance) => isSignedInBrokerProfile(instance) && instance.enabled !== false
      ? [{ id: instance.id, broker: signedInBrokerId(instance) }]
      : []),
    [instances],
  );
  // One read per broker, however many profiles name it.
  const brokers = useMemo(() => [...new Set(profiles.map((profile) => profile.broker).filter(Boolean))].sort(), [profiles]);
  const brokerKey = brokers.join(",");
  const displayScope = useCloudDisplayScope();
  const signedIn = useSyncExternalStore(
    (listener) => apiClient.subscribeCurrentUser(listener),
    () => apiClient.isSignedIn(),
    () => apiClient.isSignedIn(),
  );
  const loader = useMemo(() => brokerKey && signedIn
    ? async () => {
      const reads = await Promise.all(brokerKey.split(",").map(async (broker) => {
        try {
          return [broker, signInReadOf(await fetchSignedInBrokerConnection(broker))] as const;
        } catch {
          return [broker, null] as const;
        }
      }));
      return new Map(reads);
    }
    : null, [brokerKey, displayScope, signedIn]);
  const { data, reload } = useAsyncResource(loader, { keepPreviousData: displayScope });

  const reads = useMemo<SignInReads>(() => {
    const byInstance = new Map<string, SignInRead>();
    for (const profile of profiles) {
      const read = data?.get(profile.broker);
      if (read) byInstance.set(profile.id, read);
    }
    return byInstance;
  }, [data, profiles]);
  const refresh = useCallback(() => { reload(); }, [reload]);
  return { reads, reload: refresh };
}
