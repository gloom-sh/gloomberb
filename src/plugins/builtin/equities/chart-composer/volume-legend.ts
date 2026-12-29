import { getLanguage, t } from "../../../../i18n";
import type { ChartSeriesSpec, ChartStudySpec, ResolvedSeries } from "../../../../time-series/types";
import type { TickerRecord } from "../../../../types/ticker";
import type { CompositeLegendSeries } from "../../../../components/chart/composite/types";
import { canonicalTickerKey, parsePublicTickerKey, publicTickerKey, sameListingKey } from "../../../../utils/exchanges";
import { resolveBoundAssetCategory } from "../../../../core/state/app/instrument";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { seriesDisplayName } from "./series-display";

/** Every kind of fund counts in 份 and a stock in 股, as in the positions table. Any other type has no unit here. */
function countUnit(type: string | undefined) {
  const kind = classifyInstrumentType(type);
  return kind === "fund" || kind === "equity" ? kind : undefined;
}

/** The volume panel may follow one price out of several, even after their order changes. */
export function volumeLegend(
  entry: ResolvedSeries,
  series: readonly ChartSeriesSpec[],
  studies: readonly ChartStudySpec[],
  resolved: readonly ResolvedSeries[],
  tickers: ReadonlyMap<string, TickerRecord>,
  quoteTypes: ReadonlyMap<string, string>,
): CompositeLegendSeries | undefined {
  if (getLanguage() !== "zh-CN") return;
  if (entry.unitGroup !== "volume" || entry.volumeBasis || entry.statedUnit) return;
  const study = studies.find((item) => item.id === entry.id);
  if (study && (study.kind !== "volume" || study.inputSeriesIds.length !== 1)) return;
  const id = study ? study.inputSeriesIds[0]! : entry.id;
  const input = resolved.find((item) => item.id === id);
  const spec = series.find((item) => item.id === id);
  if (!input || input.volumeBasis || spec?.source.kind !== "security") return;
  if (!study && (spec.source.fieldId !== "market.volume" || spec.transform !== "raw")) return;
  const { symbol, exchange } = spec.source.instrument;
  const key = canonicalTickerKey(symbol, exchange);
  // A bare symbol is drawn on the venue its quote names.
  const listing = input.listing ? canonicalTickerKey(input.listing.symbol, input.listing.exchange) : key;
  if (!sameListingKey(listing, key)) return;

  const custom = spec.label?.trim();
  let label = custom || seriesDisplayName(entry.label);
  if (study) {
    if (entry.label === "Volume") label = t("Volume");
    else if (entry.label === `Volume ${input.label}`) {
      const code = parsePublicTickerKey(symbol).symbol;
      const repeated = series.some((other) => other.id !== id && other.source.kind === "security"
        && parsePublicTickerKey(other.source.instrument.symbol).symbol === code);
      const source = custom || (repeated ? seriesDisplayName(input.label) : code);
      label = `${source} ${t("Volume")}`;
    } else return;
  }

  // A row under the same code can be another listing (BHP on NYSE beside BHP:ASX), which says nothing of this one.
  const saved = [publicTickerKey(symbol, exchange), key, symbol].map((row) => tickers.get(row)?.metadata)
    .find((row) => row && sameListingKey(canonicalTickerKey(row.ticker, row.exchange), listing));
  const quoted = [input.priceAssetCategory, quoteTypes.get(id)].filter((type) => type?.trim());
  // As in DES, a saved stock or unknown type gives way to the fund its quote says it is.
  const types = [...quoted, resolveBoundAssetCategory(undefined, undefined, saved?.assetCategory, quoted[0], true)];
  const unit = countUnit(types[0]);
  // Brokers file a fund under a stock contract, so only another contract type contradicts it.
  const contract = spec.source.instrument.instrument?.secType?.trim();
  const contractUnit = countUnit(contract);
  if (!unit || entry.unit !== "shares" || input.volumeUnit !== "shares"
    || types.some((type) => countUnit(type) !== unit)
    || (contract && contractUnit !== "equity" && contractUnit !== unit)) {
    return { ...entry, label };
  }
  return { ...entry, label, legendVolumeUnit: unit };
}
