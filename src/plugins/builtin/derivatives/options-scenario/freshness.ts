import type { HeadlessPaneFreshness } from "../../../../types/plugin";
import { quoteObservation } from "../../shared/report-freshness";
import { optionSessionExchange } from "../../shared/volatility/option-snapshot";
import { alignedOptionQuoteTime, type ScenarioMarketSnapshot } from "./client";
import { extendedSession, formatSpotTime } from "../options/model-spot";

/**
 * How current a scenario's figures are, for its report and for the pane that publishes the same
 * (`report-freshness`), so `fn OSA` and a capture of it date the position alike.
 */
export function scenarioFreshness(
  market: Pick<ScenarioMarketSnapshot, "asOf" | "chain" | "underlyingQuote" | "modelSpot" | "optionsClosed"> | null,
  inputsOnly: boolean,
  now = Date.now(),
): HeadlessPaneFreshness {
  if (inputsOnly) return { source: "Your inputs", status: "not-a-feed", basis: "scenario" };
  if (!market) return {};
  const { chain, underlyingQuote, modelSpot } = market;
  const chainTime = alignedOptionQuoteTime(chain, modelSpot);
  const closedBasis = modelSpot?.basis === "close";
  const observations = [
    ...(underlyingQuote ? [{
      ...quoteObservation(closedBasis ? { ...underlyingQuote, lastUpdated: modelSpot.observedAt } : underlyingQuote, now),
      series: "Underlying quote",
    }] : []),
    ...(chainTime == null ? [] : [{ updatedAt: chainTime, series: "Option quotes", dataSource: chain?.dataSource,
      delayMinutes: chain?.delayMinutes,
      ...(optionSessionExchange(chain, underlyingQuote?.exchangeName)
        ? { sessionExchange: optionSessionExchange(chain, underlyingQuote?.exchangeName) } : {}) }]),
  ];
  return {
    ...(chain?.dataSource === "live" || chain?.dataSource === "delayed" ? { status: chain.dataSource } : {}),
    ...(chain?.delayMinutes ? { delayMinutes: chain.delayMinutes } : {}),
    ...(observations.length ? { observations } : { asOf: market.asOf }),
  };
}

const usDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });

export function earlierOptionSession(
  optionTime: number | null | undefined,
  quote: ScenarioMarketSnapshot["underlyingQuote"],
  modelSpot?: ScenarioMarketSnapshot["modelSpot"],
  optionsClosed?: boolean,
): boolean {
  if (modelSpot?.basis === "close") return false;
  const printTime = quote?.lastUpdated;
  if (optionTime == null || !quote || printTime == null || !(printTime > optionTime)) return false;
  if (usDate.format(optionTime) !== usDate.format(printTime)) return true;
  if (optionsClosed === false) return false;
  const session = extendedSession(quote);
  return session === "after hours" || session === "overnight";
}

export function scenarioQuoteTime(time: number | null | undefined): string {
  return time != null && Number.isFinite(time) && time > 0 ? formatSpotTime(time) : "time unavailable";
}

export interface ScenarioQuoteTimes {
  options: number | null;
  underlying: number | null;
  farOptions?: number | null;
  earlierSession: boolean;
}

export function scenarioQuoteTimes(market: ScenarioMarketSnapshot): ScenarioQuoteTimes {
  const options = alignedOptionQuoteTime(market.chain, market.modelSpot);
  const closedBasis = market.modelSpot?.basis === "close";
  const underlying = closedBasis ? market.modelSpot!.observedAt : (market.underlyingQuote?.lastUpdated ?? null);
  return { options, underlying, earlierSession: earlierOptionSession(options, market.underlyingQuote, market.modelSpot, market.optionsClosed) };
}

export function scenarioQuoteTimesLabel(times: ScenarioQuoteTimes): string {
  return `Option quotes ${scenarioQuoteTime(times.options)}${times.earlierSession ? " (earlier session)" : ""}`
    + `${times.farOptions !== undefined ? ` · Far expiry ${scenarioQuoteTime(times.farOptions)}` : ""} · Underlying ${scenarioQuoteTime(times.underlying)}`;
}
