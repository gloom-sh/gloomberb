import type { AppConfig } from "../../../../types/config";
import type { BrokerAccount } from "../../../../types/trading";
import { askAccountPortfolios, askHiddenBrokerScope, filterAskConfig } from "./broker-scope";
import { describePortfolioTab } from "../../portfolio/analytics/portfolio-selection";
import type { ASKGUserData } from "./protocol";

/** The bounds the platform accepts; more is cut here rather than refused there. */
const MAX_PORTFOLIOS = 30;
const MAX_BROKER_ACCOUNTS = 20;
const MAX_ID_LENGTH = 80;
const MAX_NAME_LENGTH = 60;

interface UserDataSource {
  config: Pick<AppConfig, "portfolios" | "brokerInstances">;
  /** Accounts each broker connection reported, keyed by broker instance id. */
  brokerAccounts?: Readonly<Record<string, readonly BrokerAccount[]>>;
  /** Current signed-in Gloom Cloud account id, for scoping signed-in broker records. */
  accountId?: string;
}

/** An id is used verbatim by a tool, so one too long to send is left out, not cut. */
function usableId(id: string | undefined): string | null {
  const trimmed = id?.trim() ?? "";
  return trimmed && trimmed.length <= MAX_ID_LENGTH ? trimmed : null;
}

function displayName(name: string | undefined, fallback: string): string {
  const line = (name ?? "").replace(/\s+/g, " ").trim() || fallback;
  return Array.from(line).slice(0, MAX_NAME_LENGTH).join("");
}

/**
 * Automatic question context: the portfolios and broker accounts explicitly
 * owned by the signed-in account. Profile watchlists have no owner tag.
 */
export function buildASKGUserData({ config: sourceConfig, brokerAccounts, accountId }: UserDataSource): ASKGUserData | undefined {
  if (!accountId) return undefined;
  const scope = askHiddenBrokerScope(sourceConfig, { brokerAccounts, accountId });
  const config = filterAskConfig(sourceConfig, scope);
  const ownedPortfolios = askAccountPortfolios(sourceConfig, scope);
  const portfolios = ownedPortfolios.flatMap((portfolio) => {
    const id = usableId(portfolio.id);
    if (!id) return [];
    return [{
      id,
      name: displayName(describePortfolioTab(portfolio, config.brokerInstances), id),
      kind: portfolio.brokerId || portfolio.brokerInstanceId ? "broker" as const : "manual" as const,
    }];
  }).slice(0, MAX_PORTFOLIOS);

  const accounts = config.brokerInstances.flatMap((instance) => (
    (brokerAccounts?.[instance.id] ?? []).flatMap((account) => {
      if (account.cloudAccountId !== accountId || scope?.accountIds.has(account.accountId)) return [];
      const id = usableId(account.accountId);
      if (!id) return [];
      const named = account.name?.trim() && account.name.trim() !== account.accountId ? account.name : null;
      const portfolioId = usableId(ownedPortfolios.find((portfolio) => (
        portfolio.brokerInstanceId === instance.id && portfolio.brokerAccountId === account.accountId
      ))?.id);
      return [{
        id,
        name: displayName(named ?? `${instance.label} ${account.accountId}`, id),
        ...(portfolioId ? { portfolioId } : {}),
      }];
    })
  )).slice(0, MAX_BROKER_ACCOUNTS);

  const userData: ASKGUserData = {
    ...(portfolios.length ? { portfolios } : {}),
    ...(accounts.length ? { brokerAccounts: accounts } : {}),
  };
  return Object.keys(userData).length ? userData : undefined;
}
