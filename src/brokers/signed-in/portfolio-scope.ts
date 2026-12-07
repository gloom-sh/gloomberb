import type { AppConfig } from "../../types/config";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { buildBrokerPortfolioId } from "../../utils/broker-instances";

export function signedInBrokerPortfolioId(instanceId: string, cloudAccountId: string, accountId?: string): string {
  return buildBrokerPortfolioId(instanceId, `cloud:${encodeURIComponent(cloudAccountId)}:${accountId?.trim() || "default"}`);
}

export function brokerPortfolioAccountId(portfolioId: string): string | undefined {
  const [kind, instanceId, ...parts] = portfolioId.split(":");
  if (kind !== "broker" || !instanceId) return undefined;
  const accountId = (parts[0] === "cloud" && parts.length >= 3 ? parts.slice(2) : parts).join(":").trim();
  return accountId && accountId !== "default" ? accountId : undefined;
}

export function brokerPortfolioCloudOwnerKey(portfolioId: string, cloudAccountId?: string): string | undefined {
  const [kind, , scope, owner, ...brokerAccount] = portfolioId.split(":");
  if (kind === "broker" && scope === "cloud" && brokerAccount.length > 0) return owner;
  return typeof cloudAccountId === "string" && cloudAccountId ? encodeURIComponent(cloudAccountId) : undefined;
}

export function brokerPortfolioCloudOwnerLookup(portfolios: readonly Portfolio[]): (id: string) => string | undefined {
  const owners = new Map(portfolios.map(({ id, brokerCloudAccountId }) => [id, brokerPortfolioCloudOwnerKey(id, brokerCloudAccountId)]));
  return (id) => owners.get(id) ?? brokerPortfolioCloudOwnerKey(id);
}

type BrokerPortfolioConfig = Pick<AppConfig, "portfolios">;

export function foreignSignedInPortfolio(
  config: BrokerPortfolioConfig,
  cloudAccountId?: string,
): (portfolio: Pick<Portfolio, "id" | "brokerCloudAccountId">) => boolean {
  const ownerOf = brokerPortfolioCloudOwnerLookup(config.portfolios);
  const owner = cloudAccountId ? encodeURIComponent(cloudAccountId) : undefined;
  return ({ id, brokerCloudAccountId }) => {
    if (typeof id !== "string") return false;
    const account = typeof brokerCloudAccountId === "string" && brokerCloudAccountId
      ? brokerPortfolioCloudOwnerKey(id, brokerCloudAccountId) : ownerOf(id);
    return account !== undefined && account !== owner;
  };
}

export function visibleBrokerPortfolio(config: BrokerPortfolioConfig, cloudAccountId?: string) {
  const foreign = foreignSignedInPortfolio(config, cloudAccountId);
  return (portfolio: Parameters<typeof foreign>[0]) => !foreign(portfolio);
}

export function withVisibleBrokerPortfolios<T extends BrokerPortfolioConfig>(config: T, cloudAccountId?: string): T {
  const portfolios = config.portfolios.filter(visibleBrokerPortfolio(config, cloudAccountId));
  return portfolios.length === config.portfolios.length ? config : { ...config, portfolios };
}

export function withVisibleBrokerHoldings(ticker: TickerRecord, visible: ReturnType<typeof visibleBrokerPortfolio>): TickerRecord {
  const { metadata } = ticker;
  const positions = metadata.positions.filter((position) => visible({ id: position.portfolio }));
  const portfolios = metadata.portfolios.filter((id) => visible({ id }));
  return positions.length === metadata.positions.length && portfolios.length === metadata.portfolios.length
    ? ticker : { ...ticker, metadata: { ...metadata, positions, portfolios } };
}
