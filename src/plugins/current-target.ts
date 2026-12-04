import type { PluginTarget } from "../types/plugin";

/** Which renderer is running. */
let currentTarget: PluginTarget = "cli";

export function setCurrentPluginTarget(target: PluginTarget): void {
  currentTarget = target;
}

export function getCurrentPluginTarget(): PluginTarget {
  return currentTarget;
}

/** Whether this renderer loads plugins that are not part of its build. */
export function runsExternalPlugins(target: PluginTarget = currentTarget): boolean {
  return target !== "web";
}
