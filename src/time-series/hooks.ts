import { createContext, useContext, useMemo } from "react";
import { apiClient } from "../api-client";
import { useCloudDisplayScope } from "../api-client/plan-access";
import { loadCachedFredSeries } from "../sources/gloomberb-cloud/fred-series";
import { hasAmbiguousTickerContracts } from "../core/state/app/instrument";
import { instrumentFromTicker } from "../market-data/request-types";
import { canonicalExchange } from "../utils/exchanges";
import { useAssetData, useCapabilityInvoker } from "../plugins/runtime";
import { getSharedRegistry } from "../plugins/registry";
import { createChartSeriesResolver } from "../capabilities";
import { loadFuturesPriceUnit } from "../market-data/futures-contract";
import { loadDailyFxCloses } from "./currency-conversion";
import { loadStatementCurrency } from "../plugins/builtin/shared/statement-currency";
import { useAppSelector } from "../state/app/context";
import type { FredSeriesRequest } from "../sources/gloomberb-cloud/fred-series";
import type { TickerRecord } from "../types/ticker";
import type { ChartResolutionResult, ChartSpec } from "./types";
import {
  useChartResolution,
  type UseChartResolutionOptions,
  type UseChartResolutionResult,
} from "./use-chart-resolution";

/** A scoped, immutable model for exports that must render exactly the loaded data. */
export const ChartSnapshotContext = createContext<ChartResolutionResult | null>(null);

/** A registered series' own reload cadence, when it has one. */
function registeredSeriesRefreshMs(source: { capabilityId: string; seriesId: string }): number | undefined {
  const found = getSharedRegistry()?.series.findLoaded(source.capabilityId, source.seriesId);
  const definition = found?.series.definition;
  return definition && "refreshMs" in definition ? definition.refreshMs : undefined;
}

async function loadFred(request: FredSeriesRequest) {
  return loadCachedFredSeries(
    request,
    () => apiClient.getCloudFredSeries(request.seriesId, {
      startDate: request.startDate,
      sortOrder: request.sortOrder,
    }),
  );
}

export function hydrateChartSpecInstruments(
  spec: ChartSpec,
  tickers: ReadonlyMap<string, TickerRecord>,
): ChartSpec {
  let changed = false;
  const series = spec.series.map((entry) => {
    if (entry.source.kind !== "security") return entry;
    const symbol = entry.source.instrument.symbol.trim().toUpperCase();
    const savedTicker = tickers.get(symbol);
    if (!savedTicker) return entry;
    const existingExchange = entry.source.instrument.exchange?.trim();
    const instrument = instrumentFromTicker(savedTicker, symbol);
    if (!instrument) return entry;
    if (!existingExchange) {
      if (!instrument.exchange) return entry;
      changed = true;
      return {
        ...entry,
        source: {
          ...entry.source,
          instrument: {
            ...instrument,
            ...entry.source.instrument,
            exchange: instrument.exchange,
          },
        },
      };
    }
    if (
      entry.source.instrument.instrument === undefined
      && instrument.instrument
      && !hasAmbiguousTickerContracts(savedTicker)
      && (!instrument.exchange || canonicalExchange(instrument.exchange) === canonicalExchange(existingExchange))
    ) {
      changed = true;
      return {
        ...entry,
        source: {
          ...entry.source,
          instrument: {
            ...instrument,
            ...entry.source.instrument,
            exchange: existingExchange,
          },
        },
      };
    }
    return entry;
  });
  return changed ? { ...spec, series } : spec;
}

export function useResolvedChartSpec(
  spec: ChartSpec,
  options: UseChartResolutionOptions = {},
): UseChartResolutionResult {
  const snapshot = useContext(ChartSnapshotContext);
  const dataProvider = useAssetData();
  const capabilityInvoker = useCapabilityInvoker();
  const savedCopyScope = useCloudDisplayScope();
  const tickers = useAppSelector((state) => state.tickers);
  const hydratedSpec = useMemo(
    () => hydrateChartSpecInstruments(spec, tickers),
    [spec, tickers],
  );
  const sources = useMemo(() => ({
    dataProvider,
    loadFredSeries: loadFred,
    loadEarningsHistory: (symbol: string) => apiClient.getCloudEarningsHistory(symbol, 100),
    resolveCapabilitySeries: createChartSeriesResolver(capabilityInvoker),
    capabilityRefreshMs: registeredSeriesRefreshMs,
    loadFuturesPriceUnit: (symbol: string) => loadFuturesPriceUnit(symbol),
    loadFxCloses: (currency: string, startDate: string) => loadDailyFxCloses(currency, startDate, apiClient),
    ...(dataProvider ? { loadStatementCurrency: (target: string, currencies: readonly string[]) => loadStatementCurrency(target, currencies, { marketData: dataProvider }) } : {}),
  }), [capabilityInvoker, dataProvider]);
  return useChartResolution(hydratedSpec, sources, { ...options, snapshot, savedCopyScope });
}
