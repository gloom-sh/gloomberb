import {
  connectionHealth,
  type ConnectionHealthRegistry,
  registerGloomCloudConnectionSources,
} from "../../../core/connection-health";

/** The capture's own connection health: the registry the page's API client reports to, with the Gloom Cloud sources listed. */
export function createCliPaneShotConnectionHealth(): ConnectionHealthRegistry {
  registerGloomCloudConnectionSources(connectionHealth);
  return connectionHealth;
}
