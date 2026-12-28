import { getLanguage, t } from "../../../../i18n";
import type { ChartSeriesSpec, ChartStudySpec, ResolvedSeries } from "../../../../time-series/types";
import type { TickerRecord } from "../../../../types/ticker";
import type { CompositeLegendSeries } from "../../../../components/chart/composite/types";
import { canonicalTickerKey, parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { seriesDisplayName } from "./series-display";

function countUnit(category: string | undefined) {
  if (category?.trim().toUpperCase() === "ETF") return "fund";
  return classifyInstrumentType(category) === "equity" ? "equity" : undefined;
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
  if (input.listing && canonicalTickerKey(input.listing.symbol, input.listing.exchange) !== key) return;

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

  const saved = tickers.get(publicTickerKey(symbol, exchange)) ?? tickers.get(key) ?? tickers.get(symbol);
  const type = quoteTypes.get(id);
  const unit = countUnit(input.priceAssetCategory ?? type);
  const metadata = saved?.metadata;
  if (!unit || entry.unit !== "shares" || input.volumeUnit !== "shares"
    || (type && countUnit(type) !== unit)
    || (metadata && canonicalTickerKey(metadata.ticker, metadata.exchange) !== key)
    || (metadata?.assetCategory && countUnit(metadata.assetCategory) !== unit)
    || (spec.source.instrument.instrument?.secType && countUnit(spec.source.instrument.instrument.secType) !== unit)) {
    return { ...entry, label };
  }
  return { ...entry, label, legendVolumeUnit: unit };
}
