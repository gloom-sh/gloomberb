import type { AppConfig } from "../../../types/config";
import { debugLog } from "../../../utils/debug-log";
import { errorMessage } from "../../../utils/errors";
import { sameProfileJson, type ProfileJson } from "../../profile-merge";
import type { ConfigMigrationHost } from "./migrations";
import { normalizeConfigForSave, normalizeLoadedConfig } from "./normalize";
import { diffSharedConfig, type SharedConfigDiffOptions } from "./shared-layout";

const log = debugLog.createLogger("config");

const CHANGES_HELD = Symbol.for("gloomberb.config.externalChangesHeld");

export interface SharedConfigChange {
  /** The change's place among the ones found: a config holding it has a count past this. */
  readonly index: number;
  readonly apply: ReturnType<typeof diffSharedConfig>["apply"];
}

export function parseSharedConfig(contents: string): ProfileJson | undefined {
  try {
    return JSON.parse(contents) as ProfileJson;
  } catch {
    // Intentional ignore: a config that does not parse has nothing to merge; it is written over as before.
    return undefined;
  }
}

/** The top-level settings one derives from the others: a change to either takes all three. */
const LAYOUT_KEYS = ["layout", "layouts", "activeLayoutIndex"];

/**
 * The changes others make to a saved config this program holds a copy of: another program to config.json
 * (`shared-file.ts`), another browser tab to the web app's local storage.
 */
export class SharedConfigChanges {
  /** The saved config as this program last read or wrote it; null before either. */
  known: string | null = null;
  readonly listeners = new Set<(change: SharedConfigChange) => void>();
  /** In the order they were found. */
  private readonly changes: SharedConfigChange[] = [];
  /** How many a copy holds that is not of a config replaced since. */
  private replaced = 0;

  constructor(private readonly options: SharedConfigDiffOptions = {}) {}

  get count(): number {
    return this.changes.length;
  }

  get last(): SharedConfigChange | undefined {
    return this.changes.at(-1);
  }

  /** How many of the changes `value` holds: those found before it was read or took them in. */
  held(value: object, unmarked = this.changes.length): number {
    const held = (value as Record<symbol, unknown>)[CHANGES_HELD];
    return typeof held === "number" ? held : unmarked;
  }

  /** Whether `value` is a copy of a config that was replaced since. */
  isReplaced(value: object): boolean {
    return this.held(value) < this.replaced;
  }

  /** Marks `value` as holding every change found so far, or the first `count`. */
  mark<T extends object>(value: T, count = this.changes.length): T {
    (value as Record<symbol, unknown>)[CHANGES_HELD] = count;
    return value;
  }

  /** `contents` was saved in place of the config every copy so far is of. */
  replace(contents: string): void {
    this.known = contents;
    // One more change, that alters nothing: only what is marked from here on holds it.
    this.changes.push({ index: this.changes.length, apply: (value) => value });
    this.replaced = this.changes.length;
  }

  /** Marks `value` as a copy of the config that took the last one's place. */
  markReplacement(value: object): void {
    this.mark(value, this.replaced);
  }

  /** Compares what is saved with what this program knows of it, and records what another changed. */
  note(contents: string | null): void {
    if (contents === null || contents === this.known) return;
    const known = this.known;
    this.known = contents;
    if (known === null) return;
    const before = parseSharedConfig(known);
    const after = parseSharedConfig(contents);
    if (before === undefined || after === undefined) return;
    // A program that listens is an app open beside the others: they do not move its open layout, focus or pane tabs.
    // A command only passes through, and saves the view the app has on file.
    const delta = diffSharedConfig(before, after, { ownView: this.listeners.size > 0, ...this.options });
    if (delta.count === 0) return;
    const change: SharedConfigChange = { index: this.changes.length, apply: delta.apply };
    this.changes.push(change);
    log.info("config.changed.elsewhere", { edits: delta.count });
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        log.warn("config.change.listener.failed", { error: errorMessage(error) });
      }
    }
  }

  /** `mine`, a copy holding the first `held` changes, with the rest folded in; the same object when it lacks none. */
  fold<T extends ProfileJson>(mine: T, held: number, upTo?: number): T {
    let merged = mine;
    for (const change of this.changes.slice(held, upTo)) merged = change.apply(merged);
    return merged;
  }

  /**
   * `config` with the changes it lacks, up to `change`, folded in. What the changes leave alone keeps its
   * object, so a pane that reads it does not redraw for an edit made elsewhere.
   */
  foldConfig(config: AppConfig, change: SharedConfigChange, migrationHost?: ConfigMigrationHost): AppConfig {
    const upTo = change.index + 1;
    // A copy that does not say what it holds was built before this change was found.
    const held = this.held(config, change.index);
    if (held >= upTo || this.isReplaced(config)) return config;
    const saved = JSON.parse(JSON.stringify(normalizeConfigForSave(config))) as Record<string, ProfileJson>;
    const merged = this.fold(saved, held, upTo);
    if (merged === saved) return this.mark({ ...config }, upTo);
    const loaded = normalizeLoadedConfig(merged, config.dataDir, migrationHost).config as unknown as Record<string, unknown>;
    const next: Record<string, unknown> = { ...config };
    const touched = new Set(Object.keys({ ...saved, ...merged }).filter((key) => !sameProfileJson(saved[key], merged[key])));
    if (LAYOUT_KEYS.some((key) => touched.has(key))) for (const key of LAYOUT_KEYS) touched.add(key);
    for (const key of touched) {
      if (Object.hasOwn(loaded, key)) next[key] = loaded[key];
      else delete next[key];
    }
    if (touched.has("layouts")) keepUntouchedLayouts(config, saved, merged, next as unknown as AppConfig);
    return this.mark(next as unknown as AppConfig, upTo);
  }
}

type SavedTabs = Array<{ paneState?: Record<string, ProfileJson> }>;

/** Gives `next` the objects `config` has for each layout, and each pane's state, that reads the same in both. */
function keepUntouchedLayouts(config: AppConfig, saved: Record<string, ProfileJson>, merged: Record<string, ProfileJson>, next: AppConfig): void {
  if (!Array.isArray(saved.layouts) || !Array.isArray(merged.layouts)) return;
  const before = saved.layouts as unknown as SavedTabs;
  const after = merged.layouts as unknown as SavedTabs;
  if (before.length !== config.layouts.length || after.length !== next.layouts.length) return;
  if (sameProfileJson(saved.layout, merged.layout)) next.layout = config.layout;
  next.layouts = next.layouts.map((tab, index) => {
    const same = before.findIndex((entry) => sameProfileJson(entry, after[index]));
    if (same >= 0) return config.layouts[same]!;
    if (!tab.paneState) return tab;
    const paneState = Object.fromEntries(Object.entries(tab.paneState).map(([paneId, state]) => {
      const held = before.findIndex((entry) => entry.paneState?.[paneId] !== undefined
        && sameProfileJson(entry.paneState[paneId], after[index]!.paneState?.[paneId]));
      return [paneId, config.layouts[held]?.paneState?.[paneId] ?? state];
    }));
    return { ...tab, paneState };
  });
}
