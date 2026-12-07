import { logFailure } from "../../../../utils/log-failure";
import { getVerifiedCloudSession } from "../../../../api-client/verified-session";
import { peekPersistedBrokerAccounts } from "../../../../brokers/account-cache";
import { includedBrokerAccounts } from "../../../../brokers/account-choice";
import type { AppResourceStorePort } from "../../../../core/app-service-ports";
import type { AppConfig } from "../../../../types/config";
import type { Portfolio } from "../../../../types/ticker";
import type { BrokerAccount } from "../../../../types/trading";
import { resolvePortfolioAccountState } from "./summary";

/**
 * Every profile's broker accounts as last synced on this device, by profile,
 * for reports and screenshots that run without a broker connection. The pane
 * reads the same accounts from app state.
 */
export function peekCachedBrokerAccounts(
  config: Pick<AppConfig, "brokerInstances">,
  resources: Pick<AppResourceStorePort, "list"> | null | undefined,
): Record<string, BrokerAccount[]> {
  const brokerAccounts: Record<string, BrokerAccount[]> = {};
  if (!resources) return brokerAccounts;
  for (const instance of config.brokerInstances) {
    try {
      const accounts = peekPersistedBrokerAccounts(resources, instance, getVerifiedCloudSession()?.accountId);
      // Without the accounts the user left out, as the app shows them.
      if (accounts?.length) brokerAccounts[instance.id] = includedBrokerAccounts(instance, accounts);
    } catch (error) {
      // An unreadable snapshot leaves the portfolio without account figures.
      logFailure("portfolio-list.cached-account", "Read cached broker accounts failed")(error);
    }
  }
  return brokerAccounts;
}

/** The broker account a portfolio was last synced with, as saved on this device. */
export function findCachedPortfolioAccount(
  config: AppConfig,
  portfolio: Portfolio,
  resources: Pick<AppResourceStorePort, "list"> | null | undefined,
): BrokerAccount | null {
  if (!resources || !portfolio.brokerInstanceId) return null;
  return resolvePortfolioAccountState(
    portfolio,
    { config, brokerAccounts: peekCachedBrokerAccounts(config, resources) },
    { status: null, accounts: [] },
  )?.account ?? null;
}
