import { useMemo } from "react";
import { useOptionsQuery, useResolvedEntryValue } from "../../../../../market-data/hooks";
import { formatMarketPriceWithCurrency } from "../../../../../market-data/market/format";
import type { OptionContract } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { parsePublicTickerKey } from "../../../../../utils/exchanges";
import { formatCompact, formatNumber } from "../../../../../utils/format";
import { getLanguage, type AppLanguage } from "../../../../../i18n";
import { expiryIsoDate } from "../../../../../utils/option-expiry";
import { resolveOptionsTarget, type ResolvedOptionsTarget } from "../../../../../utils/options";
import type { StatField } from "./types";
import { optionDaysToExpiry, optionsText } from "../../../derivatives/options/display";

const contractKey = (symbol: string) => parsePublicTickerKey(symbol).symbol.replace(/\s+/g, "").toUpperCase();

/**
 * An option contract's own row of its chain, the same query OMON reads: it carries the open interest
 * and implied volatility a contract quote leaves out.
 */
export function useOptionContractRow(ticker: TickerRecord | null | undefined): OptionContract | null {
  const target = resolveOptionsTarget(ticker);
  const option = target?.isOptionTicker && target.parsedOption ? target : null;
  const entry = useOptionsQuery(option ? {
    instrument: {
      symbol: option.effectiveTicker, exchange: option.effectiveExchange,
      brokerId: option.instrument?.brokerId, brokerInstanceId: option.instrument?.brokerInstanceId, instrument: option.instrument,
    },
    expirationDate: option.parsedOption!.expTs,
  } : null);
  const chain = useResolvedEntryValue(entry);
  const symbol = ticker?.metadata.ticker;
  return useMemo(() => {
    if (!chain || !symbol || !option) return null;
    const key = contractKey(symbol);
    return [...chain.calls, ...chain.puts].find((contract) => contractKey(contract.contractSymbol) === key) ?? null;
  }, [chain, option !== null, symbol]);
}

/**
 * What a contract is, then what its market says about it: underlying, side, strike, expiry and
 * deliverable, with the open interest, implied volatility and volume the broker's chain gives.
 */
export function optionContractFields(
  target: Pick<ResolvedOptionsTarget, "parsedOption" | "effectiveTicker" | "instrument"> | null,
  row: OptionContract | null,
  currency: string,
  now = Date.now(),
  language: AppLanguage = getLanguage(),
): StatField[] {
  const parsed = target?.parsedOption;
  if (!target || !parsed) return [];
  const fields: StatField[] = [
    { label: optionsText("Underlying", language), value: target.effectiveTicker },
    { label: optionsText("Type", language), value: optionsText(parsed.side === "C" ? "Call" : "Put", language) },
    { label: optionsText("Strike", language), value: formatMarketPriceWithCurrency(parsed.strike, currency) },
    {
      label: optionsText("Expiry", language),
      value: expiryIsoDate(parsed.expTs),
      detail: optionDaysToExpiry(parsed.expTs, now, undefined, language),
    },
  ];
  const multiplier = Number(target.instrument?.multiplier);
  if (Number.isFinite(multiplier) && multiplier > 0) fields.push({ label: optionsText("Multiplier", language), value: formatNumber(multiplier, 0) });
  if (row?.openInterest != null && Number.isFinite(row.openInterest)) fields.push({ label: optionsText("Open Int", language), value: formatCompact(row.openInterest, { locale: language }) });
  if (Number.isFinite(row?.impliedVolatility) && row!.impliedVolatility > 0) {
    fields.push({ label: optionsText("Implied Vol", language), value: `${(row!.impliedVolatility * 100).toFixed(1)}%` });
  }
  if (row?.volume != null && Number.isFinite(row.volume)) fields.push({ label: optionsText("Volume", language), value: formatCompact(row.volume, { locale: language }) });
  return fields;
}
