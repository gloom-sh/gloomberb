import { describe, expect, test } from "bun:test";
import { createDefaultConfig, type AppConfig } from "../../../../../types/config";
import type { DesktopSharedStateSnapshot } from "../../../../../types/desktop-window";
import { createDetachedSnapshotFilter } from "./snapshot";

const PANE_ID = "portfolio-list:review";

function snapshotWith(overrides: Partial<AppConfig> = {}): DesktopSharedStateSnapshot {
  const config = createDefaultConfig("/tmp/detached-snapshot-test");
  config.layout = {
    dockRoot: { kind: "pane", instanceId: PANE_ID },
    instances: [{ instanceId: PANE_ID, paneId: "portfolio-list", binding: { kind: "none" } }],
    floating: [],
    detached: [],
  };
  return {
    config: { ...config, ...overrides },
    focusedPaneId: "other:main",
    paneState: {},
    statusBarVisible: true,
  };
}

describe("detached window snapshot filter", () => {
  test("delivers market direction preference changes, resets, and repeated values exactly once", () => {
    const initial = snapshotWith();
    const filter = createDetachedSnapshotFilter(PANE_ID, initial);
    const defaulted = snapshotWith({ marketDirectionColors: "theme" });
    expect(filter(defaulted)).toBeNull();

    const enabled = snapshotWith({ marketDirectionColors: "red-up-green-down" });
    const delivered = filter(enabled);
    expect(delivered).not.toBeNull();
    expect(delivered?.focusedPaneId).toBe(PANE_ID);
    expect(delivered?.config.marketDirectionColors).toBe("red-up-green-down");
    expect(filter(snapshotWith({ marketDirectionColors: "red-up-green-down" }))).toBeNull();

    const reset = filter(snapshotWith({ marketDirectionColors: "theme" }));
    expect(reset).not.toBeNull();
    expect(reset?.config.marketDirectionColors).toBe("theme");
    expect(filter(snapshotWith())).toBeNull();

    expect(filter(snapshotWith({ marketDirectionColors: "red-up-green-down" }))).not.toBeNull();
    expect(filter(snapshotWith({ marketDirectionColors: "red-up-green-down", theme: "paper" }))).not.toBeNull();
  });
});
