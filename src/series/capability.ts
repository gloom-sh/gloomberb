import { chartSeriesProvider } from "../capabilities/factories";
import { chartSeriesResolveOutputSchema, REGISTERED_SERIES_SOURCE_ID } from "../capabilities/chart-series";
import type { CapabilityOperation, ChartSeriesCapability, ChartSeriesResolveRequest, PluginCapability } from "../capabilities/types";
import type { ResolvedSeries } from "../time-series/types";
import type { SeriesRegistry } from "./registry";
import { resolveLoadedSeries } from "./resolve";
import type { LoadedSeriesDefinition, SeriesCatalogEntry } from "./types";

export const SERIES_CATALOG_CAPABILITY_ID = "series-catalog";

type RegisteredSeriesRequest = Pick<ChartSeriesResolveRequest, "seriesId" | "viewport" | "barSize">;

async function loadRegisteredSeries(
  registry: SeriesRegistry,
  capabilityId: string,
  request: RegisteredSeriesRequest,
  signal?: AbortSignal,
): Promise<ResolvedSeries | null> {
  const found = registry.findLoaded(capabilityId, request.seriesId);
  if (!found) return null;
  return resolveLoadedSeries(found.series.definition as LoadedSeriesDefinition, {
    viewport: request.viewport,
    ...(request.barSize ? { barSize: request.barSize } : {}),
    ...(found.ticker ? { ticker: found.ticker } : {}),
    ...(found.line ? { line: found.line } : {}),
    ...(signal ? { signal } : {}),
  });
}

/** Direct callers bypass CapabilityRegistry.invoke, so validate the output here. */
export async function resolveRegisteredSeries(
  registry: SeriesRegistry,
  capabilityId: string,
  request: RegisteredSeriesRequest,
  signal?: AbortSignal,
): Promise<ResolvedSeries | null> {
  const resolved = await loadRegisteredSeries(registry, capabilityId, request, signal);
  return resolved && chartSeriesResolveOutputSchema.parse(resolved);
}

/**
 * The chart-series capability of one namespace: what `CAP:<namespace>:<name>`
 * resolves through, here and from the desktop view.
 */
export function registeredSeriesCapability(registry: SeriesRegistry, namespace: string): ChartSeriesCapability {
  const capability = chartSeriesProvider({
    id: namespace,
    name: "Registered series",
    provider: {
      resolve: async ({ signal, ...request }) => {
        // The operation's output schema validates this result in CapabilityRegistry.invoke.
        const resolved = await loadRegisteredSeries(registry, namespace, request, signal);
        if (!resolved) throw new Error(`No series ${namespace}:${request.seriesId} is registered.`);
        return resolved;
      },
    },
  });
  return { ...capability, sourceId: REGISTERED_SERIES_SOURCE_ID };
}

/**
 * Lists every series this process registered, after asking sources that
 * change at runtime to catch up. The desktop view reads it for the series
 * only its Bun process has, such as files in the profile's series folder.
 */
export function seriesCatalogCapability(registry: SeriesRegistry): PluginCapability {
  const list: CapabilityOperation<unknown, { entries: SeriesCatalogEntry[] }> = {
    kind: "query",
    rendererSafe: true,
    cli: {
      summary: "List the series the data catalog shows",
      outputShape: "{ entries: Array<{ id, name, unit, frequency, group, expression, pluginId }> }",
      formats: ["json"],
      sideEffectLevel: "none",
    },
    handler: async () => {
      await registry.refresh();
      return { entries: [...registry.catalog()] };
    },
  };
  return {
    id: SERIES_CATALOG_CAPABILITY_ID,
    kind: SERIES_CATALOG_CAPABILITY_ID,
    name: "Series Catalog",
    operations: { list },
  };
}
