import { expect, test } from "bun:test";
import { getBrowserPlugins } from "../../plugins/catalog-browser";
import { loadWebBundledPlugins } from "./bundled-plugins";

const bundle = {
  id: "sample",
  name: "Sample plugin",
  version: "1.0.0",
  panes: ["sample-pane"],
  url: "/assets/plugins/sample/index-0000000000000000.js",
};
const updated = { ...bundle, url: "/assets/plugins/sample/index-1111111111111111.js" };
const healthy = { ...bundle, id: "healthy", panes: ["healthy-pane"], url: "/assets/plugins/healthy/index.js" };

function navigation() {
  const values = new Map<string, string>();
  let reloads = 0;
  return {
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
    reload: () => { reloads++; },
    get reloads() { return reloads; },
  };
}

function missing(url: string): never {
  throw new TypeError(`Failed to fetch dynamically imported module: ${url}`);
}

test("retries a transient plugin fetch without reloading the document", async () => {
  const reloadHost = navigation();
  const requests: string[] = [];
  const entries = await loadWebBundledPlugins([bundle], {
    retryDelayMs: 0, reloadHost,
    async load(url) {
      requests.push(url);
      if (url === bundle.url) missing(url);
      return { default: bundle };
    },
  });
  expect(requests).toEqual([bundle.url, expect.stringMatching(/\?retry=\d+$/)]);
  expect(entries).toEqual([{ plugin: bundle, path: bundle.url }]);
  expect(reloadHost.reloads).toBe(0);
});

test("reloads once to get a new build when the old bundle is gone", async () => {
  const reloadHost = navigation();
  const options = {
    retryDelayMs: 0, reloadHost,
    async load(url: string) {
      if (url !== updated.url) missing(url);
      return { default: updated };
    },
  };
  expect(await loadWebBundledPlugins([bundle], options)).toBeNull();
  expect(reloadHost.reloads).toBe(1);
  expect(await loadWebBundledPlugins([updated], options)).toEqual([{ plugin: updated, path: updated.url }]);
  expect(reloadHost.reloads).toBe(1);
  expect(await loadWebBundledPlugins([bundle], options)).toBeNull();
  expect(reloadHost.reloads).toBe(2);
});

test("a bundle still missing after restart stays in the catalog with a pane for the error", async () => {
  const reloadHost = navigation();
  const options = {
    retryDelayMs: 0, reloadHost,
    async load(url: string) {
      if (url !== healthy.url) missing(url);
      return { default: healthy };
    },
  };
  expect(await loadWebBundledPlugins([bundle, healthy], options)).toBeNull();
  const entries = await loadWebBundledPlugins([bundle, healthy], options);
  expect(reloadHost.reloads).toBe(1);
  expect(entries?.[0]?.error).toContain("Failed to fetch dynamically imported module");
  expect(entries?.[1]).toEqual({ plugin: healthy, path: healthy.url });
  const plugin = getBrowserPlugins(entries ?? []).find((entry) => entry.id === bundle.id);
  expect(plugin?.panes?.map((pane) => pane.id)).toEqual(bundle.panes);
  expect(plugin?.paneTemplates?.map((template) => template.paneId)).toEqual(bundle.panes);
});

test("a plugin evaluation error does not retry or reload the page", async () => {
  const reloadHost = navigation();
  let attempts = 0;
  const entries = await loadWebBundledPlugins([bundle], {
    reloadHost,
    async load() {
      attempts++;
      throw new Error("Initialization failed");
    },
  });
  expect(attempts).toBe(1);
  expect(reloadHost.reloads).toBe(0);
  expect(entries?.[0]?.error).toBe("Initialization failed");
});
