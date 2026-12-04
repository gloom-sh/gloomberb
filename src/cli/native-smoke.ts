export const OPEN_TUI_NATIVE_SMOKE_COMMAND = "__gloomberb-smoke-opentui-native";
export const OPEN_TUI_RUNTIME_SMOKE_COMMAND = "__gloomberb-smoke-opentui-runtime";
export const PLUGIN_HOST_SMOKE_COMMAND = "__gloomberb-smoke-plugin-host";

export async function smokeOpenTuiNative(): Promise<void> {
  await import("../renderers/opentui/native-smoke");
}

export async function smokeOpenTuiRuntime(): Promise<void> {
  const { loadRenderLib } = await import("../renderers/opentui/render-lib");
  await loadRenderLib();
  await import("../renderers/opentui/start");
  const { assertRendersLeaveNoTimingEntries } = await import("../renderers/opentui/render-timing-smoke");
  await assertRendersLeaveNoTimingEntries();
}

/** Loads a throwaway external plugin the way the terminal loads a real one. */
export async function smokePluginHost(): Promise<void> {
  const { smokePluginHostLoad } = await import("../plugins/host-smoke");
  await smokePluginHostLoad();
}

export const SHOT_VIEW_SMOKE_COMMAND = "__gloomberb-smoke-shot-view";

/** Reads the page `shot` and rendered `fn` reports draw panes in. */
export async function smokeShotView(): Promise<void> {
  const { loadShotView } = await import("./desktop-pane-shot-view");
  await loadShotView();
}
