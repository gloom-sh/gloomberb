import type { AppConfig, BrokerInstanceConfig } from "../../types/config";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { buildBrokerPortfolioId } from "../../utils/broker-instances";
import { isSignedInBrokerProfile, SIGNED_IN_BROKER_TYPE } from "./profile";

export function signedInBrokerPortfolioId(instanceId: string, cloudAccountId: string, accountId?: string): string {
  return buildBrokerPortfolioId(instanceId, `cloud:${encodeURIComponent(cloudAccountId)}:${accountId?.trim() || "default"}`);
}

export function brokerPortfolioAccountId(portfolioId: string): string | undefined {
  const [kind, instanceId, ...parts] = portfolioId.split(":");
  if (kind !== "broker" || !instanceId) return undefined;
  const accountId = (parts[0] === "cloud" && parts.length >= 3 ? parts.slice(2) : parts).join(":").trim();
  return accountId && accountId !== "default" ? accountId : undefined;
}

export function brokerPortfolioCloudOwnerKey(portfolioId: string): string | undefined {
  const [kind, , scope, owner, ...brokerAccount] = portfolioId.split(":");
  return kind === "broker" && scope === "cloud" && brokerAccount.length > 0 ? owner : undefined;
}

export function foreignSignedInPortfolio(
  instances: readonly BrokerInstanceConfig[],
  cloudAccountId?: string,
): (portfolio: Pick<Portfolio, "id" | "brokerInstanceId">) => boolean {
  const signedInInstances = new Set(instances.filter(isSignedInBrokerProfile).map(({ id }) => id));
  const owner = cloudAccountId ? encodeURIComponent(cloudAccountId) : undefined;
  return ({ id, brokerInstanceId }) => {
    if (typeof id !== "string") return false;
    const account = brokerPortfolioCloudOwnerKey(id);
    if (account !== undefined) return account !== owner;
    const [kind, instance] = id.split(":", 2);
    const source = brokerInstanceId ?? (kind === "broker" ? instance : undefined);
    return typeof source === "string" && (signedInInstances.has(source) || source.startsWith(`${SIGNED_IN_BROKER_TYPE}-`));
  };
}

export function visibleBrokerPortfolio(instances: readonly BrokerInstanceConfig[], cloudAccountId?: string) {
  const foreign = foreignSignedInPortfolio(instances, cloudAccountId);
  return (portfolio: Pick<Portfolio, "id" | "brokerInstanceId">) => !foreign(portfolio);
}

export function withVisibleBrokerPortfolios<T extends Pick<AppConfig, "brokerInstances" | "portfolios">>(config: T, cloudAccountId?: string): T {
  const portfolios = config.portfolios.filter(visibleBrokerPortfolio(config.brokerInstances, cloudAccountId));
  return portfolios.length === config.portfolios.length ? config : { ...config, portfolios };
}

export function withVisibleBrokerHoldings(ticker: TickerRecord, visible: ReturnType<typeof visibleBrokerPortfolio>): TickerRecord {
  const { metadata } = ticker;
  const positions = metadata.positions.filter((position) => visible({ id: position.portfolio, brokerInstanceId: position.brokerInstanceId }));
  const portfolios = metadata.portfolios.filter((id) => visible({ id }));
  return positions.length === metadata.positions.length && portfolios.length === metadata.portfolios.length
    ? ticker : { ...ticker, metadata: { ...metadata, positions, portfolios } };
}
