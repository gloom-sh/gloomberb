import { describe, expect, test } from "bun:test";
import { handleRequest, SECURITY_HEADERS, signedOutApiLimit, signedOutProxyLimit, type WorkerEnv } from "./worker";
import { sessionCookieBinding } from "./session-binding";
import { DEPLOY_PROBE_PATH } from "./request-guard";
import { REGISTRY_ORIGIN } from "../../plugins/marketplace/feed";
import { DOCS_SITE } from "../../docs/content";
import {
  EXPECTED_SESSION_BINDING_HEADER,
  EXPECTED_SESSION_BINDING_QUERY,
  NO_SESSION_COOKIE,
  SESSION_BINDING_HEADER,
  SESSION_BINDING_META,
  SESSION_COOKIE_NAMES,
} from "../../api-client/session-cookie";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function browserRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", BROWSER_UA);
  return new Request(url, { ...init, headers });
}

function fixture() {
  const requests: Request[] = [];
  const env: WorkerEnv = {
    ASSETS: {
      async fetch(request) {
        requests.push(request);
        return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
      },
    },
  };
  return { env, requests };
}

describe("static Cloudflare host", () => {
  test("the document and a cookie-authenticated session read share only a non-secret binding", async () => {
    const env: WorkerEnv = { ASSETS: { async fetch() {
      return new Response("<!doctype html><html><head></head></html>", { headers: { "content-type": "text/html" } });
    } } };
    const origin = "https://term.example";
    const token = "fixture-session-with-opaque-signature";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=${token}`;
    const upstream = () => Promise.resolve(Response.json({ user: { id: "test-user" } }));
    const session = await handleRequest(browserRequest(`${origin}/api/auth/get-session`, { headers: { cookie } }), env, upstream);
    const binding = session.headers.get(SESSION_BINDING_HEADER);
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(session.headers.get("cache-control")).toBe("private, no-store");
    const document = await handleRequest(browserRequest(origin, { headers: { cookie: `theme=dark; ${cookie}` } }), env);
    const html = await document.text();
    expect(html).toContain(`name="${SESSION_BINDING_META}" content="${binding}"`);
    expect(html).not.toContain(token);
    const changed = await handleRequest(browserRequest(origin, { headers: { cookie: `${cookie}-changed` } }), env);
    expect(await changed.text()).not.toContain(binding!);
    const signedOut = await handleRequest(browserRequest(origin), env);
    expect(await signedOut.text()).toContain(`name="${SESSION_BINDING_META}" content="${NO_SESSION_COOKIE}"`);
    const bearer = await handleRequest(browserRequest(`${origin}/api/auth/get-session`, { headers: { cookie, authorization: "Bearer another-account" } }), env, upstream);
    expect(bearer.headers.has(SESSION_BINDING_HEADER)).toBe(false);
  });

  test("reports health without invoking static assets", async () => {
    const { env, requests } = fixture();
    const response = await handleRequest(new Request("https://term.example/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(requests).toHaveLength(0);
  });

  test("serves app assets with an enforced CSP and security headers", async () => {
    const { env } = fixture();
    const response = await handleRequest(browserRequest("https://term.example/"), env);
    expect(response.status).toBe(200);
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("form-action 'none';");
    const connect = policy.split(";").map(part => part.trim()).find(part => part.startsWith("connect-src "))!;
    expect(connect.split(" ")).toEqual(expect.arrayContaining([
      "https://term.example/api/bound/", "wss://term.example/api/bound/",
      "https://term.example/http-proxy", "https://term.example/assets/",
    ]));
    expect(connect.split(" ")).not.toContain("'self'");
    expect(connect.split(" ")).not.toContain("https://term.example/api/");
    expect(connect.split(" ")).not.toContain("wss://term.example/api/");
    expect(response.headers.has("content-security-policy-report-only")).toBe(false);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
  });

  test("rewrites valid pane and layout share paths to the slim document", async () => {
    const id = "0123456789abcdef0123456789abcdef";
    for (const prefix of ["s", "l"]) {
      const { env, requests } = fixture();
      const response = await handleRequest(browserRequest(`https://term.example/${prefix}/${id}`), env);
      expect(new URL(requests[0]!.url).pathname).toBe("/share.html");
      expect(response.headers.get("content-security-policy")).toContain("form-action 'none';");
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
      expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    }
  });

  test("keeps only the bare root indexable", async () => {
    const { env } = fixture();
    const root = await handleRequest(browserRequest("https://term.example/"), env);
    expect(root.headers.has("x-robots-tag")).toBe(false);

    // Deep links from gloom.sh CTAs were showing up in search as duplicate
    // "Gloomberb" pages.
    for (const path of ["/?ticker=GPC&tab=executives", "/?ticker=AAPL", "/settings"]) {
      const response = await handleRequest(browserRequest(`https://term.example${path}`), env);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
    }
  });

  test("leaves robots headers off deep-link assets that are not HTML", async () => {
    const env: WorkerEnv = {
      ASSETS: {
        async fetch() {
          return new Response("export {}", { headers: { "content-type": "text/javascript" } });
        },
      },
    };
    const response = await handleRequest(browserRequest("https://term.example/assets/app/main.js"), env);
    expect(response.headers.has("x-robots-tag")).toBe(false);
  });

  test("keeps files named after their contents for a year, the icons for a day, and nothing else", async () => {
    const served = (body: string, type: string): WorkerEnv => ({
      ASSETS: { async fetch() { return new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=0, must-revalidate" } }); } },
    });
    const script = served("export {}", "text/javascript");
    for (const path of ["/assets/app/main-0123456789abcdef.js", "/assets/app/main-0123456789abcdef.css", "/assets/plugins/gloom-polls/index-0123456789abcdef.js"]) {
      const response = await handleRequest(browserRequest(`https://term.example${path}`), script);
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("cache-control")).not.toContain("no-transform");
    }
    // Only the build's own hash: a name that merely ends in letters and digits is revalidated.
    for (const path of ["/assets/app/boot-frame-cgqhseqiov4g-tr2eugf187e4.js", "/assets/app/main-0123456789abcdeg.js", "/assets/app/main-0123456789abcd.js"]) {
      const response = await handleRequest(browserRequest(`https://term.example${path}`), script);
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(response.headers.get("cache-control")).not.toContain("no-transform");
    }
    const icon = await handleRequest(browserRequest("https://term.example/favicon.svg"), served("<svg/>", "image/svg+xml"));
    expect(icon.headers.get("cache-control")).toBe("public, max-age=86400");
    // A lazy chunk keeps its name across builds, so it is still revalidated.
    const chunk = await handleRequest(browserRequest("https://term.example/assets/app/natural-earth/index.chunk.js"), script);
    expect(chunk.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  test("missing assets return an uncached 404; only pages fall back to the app shell", async () => {
    const requested: string[] = [];
    const env: WorkerEnv = { ASSETS: { async fetch(request) {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      return pathname === "/"
        ? new Response("<!doctype html>", { headers: { "content-type": "text/html" } })
        : new Response(null, { status: 404 });
    } } };
    const missing = "/assets/plugins/gloom-bio/index-0000000000000000.js";
    for (const method of ["GET", "HEAD"]) {
      const response = await handleRequest(browserRequest(`https://term.example${missing}?retry=123`, { method }), env);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const deepLink = await handleRequest(browserRequest("https://term.example/settings?ticker=GPC"), env);
    expect(deepLink.status).toBe(200);
    expect(deepLink.headers.get("content-type")).toBe("text/html");
    expect(deepLink.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(deepLink.headers.get("x-robots-tag")).toBe("noindex");
    expect(requested).toEqual([missing, missing, "/settings", "/"]);
  });

  test("serves a robots.txt that blocks AI bots while letting search crawlers reach noindex", async () => {
    const { env, requests } = fixture();
    const response = await handleRequest(new Request("https://term.example/robots.txt"), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(requests).toHaveLength(0);

    // Search engines under `*` must keep `Allow: /` (no `Disallow: /`) so they
    // still read `x-robots-tag: noindex` on deep links, while AI bots and API
    // routes are disallowed.
    const body = await response.text();
    const wildcardSection = body.split("User-agent: *\n")[1] ?? "";
    expect(wildcardSection).toBe("Allow: /\nDisallow: /api/\nDisallow: /http-proxy\n");
    expect(body).toContain("User-agent: GPTBot\nDisallow: /\n");
    expect(body).toContain("User-agent: ClaudeBot\nDisallow: /\n");
    expect(body).toContain("User-agent: PerplexityBot\nDisallow: /\n");
  });

  test("serves the Apple app site association without touching static assets", async () => {
    const { env, requests } = fixture();
    const response = await handleRequest(
      new Request("https://term.example/.well-known/apple-app-site-association"),
      env,
    );

    // Apple's fetcher accepts none of: a redirect, an HTML body, a 404. Any of
    // those disables universal links silently, so pin the exact contract.
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(requests).toHaveLength(0);

    const body = (await response.json()) as {
      applinks: { details: { appIDs: string[]; components: { "/": string }[] }[] };
    };
    const detail = body.applinks.details[0]!;
    expect(detail.appIDs).toEqual(["3XQML3UV65.sh.gloom.companion"]);
    // Only share links are claimed; everything else must stay in the browser.
    expect(detail.components[0]!["/"]).toBe("/s/*");
  });

  test("claims exactly the share paths the worker itself rewrites", async () => {
    const { env } = fixture();
    const response = await handleRequest(
      new Request("https://term.example/.well-known/apple-app-site-association"),
      env,
    );
    const body = (await response.json()) as {
      applinks: { details: { components: { "/": string }[] }[] };
    };
    const claimed = body.applinks.details[0]!.components[0]!["/"];

    // A real share id must match the pattern advertised to Apple, otherwise the
    // app is claiming links the site does not serve, or missing ones it does.
    const shareId = "0123456789abcdef0123456789abcdef";
    const pattern = new RegExp(`^${claimed.replace("*", ".*")}$`);
    expect(pattern.test(`/s/${shareId}`)).toBe(true);
    expect(pattern.test("/settings")).toBe(false);
  });

  test("proxies only the same-origin API path to api.gloom.sh", async () => {
    const { env, requests } = fixture();
    let upstream: Request | undefined;
    const response = await handleRequest(browserRequest("https://term.example/api/market/history/batch?limit=1", {
      method: "POST",
      headers: {
        Cookie: "session=browser-cookie",
        Origin: "https://term.example",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ symbols: ["AAPL"] }),
    }), env, async (request) => {
      upstream = request;
      return Response.json({ ok: true });
    });

    expect(response.status).toBe(200);
    expect(requests).toHaveLength(0);
    expect(upstream?.url).toBe("https://api.gloom.sh/market/history/batch?limit=1");
    expect(upstream?.method).toBe("POST");
    expect(upstream?.headers.get("cookie")).toBe("session=browser-cookie");
    expect(upstream?.headers.get("origin")).toBe("https://term.example");
    expect(await upstream?.text()).toBe('{"symbols":["AAPL"]}');
  });

  test("rejects cross-origin API requests before proxying", async () => {
    const { env } = fixture();
    let proxied = false;
    const response = await handleRequest(browserRequest("https://term.example/api/auth/sign-out", {
      method: "POST",
      headers: { Origin: "https://attacker.example", "Sec-Fetch-Site": "cross-site" },
    }), env, async () => {
      proxied = true;
      return new Response();
    });
    expect(response.status).toBe(403);
    expect(proxied).toBe(false);
  });

  test("keeps every proxied API request on api.gloom.sh", async () => {
    const { env } = fixture();
    const proxy = async (path: string) => {
      const upstream: string[] = [];
      const response = await handleRequest(browserRequest(`https://term.example${path}`, {
        headers: { Cookie: "session=browser-cookie", "Sec-Fetch-Site": "same-origin" },
      }), env, async (request) => {
        upstream.push(request.url);
        return Response.json({ ok: true });
      });
      return { status: response.status, upstream };
    };

    // A path starting with two slashes (the URL parser reads `\` as `/`) names
    // another host when resolved against the API origin.
    for (const path of [
      "/api//example.com/x",
      "/api/\\example.com/x",
      "/api/\\/example.com/x",
      "/api//\\example.com/x",
      "/api///example.com/x",
      "/api/\t/example.com/x",
      "/api//example.com/x?next=/",
    ]) {
      expect(await proxy(path)).toEqual({ status: 404, upstream: [] });
    }

    // Encoded separators are path text on the API host, not an authority.
    for (const [path, expected] of [
      ["/api/%2F%2Fexample.com/x", "https://api.gloom.sh/%2F%2Fexample.com/x"],
      ["/api/%5Cexample.com/x", "https://api.gloom.sh/%5Cexample.com/x"],
      ["/api/%5C%5Cexample.com/x", "https://api.gloom.sh/%5C%5Cexample.com/x"],
      ["/api/@example.com/x", "https://api.gloom.sh/@example.com/x"],
      ["/api", "https://api.gloom.sh/"],
      ["/api/", "https://api.gloom.sh/"],
      ["/api/auth/get-session", "https://api.gloom.sh/auth/get-session"],
      ["/api/news?q=//example.com&limit=2", "https://api.gloom.sh/news?q=//example.com&limit=2"],
    ] as const) {
      expect(await proxy(path)).toEqual({ status: 200, upstream: [expected] });
    }
  });

  test("checks plugin proxy sessions with api.gloom.sh, sending only the session cookie", async () => {
    const { env, requests } = fixture();
    const checks: Request[] = [];
    const response = await handleRequest(browserRequest("https://term.example/http-proxy", {
      method: "POST",
      headers: {
        Origin: "https://term.example",
        "Sec-Fetch-Site": "same-origin",
        Cookie: "theme=dark; __Secure-gloomberb.session_token=worker-route-test",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: "https://api.github.com/repos/gloom-sh/gloomberb" }),
    }), env, async (request) => {
      checks.push(request);
      // What the API answers for a token it does not know.
      return new Response(null, { status: 200 });
    });

    // Signed out is served too; this target is simply not on the allowlist.
    expect(response.status).toBe(403);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.url).toBe("https://api.gloom.sh/auth/get-session");
    expect(checks[0]?.headers.get("cookie")).toBe("__Secure-gloomberb.session_token=worker-route-test");
    expect(requests).toHaveLength(0);
  });

  test("rejects every non-API mutation without invoking assets or outbound fetch", async () => {
    const { env, requests } = fixture();
    const response = await handleRequest(browserRequest("https://term.example/shares", {
      method: "POST",
      headers: { Origin: "https://term.example" },
    }), env);
    expect(response.status).toBe(405);
    expect(requests).toHaveLength(0);
  });
});

/**
 * The hosted build can only reach origins listed in `connect-src`. A blocked
 * fetch is not an error the user can act on: the plugin marketplace just shows
 * an empty catalog. This shipped that way once, because the pane was verified
 * on the terminal and desktop but not on the web build, so the two values are
 * pinned to each other here.
 */
describe("content security policy", () => {
  test("allows the plugin registry the marketplace fetches and the docs DOCS reads", () => {
    const connectSrc = SECURITY_HEADERS["content-security-policy"]
      .split(";")
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith("connect-src"));

    expect(connectSrc).toContain(REGISTRY_ORIGIN);
    expect(connectSrc?.split(/\s+/)).toContain(DOCS_SITE);
    expect(connectSrc?.split(/\s+/)).toContain("https://data.pascal.trade");
    expect(connectSrc?.split(/\s+/)).toContain("wss://ws-subscriptions-clob.polymarket.com");
  });

  test("keeps script and frame CSP locked to self plus desktop app links", () => {
    const directives = new Map(SECURITY_HEADERS["content-security-policy"]
      .split(";")
      .map((directive) => directive.trim().split(/\s+/))
      .map(([name, ...sources]) => [name!, sources]));
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("frame-src")).toEqual(["'self'", "gloomberb:"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
  });
});

test("a signed-out proxy call is counted by its address and with everyone's, and refused once either is spent", async () => {
  const counted: string[] = [];
  const binding = (name: string, allow: (key: string) => boolean) => ({
    async limit({ key }: { key: string }) {
      counted.push(`${name}:${key}`);
      return { success: allow(key) };
    },
  });
  const { env } = fixture();
  const request = (ip: string) => new Request("https://term.example/http-proxy", { method: "POST", headers: { "cf-connecting-ip": ip } });
  expect(signedOutProxyLimit(env)).toBeUndefined();
  const limit = signedOutProxyLimit({
    ...env,
    SIGNED_OUT_PROXY_PER_ADDRESS: binding("address", (key) => key !== "ip:203.0.113.9"),
    SIGNED_OUT_PROXY_TOTAL: binding("total", () => counted.length < 4),
  })!;
  expect(await limit(request("203.0.113.1"))).toBe(true);
  expect(await limit(request("203.0.113.9"))).toBe(false);
  expect(await limit(request("2001:db8:1:2::5"))).toBe(false);
  expect(counted).toEqual([
    "address:ip:203.0.113.1",
    "total:signed-out",
    "address:ip:203.0.113.9",
    "address:ip6:2001:db8:1:2",
    "total:signed-out",
  ]);
});

describe("request guard and signed-out API throttling", () => {
  test("keeps deploy probe, health, robots, and Apple site association open to curl and empty UA", async () => {
    const { env } = fixture();
    for (const path of ["/health", "/robots.txt", "/.well-known/apple-app-site-association", `${DEPLOY_PROBE_PATH}?ref=abc`]) {
      for (const headers of [{}, { "user-agent": "curl/8.7.1" }]) {
        const response = await handleRequest(new Request(`https://term.example${path}`, { headers }), env);
        expect(response.status).toBe(200);
      }
    }
  });

  test("blocks scrapers, HTTP clients, headless UAs, and AI bots on pages, /api, and /http-proxy", async () => {
    const { env, requests } = fixture();
    let upstreamCalls = 0;
    const fetchApi = async () => {
      upstreamCalls += 1;
      return Response.json({ ok: true });
    };
    const blockedAgents = [
      undefined,
      "",
      "curl/8.7.1",
      "python-requests/2.32.3",
      "python-httpx/0.27.2",
      "Scrapy/2.11.2",
      "Go-http-client/2.0",
      "Bun/1.3.5",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
      "Mozilla/5.0 Playwright/1.48",
      "GPTBot/1.2",
      "OAI-SearchBot/1.0",
      "ChatGPT-User/1.0",
      "ClaudeBot/1.0",
      "Claude-User/1.0",
      "PerplexityBot/1.0",
      "Google-Extended",
      "Applebot-Extended",
      "meta-externalagent/1.1",
      "CustomScraperBot/1.0",
    ];
    for (const ua of blockedAgents) {
      const baseHeaders: Record<string, string> = ua === undefined ? {} : { "user-agent": ua };
      for (const req of [
        new Request("https://term.example/", { headers: baseHeaders }),
        new Request("https://term.example/?ticker=NVDA", { headers: baseHeaders }),
        new Request("https://term.example/api/market/quote?symbol=NVDA", {
          headers: { ...baseHeaders, "sec-fetch-site": "same-origin" },
        }),
        new Request("https://term.example/http-proxy", {
          method: "POST",
          headers: { ...baseHeaders, origin: "https://term.example", "sec-fetch-site": "same-origin" },
          body: JSON.stringify({ url: "https://api.fda.gov/drug/event.json" }),
        }),
      ]) {
        const response = await handleRequest(req, env, fetchApi);
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(requests).toHaveLength(0);
    expect(upstreamCalls).toBe(0);
  });

  test("allows real browsers immediately from gloom.sh and direct opens, including Cubot devices", async () => {
    const { env } = fixture();
    const browsers = [
      BROWSER_UA,
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
      "Mozilla/5.0 (Linux; Android 13; CUBOT P80) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    ];
    for (const ua of browsers) {
      const fromSite = await handleRequest(new Request("https://term.example/?ticker=NVDA", {
        headers: {
          "user-agent": ua,
          referer: "https://gloom.sh/",
          "sec-fetch-site": "same-site",
        },
      }), env);
      expect(fromSite.status).toBe(200);
    }
  });

  test("keeps search crawlers on HTML/noindex and link previews on share routes, while blocking both on market API", async () => {
    const { env } = fixture();
    const okApi = async () => Response.json({ ok: true });
    for (const ua of [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "DuckDuckBot/1.1",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1)",
    ]) {
      const root = await handleRequest(new Request("https://term.example/", { headers: { "user-agent": ua } }), env, okApi);
      expect(root.status).toBe(200);
      expect(root.headers.has("x-robots-tag")).toBe(false);
      const deep = await handleRequest(new Request("https://term.example/?ticker=NVDA", { headers: { "user-agent": ua } }), env, okApi);
      expect(deep.status).toBe(200);
      expect(deep.headers.get("x-robots-tag")).toBe("noindex");
      const api = await handleRequest(new Request("https://term.example/api/market/quote?symbol=NVDA", {
        headers: { "user-agent": ua, "sec-fetch-site": "same-origin" },
      }), env, okApi);
      expect(api.status).toBe(403);
    }

    const shareId = "0123456789abcdef0123456789abcdef";
    for (const ua of [
      "Twitterbot/1.0",
      "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
      "Discordbot/2.0",
      "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
      "WhatsApp/2.23.20.0 A",
      "Google-PageRenderer",
    ]) {
      for (const path of [`/s/${shareId}`, `/l/${shareId}`, `/api/shares/${shareId}/open`, "/app-icon-256.png", "/"]) {
        const response = await handleRequest(new Request(`https://term.example${path}`, { headers: { "user-agent": ua } }), env, okApi);
        expect(response.status).toBe(200);
      }
      const api = await handleRequest(new Request("https://term.example/api/market/quote?symbol=NVDA", {
        headers: { "user-agent": ua, "sec-fetch-site": "same-origin" },
      }), env, okApi);
      expect(api.status).toBe(403);
    }
  });

  test("requires same-origin context on /api/* and /http-proxy while keeping top-level auth and share handoffs open", async () => {
    const { env } = fixture();
    let upstreamCalls = 0;
    const okApi = async () => {
      upstreamCalls += 1;
      return Response.json({ ok: true });
    };

    for (const headers of [
      {},
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "same-site", referer: "https://gloom.sh/" },
      { "sec-fetch-site": "cross-site", referer: "https://term.example/" },
      { referer: "https://gloom.sh/" },
    ]) {
      const response = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", { headers }), env, okApi);
      expect(response.status).toBe(403);
    }
    const proxyNoContext = await handleRequest(browserRequest("https://term.example/http-proxy", {
      method: "POST",
      headers: { "sec-fetch-site": "none" },
      body: JSON.stringify({ url: "https://api.fda.gov/drug/event.json" }),
    }), env, okApi);
    expect(proxyNoContext.status).toBe(403);
    expect(upstreamCalls).toBe(0);

    // Older browsers without Sec-Fetch-Site fall back to same-origin Referer or WebSocket Origin.
    const refererFallback = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", {
      headers: { referer: "https://term.example/?ticker=NVDA" },
    }), env, okApi);
    expect(refererFallback.status).toBe(200);

    const wsUpgrade = await handleRequest(browserRequest("https://term.example/api/cloud/ws", {
      headers: { upgrade: "websocket", origin: "https://term.example" },
    }), env, okApi);
    expect(wsUpgrade.status).toBe(200);

    // Top-level navigations from gloom.sh, OAuth callbacks, and share opens stay allowed.
    for (const path of [
      "/api/cloud/auth/open-workspace?returnTo=https%3A%2F%2Fterm.gloom.sh%2F",
      "/api/auth/callback/google?code=test",
      "/api/shares/0123456789abcdef0123456789abcdef/open",
      "/api/bound/cloud/auth/open-workspace",
      "/api/bound/auth/callback/google?code=test",
      "/api/bound/shares/0123456789abcdef0123456789abcdef/open",
    ]) {
      const response = await handleRequest(browserRequest(`https://term.example${path}`, {
        headers: { "sec-fetch-site": "same-site", referer: "https://gloom.sh/" },
      }), env, okApi);
      expect(response.status).toBe(200);
    }
  });

  test("throttles signed-out /api/* bursts while allowing confirmed signed-in sessions and capping forged cookie probes", async () => {
    const { env } = fixture();
    expect(signedOutApiLimit(env)).toBeUndefined();

    let sessionChecks = 0;
    const validCookie = `${SESSION_COOKIE_NAMES[0]}=signed-in-api-limit-token`;
    const fetchApi = async (request: Request) => {
      if (request.url === "https://api.gloom.sh/auth/get-session") {
        sessionChecks += 1;
        return request.headers.get("cookie")?.includes("signed-in-api-limit-token")
          ? Response.json({ user: { id: "user-api-limit" } })
          : new Response(null, { status: 200 });
      }
      return Response.json({ ok: true });
    };

    const spentEnv: WorkerEnv = {
      ...env,
      SIGNED_OUT_API_PER_ADDRESS: { async limit() { return { success: false }; } },
    };

    // Signed-out caller gets 429 with zero session checks.
    const anon = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", {
      headers: { "sec-fetch-site": "same-origin", "cf-connecting-ip": "198.51.100.10" },
    }), spentEnv, fetchApi);
    expect(anon.status).toBe(429);
    expect(anon.headers.get("retry-after")).toBe("60");
    expect(anon.headers.get("cache-control")).toBe("no-store");
    expect(sessionChecks).toBe(0);

    // Confirmed signed-in user passes and caches the confirmation across requests.
    for (let i = 0; i < 3; i += 1) {
      const signedIn = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", {
        headers: { "sec-fetch-site": "same-origin", "cf-connecting-ip": "198.51.100.11", cookie: validCookie },
      }), spentEnv, fetchApi);
      expect(signedIn.status).toBe(200);
    }
    expect(sessionChecks).toBe(1);

    // Forged cookies get 429 and stop probing api.gloom.sh after the per-IP failure cap.
    for (let i = 0; i < 8; i += 1) {
      const forged = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", {
        headers: {
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": "198.51.100.12",
          cookie: `${SESSION_COOKIE_NAMES[0]}=forged-${i}`,
        },
      }), spentEnv, fetchApi);
      expect(forged.status).toBe(429);
    }
    expect(sessionChecks).toBe(6);

    // Rate-limit binding failure fails open so an edge runtime glitch does not break the terminal.
    const brokenEnv: WorkerEnv = {
      ...env,
      SIGNED_OUT_API_PER_ADDRESS: { async limit() { throw new Error("binding unavailable"); } },
    };
    const failOpen = await handleRequest(browserRequest("https://term.example/api/market/quote?symbol=NVDA", {
      headers: { "sec-fetch-site": "same-origin", "cf-connecting-ip": "198.51.100.13" },
    }), brokenEnv, fetchApi);
    expect(failOpen.status).toBe(200);
  });

  for (const quota of ["SIGNED_OUT_API_PER_ADDRESS", "SIGNED_OUT_API_TOTAL"] as const) {
    test(`auth POSTs still require same-origin context and matching cookies when ${quota} is exhausted`, async () => {
      const { env } = fixture();
      env[quota] = { async limit() { return { success: false }; } };
      const origin = "https://term.example";
      const browser = { "sec-fetch-site": "same-origin" };
      const cookie = `${SESSION_COOKIE_NAMES[0]}=expired-session`;
      const binding = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
      const forwarded: string[] = [];
      const upstream = async (request: Request) => {
        forwarded.push(new URL(request.url).pathname);
        return new Response(null);
      };
      const ordinary = await handleRequest(browserRequest(`${origin}/api/bound/market/quote`, { headers: browser }), env, upstream);
      expect(ordinary.status).toBe(429);

      const post = (path: string, headers: Record<string, string>) =>
        handleRequest(browserRequest(origin + path, { method: "POST", headers }), env, upstream);
      const login = "/api/bound/auth/sign-in/email";
      expect((await post(login, {})).status).toBe(403);
      const mismatch = await post(login, { ...browser, cookie: cookie + "-changed", [EXPECTED_SESSION_BINDING_HEADER]: binding });
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({ error: "cookie_fence" });
      expect(forwarded).toHaveLength(0);

      for (const prefix of ["/api", "/api/bound"]) {
        for (const path of ["/auth/sign-in/email", "/auth/sign-up/email", "/auth/one-tap/callback", "/cloud/auth/open-workspace"]) {
          expect((await post(prefix + path, browser)).status).toBe(200);
          const stale = await post(prefix + path, { ...browser, cookie, [EXPECTED_SESSION_BINDING_HEADER]: binding });
          expect(stale.status).toBe(200);
          expect(forwarded).toEqual([path, path]);
          forwarded.length = 0;
        }
      }
    });
  }

  test("already open pages keep their cookie on reads, writes and socket reconnects while the new path requires a binding", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=existing-session`;
    const binding = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
    const browser = { origin, cookie, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    const socket = { ...browser, upgrade: "websocket", "sec-fetch-mode": "websocket" };
    const received: Request[] = [];
    const upstream = async (request: Request) => {
      received.push(request);
      return new Response(null);
    };
    for (const [method, path] of [
      ["GET", "/chat/state"],
      ["PATCH", "/account/profile"],
      ["POST", "/auth/sign-out"],
      ["POST", "/auth/change-password"],
      ["DELETE", "/account"],
      ["GET", "/cloud/ws"],
    ] as const) {
      const upgrade = path === "/cloud/ws";
      const headers = upgrade ? socket : browser;
      const legacy = await handleRequest(browserRequest(origin + "/api" + path, { method, headers }), env, upstream);
      expect(legacy.status).toBe(200);
      const strict = origin + "/api/bound" + path;
      const missing = await handleRequest(browserRequest(strict, { method, headers }), env, upstream);
      expect(missing.status).toBe(409);
      expect(await missing.json()).toMatchObject({ error: "cookie_fence" });
      const current = upgrade
        ? browserRequest(`${strict}?sessionBinding=${binding}`, { headers })
        : browserRequest(strict, { method, headers: { ...headers, [EXPECTED_SESSION_BINDING_HEADER]: binding } });
      expect((await handleRequest(current, env, upstream)).status).toBe(200);
      expect(received).toHaveLength(2);
      for (const request of received.splice(0)) {
        expect(request.url).toBe("https://api.gloom.sh" + path);
        expect(request.method).toBe(method);
        expect(request.headers.get("cookie")).toBe(cookie);
        expect(request.headers.has(EXPECTED_SESSION_BINDING_HEADER)).toBe(false);
      }
    }
  });

  test("legacy share writes require the original cookie binding even with same-origin fetch metadata", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=owner`;
    const binding = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
    const browser = { origin, cookie, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    const forwarded: Request[] = [];
    const upstream = async (request: Request) => { forwarded.push(request); return new Response(null); };
    for (const [method, path] of [["POST", "/api/shares"], ["DELETE", "/api/shares/0123456789abcdef0123456789abcdef"]]) {
      const headers = { ...browser, [EXPECTED_SESSION_BINDING_HEADER]: binding };
      for (const invalid of [browser, { ...headers, cookie: cookie + "-replacement" }]) {
        const response = await handleRequest(browserRequest(origin + path, { method, headers: invalid }), env, upstream);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "cookie_fence" });
      }
      expect(forwarded).toHaveLength(0);
      expect((await handleRequest(browserRequest(origin + path, { method, headers }), env, upstream)).status).toBe(200);
      expect(forwarded.pop()?.headers.get("cookie")).toBe(cookie);
    }
  });

  test("a same-origin referrer cannot authorize legacy forms, navigations or subresources", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=existing-session`;
    const headers = { cookie, referer: origin + "/" };
    let forwarded = 0;
    const upstream = async () => { forwarded++; return new Response(null); };
    for (const [method, path] of [
      ["POST", "/api/auth/sign-out"],
      ["POST", "/api/auth/change-password"],
      ["GET", "/api/chat/state"],
      ["GET", "/api/account/profile"],
      ["PATCH", "/api/account/profile"],
      ["POST", "/api/chat/channels/everyone/messages"],
    ]) {
      for (const metadata of [
        {},
        { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
        { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
        { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
        { "sec-fetch-mode": "cors", "sec-fetch-dest": "image" },
        { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "iframe" },
      ]) {
        const request = browserRequest(origin + path, {
          method,
          headers: {
            ...headers, ...metadata,
            ...(method === "POST" ? { origin, "content-type": "application/x-www-form-urlencoded" } : {}),
          },
        });
        const response = await handleRequest(request, env, upstream);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "cookie_fence" });
      }
    }
    expect(forwarded).toBe(0);
  });

  test("a WebSocket key supports reconnects without Fetch Metadata but cannot override conflicting metadata", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=existing-session`;
    const headers = { origin, cookie, upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
    const url = origin + "/api/cloud/ws";
    const binding = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
    const boundUrl = origin + "/api/bound/cloud/ws?sessionBinding=" + binding;
    let forwarded = 0;
    const upstream = async () => { forwarded++; return new Response(null); };
    expect((await handleRequest(browserRequest(url, { headers }), env, upstream)).status).toBe(200);
    for (const metadata of [
      { "sec-fetch-mode": "navigate" },
      { "sec-fetch-mode": "cors" },
      { "sec-fetch-mode": "websocket", "sec-fetch-dest": "document" },
      { "sec-fetch-dest": "image" },
    ]) {
      for (const target of [url, boundUrl]) {
        const response = await handleRequest(browserRequest(target, { headers: { ...headers, ...metadata } }), env, upstream);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "cookie_fence" });
      }
    }
    expect(forwarded).toBe(1);
  });

  test("neither API path downgrades an invalid, stale or misplaced binding to a legacy request", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=new`;
    const valid = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
    const stale = await sessionCookieBinding(browserRequest(origin, { headers: { cookie: cookie + "-old" } }));
    const browser = { origin, cookie, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
    const socket = { ...browser, upgrade: "websocket", "sec-fetch-mode": "websocket" };
    let forwarded = 0;
    const upstream = async () => { forwarded++; return new Response(null); };
    for (const base of [origin + "/api", origin + "/api/bound"]) {
      for (const binding of ["", "bad", "0".repeat(64), NO_SESSION_COOKIE, stale, "guest:" + stale]) {
        for (const request of [
          browserRequest(base + "/chat/state", { headers: { ...browser, [EXPECTED_SESSION_BINDING_HEADER]: binding } }),
          browserRequest(base + "/account", { method: "DELETE", headers: { ...browser, [EXPECTED_SESSION_BINDING_HEADER]: binding } }),
          browserRequest(base + "/cloud/ws?sessionBinding=" + binding, { headers: socket }),
        ]) {
          expect((await handleRequest(request, env, upstream)).status).toBe(409);
        }
      }
      for (const request of [
        browserRequest(base + "/chat/state?sessionBinding=" + valid, { headers: browser }),
        browserRequest(base + "/account", {
          method: "DELETE", headers: { ...browser, authorization: "Bearer other", [EXPECTED_SESSION_BINDING_HEADER]: stale },
        }),
        browserRequest(base + "/cloud/ws", { headers: { ...socket, [EXPECTED_SESSION_BINDING_HEADER]: valid } }),
        browserRequest(base + "/cloud/ws?sessionBinding=" + valid + "&sessionBinding=" + stale, { headers: socket }),
        browserRequest(base + "/chat/state", { headers: { ...browser, "sec-fetch-mode": "navigate" } }),
      ]) {
        expect((await handleRequest(request, env, upstream)).status).toBe(409);
      }
    }
    expect(forwarded).toBe(0);
  });

  test("enforces expected-session binding preconditions on destructive and bound ambient-cookie API requests", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookieA = `${SESSION_COOKIE_NAMES[0]}=session-token-a`;
    const cookieB = `${SESSION_COOKIE_NAMES[0]}=session-token-b`;
    const upstreamSeen: Array<{ method: string; path: string; expectedHeader: string | null; cookie: string | null }> = [];
    const fetchApi = async (request: Request) => {
      const url = new URL(request.url);
      upstreamSeen.push({
        method: request.method,
        path: url.pathname,
        expectedHeader: request.headers.get(EXPECTED_SESSION_BINDING_HEADER),
        cookie: request.headers.get("cookie"),
      });
      if (url.pathname === "/auth/get-session") {
        return Response.json({ user: { id: request.headers.get("cookie")?.includes("session-token-b") ? "account-b" : "account-a" } });
      }
      return Response.json({ ok: true });
    };

    const sessionA = await handleRequest(browserRequest(`${origin}/api/auth/get-session`, {
      headers: { "sec-fetch-site": "same-origin", cookie: cookieA },
    }), env, fetchApi);
    const bindingA = sessionA.headers.get(SESSION_BINDING_HEADER)!;
    expect(bindingA).toMatch(/^[a-f0-9]{64}$/);
    upstreamSeen.length = 0;

    // Missing, malformed, absent, or stale binding on destructive/account-mutating ambient routes rejects with 409 before upstream.
    for (const [method, path] of [
      ["DELETE", "/api/account"],
      ["DELETE", "/api/account/mcp/keys/k1"],
      ["PATCH", "/api/account/profile"],
      ["POST", "/api/auth/change-password"],
      ["POST", "/api/auth/sign-out"],
      ["POST", "/api/chat/channels/everyone/messages"],
      ["PUT", "/api/sync/snapshot"],
    ] as const) {
      for (const headers of [
        { "sec-fetch-site": "same-origin", cookie: cookieB },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: "not-a-hash" },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
        { "sec-fetch-site": "same-origin", [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
        { "sec-fetch-site": "same-origin", [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
      ]) {
        const refused = await handleRequest(browserRequest(`${origin}${path}`, { method, headers }), env, fetchApi);
        expect(refused.status).toBe(409);
        expect(refused.headers.get("cache-control")).toBe("no-store");
        expect(await refused.json()).toMatchObject({ error: "cookie_fence" });
      }
    }

    // Account-scoped ambient-cookie reads reject missing, absent, malformed, or stale bindings before upstream.
    for (const path of [
      "/api/chat/state",
      "/api/account/profile",
      "/api/sync/snapshot",
      "/api/notes",
      "/api/theses",
      "/api/teams/team-1/collections",
      "/api/askg/conversations",
      "/api/stripe/subscription/yearly",
    ]) {
      for (const headers of [
        { "sec-fetch-site": "same-origin", cookie: cookieB },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: "not-a-hash" },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
        { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
        { "sec-fetch-site": "same-origin", [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
      ]) {
        const refused = await handleRequest(browserRequest(`${origin}${path}`, { headers }), env, fetchApi);
        expect(refused.status).toBe(409);
        expect(refused.headers.get("cache-control")).toBe("no-store");
        expect(await refused.json()).toMatchObject({ error: "cookie_fence" });
      }
    }

    // A signed-out expectation rejects any route once an ambient cookie is present.
    const staleGuestMarket = await handleRequest(browserRequest(`${origin}/api/market/quote?symbol=NVDA`, {
      headers: { "sec-fetch-site": "same-origin", cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
    }), env, fetchApi);
    expect(staleGuestMarket.status).toBe(409);
    expect(await staleGuestMarket.json()).toMatchObject({ error: "cookie_fence" });
    expect(upstreamSeen).toEqual([]);

    // Guest reads with no session cookie and an absent expected binding pass through and strip the header.
    const guestChat = await handleRequest(browserRequest(`${origin}/api/chat/state`, {
      headers: { "sec-fetch-site": "same-origin", [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
    }), env, fetchApi);
    expect(guestChat.status).toBe(200);
    expect(upstreamSeen.at(-1)).toEqual({
      method: "GET",
      path: "/chat/state",
      expectedHeader: null,
      cookie: null,
    });
    upstreamSeen.length = 0;

    // Matching signed-in binding on an account-scoped read passes through and strips the header.
    const boundChatRead = await handleRequest(browserRequest(`${origin}/api/chat/state`, {
      headers: { "sec-fetch-site": "same-origin", cookie: cookieA, [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
    }), env, fetchApi);
    expect(boundChatRead.status).toBe(200);
    expect(upstreamSeen).toEqual([{
      method: "GET",
      path: "/chat/state",
      expectedHeader: null,
      cookie: cookieA,
    }]);
    upstreamSeen.length = 0;

    // A matching binding succeeds and the internal precondition header is stripped before forwarding upstream.
    const allowedDelete = await handleRequest(browserRequest(`${origin}/api/account`, {
      method: "DELETE",
      headers: { "sec-fetch-site": "same-origin", cookie: cookieA, [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
      body: JSON.stringify({}),
    }), env, fetchApi);
    expect(allowedDelete.status).toBe(200);
    expect(upstreamSeen).toEqual([{
      method: "DELETE",
      path: "/account",
      expectedHeader: null,
      cookie: cookieA,
    }]);

    // Explicit Authorization bearer requests bypass the ambient-cookie precondition and still strip the header.
    const bearerDelete = await handleRequest(browserRequest(`${origin}/api/account`, {
      method: "DELETE",
      headers: {
        "sec-fetch-site": "same-origin",
        authorization: "Bearer explicit-token",
        [EXPECTED_SESSION_BINDING_HEADER]: bindingA,
      },
    }), env, fetchApi);
    expect(bearerDelete.status).toBe(200);
    expect(upstreamSeen.at(-1)?.expectedHeader).toBeNull();
  });

  test.each(["GET", "HEAD"])("%s get-session discards all cookies and binds the request even on refresh or clear", async (method) => {
    const { env } = fixture();
    const request = browserRequest("https://term.example/api/auth/get-session", {
      method,
      headers: { cookie: `${SESSION_COOKIE_NAMES[0]}=original` },
    });
    const binding = await sessionCookieBinding(request);
    for (const update of ["refreshed", "; Max-Age=0", "old; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]) {
      const headers = new Headers({ [SESSION_BINDING_HEADER]: "upstream" });
      headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=${update}; Path=/; Secure; HttpOnly`);
      headers.append("set-cookie", "theme=dark; Path=/");
      const response = await handleRequest(request, env, async () => new Response(null, { headers }));
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get(SESSION_BINDING_HEADER)).toBe(binding);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  test.each(["GET", "HEAD"])("%s API reads preserve only unrelated cookies, including on errors", async (method) => {
    const { env } = fixture();
    const preferences = ["theme=light; Expires=Wed, 13 Jan 2038 22:23:01 GMT", "language=en; Path=/"];
    for (const path of ["market/quote", "news/feed", "account/profile"]) {
      const request = browserRequest(`https://term.example/api/${path}`, {
        method,
        headers: { "sec-fetch-site": "same-origin" },
      });
      const headers = new Headers();
      headers.append("set-cookie", preferences[0]!);
      for (const prefix of ["", "__Secure-"]) {
        headers.append("set-cookie", `${prefix}gloomberb.session_token=refreshed; Secure`);
        headers.append("set-cookie", `${prefix}gloomberb.session_data=; Max-Age=0; Secure`);
        headers.append("set-cookie", `${prefix}gloomberb.dont_remember=1; Secure`);
      }
      headers.append("set-cookie", preferences[1]!);
      const status = path === "account/profile" ? 401 : 200;
      const response = await handleRequest(request, env, async () => new Response(null, { status, headers }));
      expect(response.status).toBe(status);
      expect(response.headers.getSetCookie()).toEqual(preferences);
    }
  });

  test.each([
    ["POST", "auth/sign-out"],
    ["DELETE", "account"],
    ["GET", "auth/callback/google"],
    ["GET", "shares/example/open"],
  ])("%s %s still forwards session cookies", async (method, path) => {
    const { env } = fixture();
    const cookie = `${SESSION_COOKIE_NAMES[0]}=original`;
    const request = browserRequest(`https://term.example/api/${path}`, {
      method,
      headers: { cookie, "sec-fetch-site": method === "GET" ? "cross-site" : "same-origin" },
    });
    if (method !== "GET") request.headers.set(EXPECTED_SESSION_BINDING_HEADER, await sessionCookieBinding(request));
    const update = method === "GET" ? "replacement" : "; Max-Age=0";
    const setCookie = `${SESSION_COOKIE_NAMES[0]}=${update}; Path=/; Secure; HttpOnly`;
    const response = await handleRequest(request, env, async () => new Response(null, {
      status: method === "GET" ? 302 : 200,
      headers: { "set-cookie": setCookie },
    }));
    expect(response.headers.getSetCookie()).toEqual([setCookie]);
  });

  test("emits response session bindings from Set-Cookie on sign-in, sign-up, and password change", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const newToken = "fresh-signed-in-token";
    const fetchApi = async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/auth/sign-in/email" || url.pathname === "/auth/sign-up/email") {
        const headers = new Headers({ "content-type": "application/json" });
        headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=${newToken}; Path=/; HttpOnly; Secure; SameSite=Lax`);
        headers.append("set-cookie", "theme=dark; Path=/");
        return new Response(JSON.stringify({ user: { id: "user-fresh" } }), { status: 200, headers });
      }
      if (url.pathname === "/auth/change-password") {
        const headers = new Headers({ "content-type": "application/json" });
        headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=${newToken}-rotated; Path=/; HttpOnly; Secure; SameSite=Lax`);
        return new Response(JSON.stringify({ user: { id: "user-fresh" } }), { status: 200, headers });
      }
      return Response.json({ ok: true });
    };

    const signedIn = await handleRequest(browserRequest(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", origin },
      body: JSON.stringify({ email: "a@example.invalid", password: "pw" }),
    }), env, fetchApi);
    expect(signedIn.status).toBe(200);
    const bindingAfterSignIn = signedIn.headers.get(SESSION_BINDING_HEADER)!;
    expect(bindingAfterSignIn).toMatch(/^[a-f0-9]{64}$/);
    expect(signedIn.headers.getSetCookie()).toEqual([
      `${SESSION_COOKIE_NAMES[0]}=${newToken}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      "theme=dark; Path=/",
    ]);

    // The binding emitted by sign-in matches the Cookie header on the next request.
    const changedPassword = await handleRequest(browserRequest(`${origin}/api/auth/change-password`, {
      method: "POST",
      headers: {
        "sec-fetch-site": "same-origin",
        origin,
        cookie: `${SESSION_COOKIE_NAMES[0]}=${newToken}`,
        [EXPECTED_SESSION_BINDING_HEADER]: bindingAfterSignIn,
      },
      body: JSON.stringify({ currentPassword: "pw", newPassword: "pw2" }),
    }), env, fetchApi);
    expect(changedPassword.status).toBe(200);
    expect(changedPassword.headers.getSetCookie()).toEqual([
      `${SESSION_COOKIE_NAMES[0]}=${newToken}-rotated; Path=/; HttpOnly; Secure; SameSite=Lax`,
    ]);
    const bindingAfterChange = changedPassword.headers.get(SESSION_BINDING_HEADER)!;
    expect(bindingAfterChange).toMatch(/^[a-f0-9]{64}$/);
    expect(bindingAfterChange).not.toBe(bindingAfterSignIn);

    // The rotated binding matches subsequent deletion, while the pre-rotation binding is rejected.
    const staleDelete = await handleRequest(browserRequest(`${origin}/api/account`, {
      method: "DELETE",
      headers: {
        "sec-fetch-site": "same-origin",
        cookie: `${SESSION_COOKIE_NAMES[0]}=${newToken}-rotated`,
        [EXPECTED_SESSION_BINDING_HEADER]: bindingAfterSignIn,
      },
    }), env, fetchApi);
    expect(staleDelete.status).toBe(409);

    const validDelete = await handleRequest(browserRequest(`${origin}/api/account`, {
      method: "DELETE",
      headers: {
        "sec-fetch-site": "same-origin",
        cookie: `${SESSION_COOKIE_NAMES[0]}=${newToken}-rotated`,
        [EXPECTED_SESSION_BINDING_HEADER]: bindingAfterChange,
      },
    }), env, fetchApi);
    expect(validDelete.status).toBe(200);
  });

  test("public share reads bind ownership to the request cookie without refreshing it or caching the result", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const id = "0123456789abcdef0123456789abcdef";
    for (const cookie of ["", `${SESSION_COOKIE_NAMES[0]}=owner`]) {
      const request = browserRequest(`${origin}/api/bound/shares/${id}?purpose=open`, {
        headers: { "sec-fetch-site": "same-origin", cookie },
      });
      const response = await handleRequest(request, env, async () => {
        const headers = new Headers({ [SESSION_BINDING_HEADER]: "forged", "cache-control": "public" });
        headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=late; HttpOnly`);
        headers.append("set-cookie", "gloomberb.session_data=; Max-Age=0");
        headers.append("set-cookie", "theme=light");
        return Response.json({ ownedByViewer: !!cookie }, { headers });
      });
      expect(await response.json()).toEqual({ ownedByViewer: !!cookie });
      expect(response.headers.get(SESSION_BINDING_HEADER)).toBe(await sessionCookieBinding(request));
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.getSetCookie()).toEqual(["theme=light"]);
      const open = await handleRequest(browserRequest(`${origin}/api/shares/${id}/open`, {
        headers: { cookie, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      }), env, async () => Response.redirect(origin));
      expect(open.status).toBe(302);
    }
  });

  test("bound share and account routes reject missing and stale credentials while preserving guest operations", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=owner`;
    const binding = await sessionCookieBinding(browserRequest(origin, { headers: { cookie } }));
    const stale = await sessionCookieBinding(browserRequest(origin, { headers: { cookie: cookie + "-old" } }));
    const browser = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", origin };
    const forwarded: Request[] = [];
    const upstream = async (request: Request) => { forwarded.push(request); return new Response(null); };
    for (const [method, path, allowCookieless] of [
      ["POST", "/auth/sign-in/email", true],
      ["POST", "/auth/sign-up/email", true],
      ["POST", "/auth/one-tap/callback", true],
      ["POST", "/auth/request-password-reset", true],
      ["POST", "/cloud/auth/open-workspace", true],
      ["POST", "/cloud/auth/send-verification", false],
      ["POST", "/shares", false],
      ["DELETE", "/shares/0123456789abcdef0123456789abcdef", false],
      ["GET", "/feedback", true],
      ["POST", "/feedback", true],
      ["GET", "/layouts", true],
      ["GET", "/layouts/team-layout?v=2", true],
      ["POST", "/layouts", false],
      ["PUT", "/layouts/example", false],
      ["GET", "/roadmap", true],
      ["POST", "/roadmap/item/vote", false],
      ["DELETE", "/roadmap/item/vote", false],
      ["POST", "/assist/command", false],
      ["POST", "/assist/searches", false],
      ["GET", "/cloud/equity-screener/saved", true],
      ["POST", "/cloud/equity-screener/saved", false],
      ["PATCH", "/cloud/equity-screener/saved/item", false],
      ["DELETE", "/cloud/equity-screener/saved/item", false],
      ["POST", "/telemetry/usage", true],
      ["POST", "/stripe/cloud/guest-checkout", true],
      ["POST", "/market/history/batch", true],
      ["POST", "/cloud/exposure/analyze", true],
    ] as const) {
      const send = (headers: Record<string, string>) => handleRequest(
        browserRequest(origin + "/api/bound" + path, { method, headers: { ...browser, ...headers } }), env, upstream,
      );
      for (const headers of [
        { cookie },
        { cookie, [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
        { cookie, [EXPECTED_SESSION_BINDING_HEADER]: stale },
        { [EXPECTED_SESSION_BINDING_HEADER]: binding },
      ]) {
        const blocked = await send(headers);
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toMatchObject({ error: "cookie_fence" });
      }
      if (method !== "GET") {
        expect((await send({ authorization: "Bearer other", [EXPECTED_SESSION_BINDING_HEADER]: binding })).status).toBe(409);
      }
      expect(forwarded).toHaveLength(0);
      expect((await send({ cookie, [EXPECTED_SESSION_BINDING_HEADER]: binding })).status).toBe(200);
      expect(forwarded[0]?.headers.get("cookie")).toBe(cookie);
      expect(forwarded[0]?.headers.has(EXPECTED_SESSION_BINDING_HEADER)).toBe(false);
      forwarded.length = 0;
      for (const headers of [{}, { [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE }]) {
        expect((await send(headers)).status).toBe(allowCookieless ? 200 : 409);
      }
      expect(forwarded.splice(0)).toHaveLength(allowCookieless ? 2 : 0);
    }
  });

  test("allows genuinely cookieless POST /api/activity/research while enforcing session binding whenever a cookie is present", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookieA = `${SESSION_COOKIE_NAMES[0]}=activity-token-a`;
    const cookieB = `${SESSION_COOKIE_NAMES[0]}=activity-token-b`;
    const upstreamSeen: Array<{ path: string; cookie: string | null; expectedHeader: string | null }> = [];
    const fetchApi = async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/auth/get-session") {
        return Response.json({ user: { id: "user-a" } });
      }
      upstreamSeen.push({
        path: url.pathname,
        cookie: request.headers.get("cookie"),
        expectedHeader: request.headers.get(EXPECTED_SESSION_BINDING_HEADER),
      });
      return Response.json({ accepted: true });
    };

    const sessionA = await handleRequest(browserRequest(`${origin}/api/bound/auth/get-session`, {
      headers: { "sec-fetch-site": "same-origin", cookie: cookieA },
    }), env, fetchApi);
    const bindingA = sessionA.headers.get(SESSION_BINDING_HEADER)!;
    expect(bindingA).toMatch(/^[a-f0-9]{64}$/);

    // Pending guest boot: cookieless POST without header succeeds.
    const pendingBoot = await handleRequest(browserRequest(`${origin}/api/bound/activity/research`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", origin },
      body: JSON.stringify({ event: "workspace_opened" }),
    }), env, fetchApi);
    expect(pendingBoot.status).toBe(200);
    expect(upstreamSeen.at(-1)).toEqual({ path: "/activity/research", cookie: null, expectedHeader: null });

    // Confirmed guest: cookieless POST with NO_SESSION_COOKIE succeeds and strips header.
    const confirmedGuest = await handleRequest(browserRequest(`${origin}/api/bound/activity/research`, {
      method: "POST",
      headers: {
        "sec-fetch-site": "same-origin",
        origin,
        [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE,
      },
      body: JSON.stringify({ event: "onboarding_started" }),
    }), env, fetchApi);
    expect(confirmedGuest.status).toBe(200);
    expect(upstreamSeen.at(-1)).toEqual({ path: "/activity/research", cookie: null, expectedHeader: null });
    upstreamSeen.length = 0;

    // Any ambient session cookie without a matching binding is rejected before upstream.
    for (const headers of [
      { "sec-fetch-site": "same-origin", origin, cookie: cookieB },
      { "sec-fetch-site": "same-origin", origin, cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: NO_SESSION_COOKIE },
      { "sec-fetch-site": "same-origin", origin, cookie: cookieB, [EXPECTED_SESSION_BINDING_HEADER]: bindingA },
    ]) {
      const blocked = await handleRequest(browserRequest(`${origin}/api/bound/activity/research`, {
        method: "POST",
        headers,
        body: JSON.stringify({ event: "workspace_opened" }),
      }), env, fetchApi);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: "cookie_fence" });
    }
    expect(upstreamSeen).toEqual([]);

    // Signed-in binding matching the active cookie passes through and strips the header.
    const boundSignedIn = await handleRequest(browserRequest(`${origin}/api/bound/activity/research`, {
      method: "POST",
      headers: {
        "sec-fetch-site": "same-origin",
        origin,
        cookie: cookieA,
        [EXPECTED_SESSION_BINDING_HEADER]: bindingA,
      },
      body: JSON.stringify({ event: "research_viewed" }),
    }), env, fetchApi);
    expect(boundSignedIn.status).toBe(200);
    expect(upstreamSeen).toEqual([{ path: "/activity/research", cookie: cookieA, expectedHeader: null }]);
  });

  test.each([200, 401])("a rejected cookie (%i) binds only a cookieless guest socket", async (status) => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookie = `${SESSION_COOKIE_NAMES[0]}=revoked`;
    const check = browserRequest(`${origin}/api/bound/auth/get-session`, { headers: { cookie } });
    const session = await handleRequest(check, env, async () => Response.json(null, {
      status,
      headers: { "set-cookie": `${SESSION_COOKIE_NAMES[0]}=; Max-Age=0; Secure; HttpOnly` },
    }));
    const binding = await sessionCookieBinding(check);
    expect(session.headers.get(SESSION_BINDING_HEADER)).toBe(binding);
    expect(session.headers.getSetCookie()).toEqual([]);

    const forwarded: Request[] = [];
    const upstream = async (request: Request) => {
      forwarded.push(request);
      return new Response(null);
    };
    const guestBinding = `guest:${binding}`;
    const socketUrl = `${origin}/api/bound/cloud/ws?${EXPECTED_SESSION_BINDING_QUERY}=${guestBinding}`;
    const upgrade = { upgrade: "websocket", origin, cookie };
    const accountHeaders = { "sec-fetch-site": "same-origin", cookie, [EXPECTED_SESSION_BINDING_HEADER]: guestBinding };
    const socket = await handleRequest(browserRequest(socketUrl, { headers: upgrade }), env, upstream);
    expect(socket.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.url).toBe("https://api.gloom.sh/cloud/ws");
    expect(forwarded[0]!.headers.has("cookie")).toBe(false);

    for (const request of [
      browserRequest(socketUrl, { headers: { ...upgrade, cookie: `${SESSION_COOKIE_NAMES[0]}=replacement` } }),
      browserRequest(socketUrl, { headers: { ...upgrade, cookie: "" } }),
      browserRequest(`${socketUrl}&token=another-session`, { headers: upgrade }),
      browserRequest(socketUrl, { headers: { ...upgrade, authorization: "Bearer another-session" } }),
      browserRequest(`${origin}/api/bound/account/profile`, { headers: accountHeaders }),
      browserRequest(`${origin}/api/bound/account`, { method: "DELETE", headers: accountHeaders }),
    ]) {
      const blocked = await handleRequest(request, env, upstream);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: "cookie_fence" });
    }
    expect(forwarded).toHaveLength(1);
  });

  test("enforces expected session binding on /api/cloud/ws upgrades and strips the query param upstream", async () => {
    const { env } = fixture();
    const origin = "https://term.example";
    const cookieA = `${SESSION_COOKIE_NAMES[0]}=ws-token-a`;
    const cookieB = `${SESSION_COOKIE_NAMES[0]}=ws-token-b`;
    const upstreamSeen: Array<{ url: string; cookie: string | null }> = [];
    const fetchApi = async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/auth/get-session") {
        return Response.json({ user: { id: "user-a" } });
      }
      upstreamSeen.push({ url: request.url, cookie: request.headers.get("cookie") });
      return new Response(null, { status: 200 });
    };

    const sessionA = await handleRequest(browserRequest(`${origin}/api/bound/auth/get-session`, {
      headers: { "sec-fetch-site": "same-origin", cookie: cookieA },
    }), env, fetchApi);
    const bindingA = sessionA.headers.get(SESSION_BINDING_HEADER)!;
    expect(bindingA).toMatch(/^[a-f0-9]{64}$/);

    // Cookieless upgrade with absent binding succeeds and strips sessionBinding upstream.
    const guestWs = await handleRequest(
      browserRequest(`${origin}/api/bound/cloud/ws?${EXPECTED_SESSION_BINDING_QUERY}=${NO_SESSION_COOKIE}`, {
        headers: { upgrade: "websocket", origin },
      }),
      env,
      fetchApi,
    );
    expect(guestWs.status).toBe(200);
    expect(upstreamSeen.at(-1)).toEqual({ url: "https://api.gloom.sh/cloud/ws", cookie: null });
    upstreamSeen.length = 0;

    // Stale/missing/mismatched bindings when an ambient session cookie is present are rejected 409 before upstream.
    for (const query of [
      "",
      `?${EXPECTED_SESSION_BINDING_QUERY}=${NO_SESSION_COOKIE}`,
      `?${EXPECTED_SESSION_BINDING_QUERY}=${bindingA}`,
      `?${EXPECTED_SESSION_BINDING_QUERY}=not-valid`,
      `?token=adopted-a&${EXPECTED_SESSION_BINDING_QUERY}=${bindingA}`,
    ]) {
      const blocked = await handleRequest(
        browserRequest(`${origin}/api/bound/cloud/ws${query}`, {
          headers: { upgrade: "websocket", origin, cookie: cookieB },
        }),
        env,
        fetchApi,
      );
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: "cookie_fence" });
    }
    // Signed-in binding with no cookie is also rejected.
    const signedOutMismatch = await handleRequest(
      browserRequest(`${origin}/api/bound/cloud/ws?${EXPECTED_SESSION_BINDING_QUERY}=${bindingA}`, {
        headers: { upgrade: "websocket", origin },
      }),
      env,
      fetchApi,
    );
    expect(signedOutMismatch.status).toBe(409);
    expect(upstreamSeen).toEqual([]);

    // Matching signed-in binding passes through, strips sessionBinding, and preserves token when present.
    const validWs = await handleRequest(
      browserRequest(`${origin}/api/bound/cloud/ws?token=adopted-a&${EXPECTED_SESSION_BINDING_QUERY}=${bindingA}`, {
        headers: { upgrade: "websocket", origin, cookie: cookieA },
      }),
      env,
      fetchApi,
    );
    expect(validWs.status).toBe(200);
    expect(upstreamSeen).toEqual([{
      url: "https://api.gloom.sh/cloud/ws?token=adopted-a",
      cookie: cookieA,
    }]);
  });
});

