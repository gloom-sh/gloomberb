import { saveConfig } from "../data/config/store";
import { withoutEmbeddedPanes } from "../layout/embedded-pane-id";
import type { AppConfig } from "../types/config";
import { debugLog } from "../utils/debug-log";
import { measurePerfAsync } from "../utils/perf-marks";
import {
  CONFIG_SAVE_DEBOUNCE_MS,
  createPersistScheduler,
} from "./persist-scheduler";
import { errorMessage } from "../utils/errors";

const log = debugLog.createLogger("persist");

type ConfigSource = AppConfig | (() => AppConfig);

/** The config to write. A pane embedded in another sees itself in the layout it reads; a save it asks for leaves it out. */
function resolveConfig(source: ConfigSource): AppConfig {
  return withoutEmbeddedPanes(typeof source === "function" ? source() : source);
}

const configSaveScheduler = createPersistScheduler<{ source: ConfigSource; options?: Parameters<typeof saveConfig>[1] }>({
  delayMs: CONFIG_SAVE_DEBOUNCE_MS,
  save: ({ source, options }) => measurePerfAsync("persist.config.save", () =>
    saveConfig(resolveConfig(source), options)),
  onError: (error) => {
    log.warn("config.save.failed", { error: errorMessage(error) });
  },
});

/**
 * A function source is resolved when the write happens, so a caller that schedules often (every cursor
 * move updates recent tickers) can defer the cost of assembling the config until it is actually persisted, and a longer delay keeps such a save from queueing behind every keystroke.
 */
export function scheduleConfigSave(config: ConfigSource, options: { delayMs?: number } = {}): void {
  configSaveScheduler.schedule({ source: config }, options.delayMs);
}

export async function saveConfigImmediately(config: AppConfig, options?: { replaceWorkspace?: boolean }): Promise<void> {
  await configSaveScheduler.saveImmediately({ source: config, options: { ...options, requirePersistence: true } });
}
