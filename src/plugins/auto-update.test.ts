import { expect, test } from "bun:test";
import { runPluginAutoUpdate, type PluginCheckout } from "./auto-update";
import type { RegistryPlugin } from "./marketplace/model";

const installedCommit = "a".repeat(40);
const reviewedCommit = "b".repeat(40);

function checkout(directory: string, peers: string[] = [], commit = installedCommit): PluginCheckout {
  return {
    directory, id: directory, repo: `gloom-sh/${directory}`, commit, peers,
    linked: false, needsGloomberb: null, hasDependencies: false,
  };
}

function listing(plugin: PluginCheckout): RegistryPlugin {
  return {
    id: plugin.directory, name: plugin.directory, repo: plugin.repo!, commit: reviewedCommit,
    tagline: "", author: { name: "Gloom" }, categories: [], targets: [], hosts: [],
    contributes: { panes: [], capabilities: [], broker: false }, tier: "official", bundled: false, stars: 0,
  };
}

test.each(["full", "targeted"])("a %s update holds dependents of a peer with conflicting official listings", async (scope) => {
  const peer = checkout("peer");
  const current = checkout("current", [peer.directory], reviewedCommit);
  const direct = checkout("direct", [peer.directory]);
  const indirect = checkout("indirect", [current.directory]);
  const unlisted = checkout("unlisted");
  const unrelated = checkout("unrelated", [unlisted.directory]);
  const peerListing = listing(peer);
  const updates: string[] = [];
  const logs: string[] = [];

  const result = await runPluginAutoUpdate({
    registry: async () => [
      peerListing, { ...peerListing, ref: "v1" },
      ...[current, direct, indirect, unrelated].map(listing),
    ],
    checkouts: async () => [direct, indirect, unrelated, current, unlisted, peer],
    hasLocalChanges: async () => false,
    hasBun: () => true,
    update: async (directory) => {
      updates.push(directory);
      return { ok: true, directory, changed: true };
    },
    log: (message) => logs.push(message),
  }, scope === "targeted" ? [direct.directory, indirect.directory, unrelated.directory] : undefined);

  expect(result).toEqual({ checked: true, updated: [unrelated.directory] });
  expect(updates).toEqual([unrelated.directory]);
  expect(logs).toContain("Not updating peer: its official listings conflict.");
});
