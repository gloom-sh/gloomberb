/** Removing a broker profile, from the Brokers pane or the command bar. */
import type { ConfirmModalOptions } from "../components/form-modal";
import { t, tf } from "../i18n";
import type { BrokerInstanceConfig } from "../types/config";
import type { Portfolio } from "../types/ticker";
import type { BrokerRemovalOutcome } from "./broker-portfolio-sync";
import { disconnectSignedInProfile, signedInBrokerForProfile } from "./signed-in/connect";
import { isSignedInBrokerProfile } from "./signed-in/profile";

/** What becomes of the portfolios: a line for each profile that keeps some, and one for those that go. */
function portfolioLines({ kept, gone }: BrokerRemovalOutcome): string[] {
  if (kept.length === 0) return [t("Broker-managed portfolios, positions, and contracts will be removed.")];
  const names = (portfolios: readonly Portfolio[]) => portfolios.map((portfolio) => portfolio.name).join(", ");
  const lines = [...Map.groupBy(kept, ({ holder, placeChange }) => `${holder.id} ${placeChange}`).values()].map((group) => {
    const { holder, placeChange } = group[0]!;
    const params = { portfolios: names(group.map(({ portfolio }) => portfolio)), profile: holder.label };
    if (placeChange === "device") return tf("{portfolios} will be kept by {profile} on this device only, and removed from your other devices. To avoid that, first change Account data in {profile}.", params);
    if (placeChange === "cloud") return tf("{portfolios} will be kept by {profile} and uploaded to Gloom Cloud. To avoid that, first change Account data in {profile}.", params);
    return tf("{portfolios} will be kept by {profile}.", params);
  });
  return gone.length > 0 ? [...lines, tf("{portfolios} will be removed.", { portfolios: names(gone) })] : lines;
}

/** The confirm before `onConfirm` removes `instance`. */
export function brokerProfileRemovalConfirm(
  instance: BrokerInstanceConfig,
  brokerName: string,
  outcome: BrokerRemovalOutcome,
  onConfirm: () => Promise<void>,
): ConfirmModalOptions {
  const signedIn = isSignedInBrokerProfile(instance) ? signedInBrokerForProfile(instance, brokerName) : null;
  return {
    confirmId: "remove-broker-profile",
    title: "Disconnect broker?",
    body: [
      tf("Remove \"{label}\" and imported broker data?", { label: instance.label }),
      ...portfolioLines(outcome),
      ...(signedIn
        ? [tf("This also disconnects {broker} from your other devices and agents.", { broker: signedIn.name })]
        : []),
    ],
    confirmLabel: "Disconnect",
    tone: "danger",
    onConfirm,
  };
}

export interface BrokerProfileRemoval {
  message: string;
  /** The Gloom account still holds the broker, so its other devices and agents keep it. */
  accountKept: boolean;
}

export async function removeBrokerProfile(
  instance: BrokerInstanceConfig,
  brokerName: string,
  removeBrokerInstance: (instanceId: string) => Promise<void>,
): Promise<BrokerProfileRemoval> {
  const account = await disconnectSignedInProfile(instance);
  await removeBrokerInstance(instance.id);
  const label = instance.label;
  if (!account.stillConnected) return { message: tf("Removed {label}.", { label }), accountKept: false };
  const broker = signedInBrokerForProfile(instance, brokerName).name;
  return {
    accountKept: true,
    message: account.signedOut
      ? tf("Removed {label}. {broker} is still connected to your Gloom account. Sign in to Gloom to disconnect {broker} from your account.", { label, broker })
      : tf("Removed {label}. {broker} is still connected to your Gloom account.", { label, broker }),
  };
}
