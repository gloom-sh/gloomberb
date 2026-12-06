import { quotedFxPair } from "../utils/currency-pair";
import { formatReaderMoment, formatUtcDayTime } from "../utils/utc-time";
import type { BaseConversion } from "./base-converter";
import { formatFxRate } from "./fx-pair";

export function baseConversionLabel({ currency, baseCurrency, rate, asOf, stale }: BaseConversion, dateOnly = false): string {
  const quoted = quotedFxPair(currency, baseCurrency, rate);
  const time = asOf == null ? "time unavailable" : dateOnly ? `${formatUtcDayTime({ time: asOf, dateOnly })} close` : formatReaderMoment(asOf);
  return `${quoted.pair} ${formatFxRate(quoted.rate)} · ${time}${stale ? " (stale)" : ""}`;
}
