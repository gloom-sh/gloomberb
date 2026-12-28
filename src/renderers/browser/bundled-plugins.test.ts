import { expect, test } from "bun:test";
import { getBrowserPlugins } from "../../plugins/catalog-browser";
import { flushCrashReports, installCrashReporter } from "../../telemetry/crash-reports";
import { loadWebBundledPlugins } from "./bundled-plugins";
import { createBrowserDeepLinkBridge } from "./deeplink-bridge";

const bundle = {
  id: "sample",
  name: "Sample plugin",
  version: "1.0.0",
  panes: ["sample-pane"],
  url: "/assets/plugins/sample/index-a8be1785ab5f4c20.js",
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
  expect(requests).toEqual([bundle.url, expect.stringMatching(/\?retry=r[a-z0-9]+$/)]);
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
  await loadWebBundledPlugins([bundle], options);
  expect(reloadHost.reloads).toBe(1);
  expect(await loadWebBundledPlugins([updated], options)).toEqual([{ plugin: updated, path: updated.url }]);
  expect(reloadHost.reloads).toBe(1);
  await loadWebBundledPlugins([bundle], options);
  expect(reloadHost.reloads).toBe(2);
});

test("startup recovery preserves the incoming research tab without changing manual reloads", async () => {
  const incoming = "https://term.example/?ticker=GPC&tab=executives#details";
  let url = new URL(incoming);
  let navigationType = "navigate";
  let navigations = 0;
  const fakeWindow = Object.assign(new EventTarget(), {
    sessionStorage: navigation().storage,
    performance: { getEntriesByType: () => [{ type: navigationType }] },
    location: {
      get href() { return url.href; },
      get search() { return url.search; },
      get pathname() { return url.pathname; },
      get hash() { return url.hash; },
      replace(next: string) {
        const target = new URL(next);
        if (target.search === url.search && target.hash) return;
        url = target;
        navigationType = "navigate";
        navigations++;
      },
      reload() { navigationType = "reload"; navigations++; },
    },
    history: { replaceState(_state: unknown, _unused: string, next: string) { url = new URL(next, url); } },
  });
  const getLink = () => {
    let link: { url: string; landing?: boolean } | undefined;
    createBrowserDeepLinkBridge(() => navigationType).subscribe((event) => { link = event; })();
    return link;
  };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
  try {
    await loadWebBundledPlugins([bundle], { retryDelayMs: 0, async load(url) { missing(url); } });
    expect(navigations).toBe(1);
    await loadWebBundledPlugins([updated], { async load() { return { default: updated }; } });
    expect(getLink()).toEqual({ url: "gloomberb://ticker/GPC?tab=executives", landing: true });
    expect(url.href).toBe(incoming);

    fakeWindow.location.reload();
    // A reload shows the address the workspace wrote: nobody arrived on it.
    expect(getLink()).toEqual({ url: "gloomberb://ticker/GPC", landing: false, restoring: true });
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("if reload returns without navigating, boot gets healthy plugins and error panes", async () => {
  const reloadHost = navigation();
  const options = {
    retryDelayMs: 0, reloadHost,
    async load(url: string) {
      if (url !== healthy.url) missing(url);
      return { default: healthy };
    },
  };
  const entries = await loadWebBundledPlugins([bundle, healthy], options);
  expect(reloadHost.reloads).toBe(1);
  expect(entries[0]?.error).toContain("Failed to fetch dynamically imported module");
  expect(entries[1]).toEqual({ plugin: healthy, path: healthy.url });
  const plugin = getBrowserPlugins(entries).find((entry) => entry.id === bundle.id);
  expect(plugin?.panes?.map((pane) => pane.id)).toEqual(bundle.panes);
  expect(plugin?.paneTemplates?.map((template) => template.paneId)).toEqual(bundle.panes);
  await loadWebBundledPlugins([bundle, healthy], options);
  expect(reloadHost.reloads).toBe(1);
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
  expect(entries[0]?.error).toBe("Initialization failed");
});

test("a failed download is reported with its retry key once someone uses the page", async () => {
  const reloadHost = navigation();
  const messages: string[] = [];
  const requests: string[] = [];
  const waiting: ((use: "input" | "visible") => void)[] = [];
  const stop = installCrashReporter({
    surface: "web",
    isEnabled: () => true,
    getInstallId: () => "test-install",
    async send(payload) { messages.push(...payload.errors.map((error) => error.message)); },
  });
  try {
    await loadWebBundledPlugins([bundle], {
      retryDelayMs: 0,
      reloadHost,
      pageInUse: (onUse) => { waiting.push(onUse); },
      async load(url) {
        requests.push(url);
        // Safari's wording, which leaves out the URL.
        throw new TypeError("Importing a module script failed.");
      },
    });
    await flushCrashReports({ timeoutMs: 500 });
    // A crawler closes the page here.
    expect(messages).toEqual([]);

    expect(waiting).toHaveLength(1);
    waiting[0]!("input");
    await flushCrashReports({ timeoutMs: 500 });
    const retryKey = requests[1]?.split("?")[1];
    expect(retryKey).toMatch(/^retry=r[a-z0-9]+$/);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`bundle a8be1785ab5f4c20; ${retryKey}; browser=`);
    expect(messages[0]).toMatch(/; os=[^;]+; automation=not-detected; use=input\]$/);
  } finally {
    stop();
  }
});

test("an automated browser keeps recovery but reports evaluation errors, not failed fetches", async () => {
  const reloadHost = navigation();
  const messages: string[] = [];
  const stop = installCrashReporter({
    surface: "web",
    isEnabled: () => true,
    getInstallId: () => "test-install",
    async send(payload) { messages.push(...payload.errors.map((error) => error.message)); },
  });
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0", webdriver: true },
    configurable: true,
  });
  try {
    const entries = await loadWebBundledPlugins([bundle, healthy], {
      retryDelayMs: 0,
      reloadHost,
      async load(url) {
        if (url === healthy.url) throw new Error("Initialization failed");
        missing(url);
      },
    });
    await flushCrashReports({ timeoutMs: 500 });

    expect(reloadHost.reloads).toBe(1);
    expect(entries[0]?.error).toContain("Failed to fetch dynamically imported module");
    expect(messages).toEqual(["Initialization failed [browser=Chrome 131; os=Windows; automation=webdriver]"]);
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    stop();
  }
});
