import { debugLog } from "../utils/debug-log";

/** Runtime health for one plugin, read from its scoped logger. */
export interface PluginHealth {
  errorCount: number;
  lastError: { message: string; timestamp: number } | null;
}

export function getPluginHealth(pluginId: string): PluginHealth {
  const errors = debugLog.getEntries({ level: "error", source: pluginId });
  const last = errors[errors.length - 1];
  return {
    errorCount: errors.length,
    lastError: last ? { message: last.message, timestamp: last.timestamp } : null,
  };
}
