import { recordResearchActivity } from "../../api-client/research-activity";
import { assetDataProvider, newsProvider } from "../../capabilities";
import type { AppServicesFactoryOptions } from "../../core/app-service-ports";
import { createAppRuntime } from "../../core/app-runtime";
import { connectionHealth, registerGloomCloudConnectionSources } from "../../core/connection-health";
import { createGloomberbCloudProvider } from "../../sources/gloomberb-cloud";
import { AssetDataRouter } from "../../sources/provider-router";
import { JsonPersistence } from "../../data/json-persistence";
import { isBrokerAccountSnapshotKey } from "../../brokers/account-cache";
import { JsonTickerRepository } from "../../data/json-ticker-repository";
import { BROWSER_STORAGE_KEYS } from "../../data/json-storage";
import { forgetSyncedRows } from "../../sync/baseline";
import type { BrowserResources } from "./resource-db";
import { tabStorage } from "./tab-storage";

/** The web app's services. */
export function createBrowserAppServices({ config, plugins, externalPlugins }: AppServicesFactoryOptions, resources?: BrowserResources) {
  const cloudProvider = createGloomberbCloudProvider();
  const storage = tabStorage();
  const persistence = new JsonPersistence(storage, {
    keepResource: isBrokerAccountSnapshotKey,
    durable: resources && { saved: resources.records.splice(0), sink: resources.sink },
  });
  const tickerRepository = new JsonTickerRepository(storage);
  if (!tickerRepository.hasStoredRows()) forgetSyncedRows(persistence.pluginState);
  const stopWatching = storage.onChange(BROWSER_STORAGE_KEYS.pluginState, () => persistence.pluginStateChanged());
  const dataProvider = new AssetDataRouter(null, [cloudProvider], persistence.resources, connectionHealth);
  return createAppRuntime({
    config, plugins, externalPlugins, dataProvider,
    persistence,
    tickerRepository,
    registryOptions: { connectionHealth },
    configure({ pluginRegistry, newsService }) {
      dataProvider.attachRegistry(pluginRegistry);
      pluginRegistry.capabilities.register("core", assetDataProvider(dataProvider));
      pluginRegistry.capabilities.register("core", {
        ...newsProvider({
          id: "core",
          name: "News",
          provider: {
            fetchNews: async (query) => (await newsService.fetchPage(query)).articles,
            fetchNewsPage: (query) => newsService.fetchPage(query),
            getCachedNews: (query) => newsService.getQueryState(query).articles,
          },
        }),
        // The router must not rediscover its own aggregate facade as a source.
        sourceId: dataProvider.id,
      });
      // The page sends its own Gloom Cloud requests and holds its own stream: their health is this registry's to keep.
      const disposeCloudSources = registerGloomCloudConnectionSources(connectionHealth);
      const stopRecording = pluginRegistry.events.on("host:portfolio-ticker-saved", () => recordResearchActivity("ticker_saved"));
      return () => {
        stopWatching();
        stopRecording();
        disposeCloudSources();
      };
    },
  });
}
