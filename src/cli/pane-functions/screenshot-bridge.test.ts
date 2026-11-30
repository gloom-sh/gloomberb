import { expect, test } from "bun:test";
import { isLocalRequest, isOwnPageSocket, newLaunchSecret, secretRoute } from "../../../scripts/warm-start/local-guard";
import { createDesktopShotBridge } from "./screenshot-bridge";

/** A bridge whose host names resolve from `dns` and whose fetches are recorded and answered by `answer`. */
function bridgeWith(dns: Record<string, string[]>, answer: (url: string, init: RequestInit) => Response) {
  const fetched: Array<{ url: string; method: string; cookie: string | null }> = [];
  const fakeFetch = (async (input: URL | string, init: RequestInit = {}) => {
    const url = String(input);
    fetched.push({ url, method: init.method ?? "GET", cookie: new Headers(init.headers).get("cookie") });
    return answer(url, init);
  }) as typeof fetch;
  const bridge = createDesktopShotBridge({ dataProvider: {} as never }, undefined, {
    fetch: fakeFetch,
    resolveHost: async (host) => {
      const addresses = dns[host];
      if (!addresses) throw new Error(`ENOTFOUND ${host}`);
      return addresses;
    },
  });
  return { bridge, fetched };
}

// The bridge fetches from the user's machine for panes that read third-party APIs and feeds.
test("the HTTP bridge reaches public hosts only, and checks every redirect like the first URL", async () => {
  const { bridge, fetched } = bridgeWith({
    "feeds.example.com": ["93.184.215.14"],
    "moved.example.com": ["2606:4700::6810:84e5"],
    "intranet.example.com": ["10.0.0.5"],
    "rebound.example.com": ["93.184.215.14", "127.0.0.1"],
  }, (url) => {
    if (url === "https://feeds.example.com/moved") return new Response(null, { status: 301, headers: { location: "https://moved.example.com/feed" } });
    if (url === "https://feeds.example.com/inside") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    if (url === "https://feeds.example.com/named") return new Response(null, { status: 307, headers: { location: "https://intranet.example.com/admin" } });
    return new Response(`body of ${url}`);
  });

  for (const url of [
    "http://127.0.0.1:8080/", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/", "http://192.168.1.1/", "http://localhost:3000/", "http://app.localhost/",
    "https://intranet.example.com/", "https://rebound.example.com/", "https://unknown.example.com/",
    "file:///etc/passwd", "ftp://feeds.example.com/", "https://user:pass@feeds.example.com/", "not a url",
  ]) {
    await expect(bridge.httpFetch({ url })).rejects.toThrow();
  }
  for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS"]) {
    await expect(bridge.httpFetch({ url: "https://feeds.example.com/x", init: { method } })).rejects.toThrow(`refuses ${method}`);
  }
  expect(fetched).toEqual([]);

  // A public host is fetched, a GET and the POST some APIs take a query as.
  expect((await bridge.httpFetch({ url: "https://feeds.example.com/rss" })).body).toBe("body of https://feeds.example.com/rss");
  expect((await bridge.httpFetch({ url: "https://feeds.example.com/query", init: { method: "POST", body: "{}" } })).status).toBe(200);
  // A redirect to another public host is followed, without the cookie set for the first.
  const moved = await bridge.httpFetch({ url: "https://feeds.example.com/moved", init: { headers: { cookie: "session=1" } } });
  expect(moved.body).toBe("body of https://moved.example.com/feed");
  expect(fetched.at(-1)).toEqual({ url: "https://moved.example.com/feed", method: "GET", cookie: null });
  // A redirect into the machine or its network is refused before it is fetched.
  const count = fetched.length;
  await expect(bridge.httpFetch({ url: "https://feeds.example.com/inside" })).rejects.toThrow("redirect was refused");
  await expect(bridge.httpFetch({ url: "https://feeds.example.com/named" })).rejects.toThrow("redirect was refused");
  expect(fetched.slice(count).map((entry) => entry.url)).toEqual(["https://feeds.example.com/inside", "https://feeds.example.com/named"]);
});

// The answer goes to the page whole, in memory: an endless or oversized body is cut off, not buffered.
test("the HTTP bridge refuses an answer past its size cap", async () => {
  const big = 25 * 1024 * 1024 + 1;
  let pulled = 0;
  const { bridge } = bridgeWith({ "feeds.example.com": ["93.184.215.14"] }, (url) => {
    if (url.endsWith("/declared")) return new Response("x", { headers: { "content-length": String(big) } });
    return new Response(new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    }));
  });
  await expect(bridge.httpFetch({ url: "https://feeds.example.com/declared" })).rejects.toThrow("larger than 25 MB");
  await expect(bridge.httpFetch({ url: "https://feeds.example.com/endless" })).rejects.toThrow("larger than 25 MB");
  expect(pulled).toBeLessThan(40);
});

// The warm-start benchmark's servers keep the capture server's rules on
// 127.0.0.1. Behind them, the desktop stand-in answers http.fetch, notes
// writes and config.save, so a website open beside a run must reach none of it.
test("only a benchmark's own page, under its launch's secret folder, reaches its local server", () => {
  const port = 41_234;
  const request = (path: string, headers: Record<string, string> = {}) => new Request(`http://127.0.0.1:${port}${path}`, {
    headers: { host: `127.0.0.1:${port}`, ...headers },
  });
  const own = { origin: `http://127.0.0.1:${port}` };
  const secret = newLaunchSecret();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);

  expect(secretRoute(request(`/${secret}/`), port, secret)).toBe("/");
  expect(secretRoute(request(`/${secret}/main.js`, own), port, secret)).toBe("/main.js");
  // Without the folder, with another launch's, or with a prefix of it.
  expect(secretRoute(request("/__warm-requests"), port, secret)).toBeNull();
  expect(secretRoute(request(`/${newLaunchSecret()}/__warm-requests`), port, secret)).toBeNull();
  expect(secretRoute(request(`/${secret.slice(0, 32)}/`), port, secret)).toBeNull();
  expect(secretRoute(request(`/${secret}/`), port, "")).toBeNull();
  // From another page, or through a name rebound to this address.
  expect(secretRoute(request(`/${secret}/`, { origin: "https://example.com" }), port, secret)).toBeNull();
  expect(secretRoute(request(`/${secret}/`, { host: `rebound.example:${port}` }), port, secret)).toBeNull();
  expect(isLocalRequest(request("/", { host: `localhost:${port}` }), port)).toBe(false);
  expect(isLocalRequest(request("/"), undefined)).toBe(false);

  // A browser names the page that opened a socket: only the server's own may.
  expect(isOwnPageSocket(request("/", own), port)).toBe(true);
  expect(isOwnPageSocket(request("/"), port)).toBe(false);
  expect(isOwnPageSocket(request("/", { origin: "https://example.com" }), port)).toBe(false);
});
