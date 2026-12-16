import type { Portfolio, TickerRecord } from "../../../../types/ticker";
import type { ScenarioPosition } from "../../derivatives/options-scenario/model";
import { scenarioValue, validatePosition } from "../../derivatives/options-scenario/model";
import {
  createScenarioDependencies,
  loadScenarioMarket,
  type ScenarioLoaderDependencies,
} from "../../derivatives/options-scenario/client";
import { optionModelSpot } from "../../derivatives/options/model-spot";
import { createGloomberbCloudProvider } from "../../../../sources/gloomberb-cloud";
import { canonicalExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { parseOptionTicker } from "../../../../utils/options";
import { expiryIsoDate } from "../../../../utils/option-expiry";
import { defaultOptionContractMultiplier, isOptionTicker } from "../../../../portfolio/position-metrics";

export interface PortfolioOptionBook {
  scope: "imported" | "broker-matched" | "listed";
  positions: ScenarioPosition[];
  warnings: string[];
  complete: boolean;
}
let sharedCloudDependencies: ScenarioLoaderDependencies | null = null;
const cloudDependencies = () =>
  (sharedCloudDependencies ??= createScenarioDependencies(
    createGloomberbCloudProvider(),
  ));
const contractKey = (symbol: string) => symbol.replace(/\s/g, "").toUpperCase();
/** Match exact broker or listed OCC option contracts. No adjusted multiplier or underlying is guessed. */
export async function loadPortfolioOptionBook(
  tickers: readonly TickerRecord[],
  portfolio: Portfolio,
  dependencies: ScenarioLoaderDependencies = cloudDependencies(),
): Promise<PortfolioOptionBook> {
  const positions: ScenarioPosition[] = [],
    warnings: string[] = [];
  const requests = tickers.flatMap((ticker) =>
    ticker.metadata.positions
      .filter((row) => row.portfolio === portfolio.id && row.shares !== 0)
      .filter(
        (row) =>
          isOptionTicker(ticker) ||
          (ticker.metadata.broker_contracts ?? []).some(
            (contract) =>
              contract.secType === "OPT" &&
              contract.conId === row.brokerContractId,
          ),
      )
      .map((lot) => ({ ticker, lot })),
  );
  if (requests.length > 32)
    return {
      scope: "broker-matched",
      positions,
      warnings: ["Option Greeks support at most 32 option lots"],
      complete: false,
    };
  let hasManual = false;
  const cache = new Map<string, ReturnType<typeof loadScenarioMarket>>();
  for (const { ticker, lot } of requests) {
    const label = ticker.metadata.ticker;
    try {
      const contracts = (ticker.metadata.broker_contracts ?? []).filter(
        (contract) =>
          contract.secType === "OPT" &&
          lot.brokerContractId != null &&
          contract.conId === lot.brokerContractId &&
          (!lot.brokerInstanceId ||
            contract.brokerInstanceId === lot.brokerInstanceId),
      );
      const isBrokerLot = Boolean(
        (lot.broker && lot.broker !== "manual")
        || lot.brokerContractId != null
        || lot.brokerInstanceId
        || lot.brokerAccountId,
      );
      let underlyingSymbol: string;
      let matchSymbol: string;
      let displaySymbol: string;
      let right: "C" | "P";
      let strike: number;
      let expiration: number;
      let multiplier: number;
      let exchange: string | undefined;
      let legId: string;
      if (contracts.length === 1) {
        const contract = contracts[0]!,
          expiry = contract.lastTradeDateOrContractMonth;
        multiplier = Number(contract.multiplier);
        if (
          !contract.localSymbol ||
          !contract.symbol ||
          !expiry ||
          !/^\d{8}$/.test(expiry) ||
          !["C", "P"].includes(contract.right ?? "") ||
          !Number.isFinite(contract.strike) ||
          contract.strike! <= 0 ||
          !Number.isFinite(multiplier) ||
          multiplier <= 0 ||
          contract.currency !== portfolio.currency ||
          (lot.multiplier != null && lot.multiplier !== multiplier)
        )
          throw new Error(
            "Complete expiry, strike, side, multiplier and currency are required",
          );
        underlyingSymbol = contract.symbol;
        matchSymbol = contract.localSymbol;
        displaySymbol = contract.symbol;
        right = contract.right as "C" | "P";
        strike = contract.strike!;
        expiration =
          Date.parse(
            `${expiry.slice(0, 4)}-${expiry.slice(4, 6)}-${expiry.slice(6)}T00:00:00Z`,
          ) / 1000;
        exchange = contract.primaryExchange
          ? canonicalExchange(contract.primaryExchange)
          : undefined;
        legId = String(contract.conId);
      } else if (contracts.length > 1 || isBrokerLot) {
        throw new Error("Exact broker contract identity is unavailable");
      } else {
        const category = ticker.metadata.assetCategory?.trim().toUpperCase() ?? "";
        if (category && !["OPT", "OPTION", "OPTIONS"].includes(category))
          throw new Error("Only standard listed equity/ETF/index options are supported");
        const occRaw = parsePublicTickerKey(ticker.metadata.ticker).symbol;
        const parsed = parseOptionTicker(occRaw);
        if (!parsed) throw new Error("Exact contract identity is unavailable");
        const inferred = lot.multiplier ?? defaultOptionContractMultiplier(ticker);
        if (inferred == null || !Number.isFinite(inferred) || inferred <= 0)
          throw new Error("Contract multiplier is unavailable");
        const lotCurrency = lot.currency || ticker.metadata.currency;
        if (lotCurrency && lotCurrency !== portfolio.currency)
          throw new Error("Option currency differs");
        hasManual = true;
        underlyingSymbol = parsed.underlying;
        matchSymbol = contractKey(occRaw);
        displaySymbol = matchSymbol;
        right = parsed.side;
        strike = parsed.strike;
        expiration = parsed.expTs;
        multiplier = inferred;
        legId = matchSymbol;
      }
      const key = `${underlyingSymbol}:${exchange ?? ""}:${expiration}`;
      if (!cache.has(key))
        cache.set(
          key,
          loadScenarioMarket(
            { instrument: { symbol: underlyingSymbol, exchange }, expiration },
            dependencies,
          ),
        );
      const market = await cache.get(key)!;
      const now = dependencies.now?.() ?? Date.now();
      if (
        market.spot == null ||
        market.rate == null ||
        market.dividendYield == null ||
        market.currency !== portfolio.currency ||
        !market.chain ||
        market.warnings.includes("Options chain is stale") ||
        !market.underlyingQuote?.lastUpdated ||
        Math.abs(now - market.underlyingQuote.lastUpdated) > 4 * 86_400_000
      )
        throw new Error(
          "Fresh matching Cloud spot, chain, rate and dividend inputs are required",
        );
      const candidates = (
        right === "C" ? market.chain.calls : market.chain.puts
      ).filter(
        (option) =>
          contractKey(option.contractSymbol) === contractKey(matchSymbol) &&
          expiryIsoDate(option.expiration) === expiryIsoDate(expiration) &&
          Math.abs(option.strike - strike) < 1e-6,
      );
      if (candidates.length !== 1)
        throw new Error("Option does not match one Cloud contract");
      const option = candidates[0]!;
      const chainAt = Date.parse(market.chain.asOf ?? "");
      const optionCurrency = option.currency || market.currency;
      if (
        optionCurrency !== portfolio.currency ||
        !Number.isFinite(chainAt) ||
        chainAt > now + 300_000 ||
        now - chainAt > 4 * 86_400_000
      )
        throw new Error("Option currency or source timestamp is unverified");
      if (
        !Number.isFinite(option.impliedVolatility) ||
        option.impliedVolatility <= 0
      )
        throw new Error("Contract implied volatility unavailable");
      // Valued where the chain's IV was measured, as OMON values the chain: a
      // closed session's quotes at the time they were taken and the session's
      // close. Over the hours left now, a same-day IV would price the contract
      // under its quote before the open.
      const valuation = optionModelSpot(
        market.underlyingQuote,
        market.chain,
        now,
        exchange ?? market.exchange,
        market.underlyingQuote ? {
          symbol: market.chain.underlyingSymbol ?? market.underlyingQuote.symbol,
          exchange: exchange ?? market.exchange ?? market.underlyingQuote.listingExchangeName ?? market.underlyingQuote.exchangeName,
          instrumentType: market.underlyingQuote.instrumentType,
        } : undefined,
      );
      if (!valuation)
        throw new Error(
          "Fresh matching Cloud spot, chain, rate and dividend inputs are required",
        );
      const position: ScenarioPosition = {
        symbol: displaySymbol,
        exchange: exchange ?? market.exchange,
        currency: market.currency,
        spot: valuation.price,
        rate: market.rate,
        dividendYield: market.dividendYield,
        asOf: valuation.valuationTime,
        legs: [
          {
            id: legId,
            side: right === "C" ? "call" : "put",
            quantity: lot.side === "short" ? -Math.abs(lot.shares) : lot.shares,
            multiplier,
            strike: option.strike,
            expiration: option.expiration,
            price: 0,
            volatility: option.impliedVolatility,
          },
        ],
      };
      const error = validatePosition(position);
      if (error) throw new Error(error);
      positions.push(position);
    } catch (error) {
      warnings.push(
        `${label}: ${error instanceof Error ? error.message : "Option inputs unavailable"}`,
      );
    }
  }
  return {
    scope: hasManual ? "listed" : "broker-matched",
    positions,
    warnings,
    complete: positions.length === requests.length,
  };
}
export function portfolioOptionGreeks(
  book: PortfolioOptionBook,
  currency: string,
  now = Date.now(),
) {
  const rows = book.positions.map((position) => {
    const error = validatePosition(position);
    if (
      error ||
      position.currency !== currency ||
      position.asOf > now ||
      now - position.asOf > 4 * 86_400_000
    ) {
      return {
        symbol: position.symbol,
        asOf: position.asOf,
        currency: position.currency,
        deltaDollars: null,
        gammaOnePercent: null,
        vega: null,
        theta: null,
        rho: null,
        error:
          error ??
          (position.currency !== currency
            ? "Option currency differs"
            : "Option input snapshot is stale or future-dated"),
      };
    }
    const value = scenarioValue(position, position.spot, position.asOf, 0);
    return {
      symbol: position.symbol,
      asOf: position.asOf,
      currency: position.currency,
      deltaDollars: value.delta * position.spot,
      gammaOnePercent: 0.5 * value.gamma * (0.01 * position.spot) ** 2,
      vega: value.vegaPerPoint,
      theta: value.thetaPerDay,
      rho: value.rhoPerPoint,
      error: null,
    };
  });
  const complete =
    book.complete && rows.length > 0 && rows.every((row) => !row.error);
  const total = complete
    ? {
        deltaDollars: rows.reduce((sum, row) => sum + row.deltaDollars!, 0),
        gammaOnePercent: rows.reduce(
          (sum, row) => sum + row.gammaOnePercent!,
          0,
        ),
        vega: rows.reduce((sum, row) => sum + row.vega!, 0),
        theta: rows.reduce((sum, row) => sum + row.theta!, 0),
        rho: rows.reduce((sum, row) => sum + row.rho!, 0),
      }
    : null;
  return {
    scope: book.scope,
    rows,
    total,
    complete,
    warnings: [
      ...book.warnings,
      ...rows.flatMap((row) =>
        row.error ? [`${row.symbol}: ${row.error}`] : [],
      ),
    ],
  };
}
