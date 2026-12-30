import type { LoadedExternalPlugin } from "../loader";
import type { InstalledPlugin } from "./model";

/**
 * The marketplace pane needs two things no other pane does: the full plugin catalog including entries
 * that failed to load, and the ability to enable and disable them.
 */

export interface MarketplaceHost {
  listInstalled(): InstalledPlugin[];
  setPluginEnabled(pluginId: string, enabled: boolean): void;
  /** Switches several plugins as one change, the way a starter pack does. */
  setPluginsEnabled(changes: Readonly<Record<string, boolean>>): void;
  /** Registers a plugin that was loaded after startup, so its panes and commands exist in this session. */
  activate(entry: LoadedExternalPlugin): Promise<void>;
  /** Hides the plugin's panes and unregisters it, ahead of removing its files. */
  deactivate(pluginId: string, directory?: string): Promise<void>;
  /** What a registered plugin actually added, for "open what it added" and the detail view. */
  contributions(pluginId: string): PluginContributions;
  /** Shows a toast, for work that finishes with no pane open, such as a background update. */
  notify(notification: { body: string; type: "info" | "success" | "error" }): void;
}

interface PluginContributions {
  panes: Array<{ id: string; name: string }>;
  templates: Array<{ id: string; label: string; prefix?: string }>;
  commands: Array<{ id: string; label: string; shortcut?: string }>;
  capabilities: number;
  broker: boolean;
}

let host: MarketplaceHost | null = null;

export function setMarketplaceHost(next: MarketplaceHost | null): void {
  host = next;
}

export function getMarketplaceHost(): MarketplaceHost | null {
  return host;
}

/** What the registry reviewed. */
export interface PluginPin {
  /** A tag or branch name. */
  ref?: string;
  /** The whole 40-character commit hash. Verified after checkout when `ref` is also given. */
  commit?: string;
}

export type PluginOperationResult =
  | {
    ok: true;
    directory: string;
    /** Why an update left the checkout where it was: the registry's commit is older. */
    kept?: string;
    /** Whether an update moved the checkout to another commit. */
    changed?: boolean;
    /** Sibling plugins an install brought along, by folder, to activate before it. */
    peers?: string[];
  }
  | { ok: false; error: string; timedOut?: boolean };

/**
 * Installing a plugin means running git and bun, which only the Bun-hosted renderers can do — and the
 * desktop view has to ask its Bun process over RPC.
 */
export interface PluginManager {
  install(repo: string, pin?: PluginPin, options?: { reviewed?: boolean }): Promise<PluginOperationResult>;
  update(directory: string, pin?: PluginPin): Promise<PluginOperationResult>;
  remove(directory: string): Promise<PluginOperationResult>;
  /** Loads the plugin in `directory` into this renderer, fresh, so it can be activated without a restart. */
  load(directory: string): Promise<LoadedExternalPlugin | null>;
  /**
   * Where each folder's remote default branch is now, keyed by folder. This is
   * how a plugin the registry does not list can report an update: there is no
   * reviewed commit to compare against, and `update` follows that branch.
   * Absent for a host that cannot run git, and silent about folders it could
   * not reach.
   */
  remoteHeads?(directories: readonly string[]): Promise<Record<string, string>>;
  /** Registers the plugin wherever its capabilities and brokers execute when that is not this renderer. */
  activate?(directory: string): Promise<{ ok: true } | { ok: false; error: string }>;
  deactivate?(pluginId: string): Promise<void>;
}

let manager: PluginManager | null = null;

export function setPluginManager(next: PluginManager | null): void {
  manager = next;
}

export function getPluginManager(): PluginManager | null {
  return manager;
}
