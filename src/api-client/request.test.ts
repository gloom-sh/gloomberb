import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
  ConnectionHealthRegistry,
  registerGloomCloudConnectionSources,
} from "../core/connection-health";
import { ApiRequestError, RevisionConflictError } from "./errors";
import { applyCloudSwitch, CloudOffError, GLOOM_CLOUD_PLUGIN_ID } from "./cloud-switch";
import {
  CloudApiRequestTransport,
  putWithRevision,
  setCloudApiFetchTransport,
} from "./request";
import { DataServiceUnreachableError, isNetworkFailure } from "../utils/network-failure";
import { OperationTimeoutError } from "../utils/async-deadline";
import { debugLog } from "../utils/debug-log";
import { getChangelogReleases } from "./release-summaries";
import { cloudRequest } from "../public/cloud";
import { httpFetch, setHttpFetchTransport } from "../utils/http-transport";

test("plugin Cloud requests reject paths that do not stay on the API origin", async () => {
  for (const path of ["api/data", "https://example.com/data", "//example.com/data", "/\\example.com/data"]) {
    await expect(cloudRequest(path)).rejects.toThrow(/Gloom Cloud/);
  }
});

test("Cloud requests reject normalized authority references before calling the transport", async () => {
  const fetchTransport = jest.fn(async () => Response.json({}));
  const transport = new CloudApiRequestTransport({ fetchTransport });
  const { host } = new URL(transport.baseUrl);
  for (const prefix of ["/\\", "/\t/", "/\n\\", "/\r/", " \t//"]) {
    await expect(transport.request(`${prefix}${host}/health`)).rejects.toThrow(/Gloom Cloud API path/);
  }
  expect(fetchTransport).not.toHaveBeenCalled();
});

test("with the Gloom Cloud plugin off, no request, stream or health check goes out until it is on again", async () => {
  const sent: string[] = [];
  const respond = async (url: string | URL | Request) => {
    sent.push(String(url));
    return Response.json({ ok: true });
  };
  const transport = new CloudApiRequestTransport({ fetchTransport: respond });
  setHttpFetchTransport(respond);
  try {
    applyCloudSwitch({ disabledPlugins: [GLOOM_CLOUD_PLUGIN_ID] });
    await expect(transport.request("/market/quote")).rejects.toBeInstanceOf(CloudOffError);
    await expect(transport.openStream("/ask")).rejects.toBeInstanceOf(CloudOffError);
    await expect(httpFetch(`${transport.baseUrl}/news/rss`)).rejects.toBeInstanceOf(CloudOffError);
    expect(sent).toEqual([]);
    // Only Gloom Cloud is held back: a feed the reader added themselves still loads.
    await httpFetch("https://example.com/feed.xml");
    expect(sent).toEqual(["https://example.com/feed.xml"]);

    applyCloudSwitch({ disabledPlugins: [] });
    await transport.request("/market/quote");
    expect(sent.at(-1)).toBe(`${transport.baseUrl}/market/quote`);
  } finally {
    setHttpFetchTransport(null);
  }
});

function responseWithBody(body: () => Promise<string>): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: body,
  } as Response;
}

describe("CloudApiRequestTransport connection reporting", () => {
  test("reports real FRED requests to both Gloom and FRED sources", async () => {
    const health = new ConnectionHealthRegistry();
    const dispose = registerGloomCloudConnectionSources(health);
    const transport = new CloudApiRequestTransport({
      connectionHealth: health,
      fetchTransport: async () =>
        responseWithBody(async () =>
          JSON.stringify({ observations: [], info: null }),
        ),
    });

    await transport.request(
      "/cloud/econ/series/VIXCLS?limit=120&sortOrder=desc",
    );

    expect(
      health.getSnapshot().sources.map((source) => ({
        id: source.id,
        status: source.status,
        operation: source.lastOperation,
      })),
    ).toEqual([
      {
        id: "gloom-cloud-http",
        status: "connected",
        operation: "GET /cloud/econ/series/VIXCLS",
      },
      { id: "gloom-cloud-socket", status: "idle", operation: null },
      {
        id: "gloom-cloud-fred",
        status: "connected",
        operation: "GET /cloud/econ/series/VIXCLS",
      },
    ]);

    dispose();
    expect(health.getSnapshot().sources).toEqual([]);
  });
});

describe("public changelog", () => {
  const stable = { id: 42, tag_name: "v2.1.0", name: "v2.1.0: Release title", body: "Full notes" };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    setCloudApiFetchTransport(null);
    globalThis.fetch = originalFetch;
  });

  test("the public feed supplies stable notes without needing anonymous GitHub quota", async () => {
    const github = jest.fn(async () => new Response(null, { status: 403 }));
    globalThis.fetch = github as unknown as typeof fetch;
    const paths: string[] = [];
    setCloudApiFetchTransport(async (url) => {
      paths.push(url);
      return Response.json({ complete: false, releases: [
        { ...stable, draft: true }, { ...stable, prerelease: true }, { tag_name: "v2.2.0-nightly.1" },
        null, { tag_name: "v2.1.1", body: {} }, stable, { tag_name: "v2.0.0" },
      ] });
    });
    const releases = await getChangelogReleases(1, new AbortController().signal);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEndWith("/public/releases?limit=1");
    expect(github).not.toHaveBeenCalled();
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({ id: "42", title: "Release title", version: "v2.1.0", body: "Full notes" });
  });

  test("missing routes and unusable feeds fall back to GitHub", async () => {
    const github = jest.fn(async () => Response.json([stable]));
    globalThis.fetch = github as unknown as typeof fetch;
    for (const response of [new Response(null, { status: 404 }), Response.json({ releases: [] }), Response.json({})]) {
      setCloudApiFetchTransport(async () => response);
      const releases = await getChangelogReleases(80, new AbortController().signal);
      expect(releases[0]?.body).toBe("Full notes");
    }
    expect(github).toHaveBeenCalledTimes(3);
  });

  test("closing the pane while Cloud is reading never starts the fallback", async () => {
    const controller = new AbortController();
    const github = jest.fn(async () => Response.json([stable]));
    globalThis.fetch = github as unknown as typeof fetch;
    setCloudApiFetchTransport(async () => {
      controller.abort(new Error("pane closed"));
      return new Response(null, { status: 404 });
    });
    await expect(getChangelogReleases(80, controller.signal)).rejects.toThrow("pane closed");
    expect(github).not.toHaveBeenCalled();
  });
});

describe("CloudApiRequestTransport streaming", () => {
  afterEach(() => setCloudApiFetchTransport(null));

  test("a buffered transport with a stream fetch can still open a live body", async () => {
    const opened: Array<{ url: string; method?: string }> = [];
    setCloudApiFetchTransport(
      async () => responseWithBody(async () => "{}"),
      {
        streamFetch: async (url, init) => {
          opened.push({ url, ...(init?.method ? { method: init.method } : {}) });
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            headers: new Headers({ "content-type": "text/event-stream" }),
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
          } as unknown as Response;
        },
      },
    );
    const transport = new CloudApiRequestTransport();

    expect(transport.isStreamingSupported()).toBe(true);
    const response = await transport.openStream("/askg/session/s1/turn", { method: "POST" });
    expect(response.body).toBeTruthy();
    expect(opened).toEqual([
      { url: `${transport.baseUrl}/askg/session/s1/turn`, method: "POST" },
    ]);
  });

  test("a buffered transport with no stream fetch still refuses to stream", () => {
    setCloudApiFetchTransport(async () => responseWithBody(async () => "{}"));
    expect(new CloudApiRequestTransport().isStreamingSupported()).toBe(false);
  });
});

describe("CloudApiRequestTransport market deadlines", () => {
  afterEach(() => jest.useRealTimers());

  const flush = async () => {
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
  };

  test("a cold market read that takes twelve seconds can finish when the service answers health", async () => {
    jest.useFakeTimers();
    const paths: string[] = [];
    const transport = new CloudApiRequestTransport({ fetchTransport: async (url) => {
      const pathname = new URL(url).pathname;
      paths.push(pathname);
      if (pathname === "/health") return Response.json({ ok: true });
      return new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ prices: [42] })), 12_000));
    } });
    const read = transport.request("/market/history?symbol=LMT").catch((error: unknown) => error);
    jest.advanceTimersByTime(3_000);
    await flush();
    jest.advanceTimersByTime(1_000);
    await flush();
    jest.advanceTimersByTime(8_000);
    expect(await read).toEqual({ prices: [42] });
    // Sent once more at three seconds, beside the first, which is not given up: its answer is the one taken.
    expect(paths).toEqual(["/market/history", "/market/history", "/health"]);
  });

  test("a stalled health check gets a second chance within the same answer deadline", async () => {
    jest.useFakeTimers();
    const probes: AbortSignal[] = [];
    const transport = new CloudApiRequestTransport({ fetchTransport: async (url, init) => {
      if (new URL(url).pathname !== "/health") {
        return new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ deals: [] })), 12_000));
      }
      probes.push(init!.signal!);
      return probes.length === 1 ? new Promise<Response>(() => {}) : Response.json({ ok: true });
    } });
    const read = transport.request("/cloud/ipo/calendar").catch((error: unknown) => error);
    jest.advanceTimersByTime(7_000);
    await flush();
    jest.advanceTimersByTime(5_000);
    expect(await read).toEqual({ deals: [] });
    expect(probes).toHaveLength(2);
    expect(probes[0]?.aborted).toBe(true);
  });

  test("a read that never finishes on a reachable service times out without recording an outage", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const signals = new Map<string, AbortSignal>();
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url, init) => {
      const path = new URL(url).pathname;
      // The check that the service answers at all gets an answer; the reads themselves are slow.
      if (path === "/health") return responseWithBody(async () => "{}");
      signals.set(path, init!.signal!);
      return new Promise<Response>(() => {});
    } });
    const quote = transport.request("/market/quote?symbol=AAPL").catch(error => error);
    const research = transport.request("/market/dividends?symbol=AAPL").catch(error => error);
    jest.advanceTimersByTime(4_000);
    await flush();
    jest.advanceTimersByTime(6_000);
    expect(signals.get("/market/quote")?.aborted).toBe(false);
    jest.advanceTimersByTime(15_000);
    expect(signals.get("/market/quote")?.aborted).toBe(true);
    expect(signals.get("/market/dividends")?.aborted).toBe(false);
    const slowQuote = await quote;
    expect(slowQuote).toBeInstanceOf(OperationTimeoutError);
    expect(slowQuote.message).toBe("Cloud market request timed out after 25000ms");
    expect(isNetworkFailure(slowQuote)).toBe(false);
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
    jest.advanceTimersByTime(20_000);
    expect(signals.get("/market/dividends")?.aborted).toBe(true);
    expect((await research).message).toContain("45000ms");
  });

  // The Hiring list sat on its spinner: its read went out on a connection that
  // had died, the health check answered, and so the read was given a save's
  // two minutes. The API cuts a request off at 30 s itself.
  test("a hiring or app read with nothing back fails at 30 s on a service that answers, into the pane's error", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const signals: AbortSignal[] = [];
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url, init) => {
      if (new URL(url).pathname === "/health") return Response.json({ ok: true });
      signals.push(init!.signal!);
      return new Promise<Response>(() => {});
    } });
    const reads = ["/cloud/jobs?limit=200", "/cloud/jobs/AAPL", "/cloud/hiring?limit=100&offset=0", "/cloud/app-attention/board"];
    const failures = new Map<string, unknown>();
    for (const path of reads) void transport.request(path).catch((error: unknown) => { failures.set(path, error); });
    jest.advanceTimersByTime(4_000);
    await flush();
    jest.advanceTimersByTime(25_999);
    await flush();
    expect(failures.size).toBe(0);
    jest.advanceTimersByTime(1);
    await flush();
    expect([...failures.keys()]).toEqual(reads);
    for (const failure of failures.values()) {
      expect(failure).toBeInstanceOf(OperationTimeoutError);
      expect((failure as Error).message).toBe("Cloud request timed out after 30000ms");
    }
    // Both tries of every read are stopped, and a service that answers is no outage.
    expect(signals).toHaveLength(reads.length * 2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
  });

  // A proxy that accepts and never answers left `quote` and `search` running
  // and printing nothing, or "No quote provider available", long after a
  // refused connection would have said "couldn't reach".
  test("a request nothing answers fails as the data service being unreachable, and the next one does not wait it out again", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const asked: string[] = [];
    const signals = new Map<string, AbortSignal>();
    let saves = false;
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url, init) => {
      const path = new URL(url).pathname;
      asked.push(`${init?.method ?? "GET"} ${path}${init?.keepalive === false ? " on a fresh connection" : ""}`);
      signals.set(path, init!.signal!);
      if (saves && init?.method === "POST") return Response.json({ saved: true });
      return new Promise<Response>(() => {});
    } });
    const quote = transport.request("/market/quote?symbol=AAPL").catch(error => error);
    const research = transport.request("/market/dividends?symbol=AAPL").catch(error => error);
    const search = transport.request("/market/search?q=tenaris").catch(error => error);
    jest.advanceTimersByTime(4_000);
    expect(await search).toBeInstanceOf(DataServiceUnreachableError);
    jest.advanceTimersByTime(3_000);
    await flush();
    jest.advanceTimersByTime(3_000);
    for (const failed of [await quote, await research]) {
      expect(failed).toBeInstanceOf(DataServiceUnreachableError);
      expect(isNetworkFailure(failed)).toBe(true);
    }
    expect(signals.get("/market/quote")?.aborted).toBe(true);
    expect(signals.get("/market/dividends")?.aborted).toBe(true);
    expect(health.unreachableSince("gloom-cloud-http")).not.toBeNull();
    // Each read was sent a second time, on a fresh connection, before it failed.
    expect(asked.filter((line) => line.includes("/market/quote"))).toEqual(["GET /market/quote", "GET /market/quote on a fresh connection"]);
    const checks = asked.filter((line) => line.includes("/health"));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((line) => line === "GET /health on a fresh connection")).toBe(true);

    asked.length = 0;
    await expect(transport.request("/market/financials?symbol=AAPL")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    await expect(transport.request("/cloud/ipo/calendar")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(asked).toEqual([]);
    // A write is still sent: what the reads went through says nothing of whether a save gets through.
    saves = true;
    await expect(transport.request("/activity/research", { method: "POST", body: "{}" })).resolves.toEqual({ saved: true });
    expect(asked).toEqual(["POST /activity/research"]);
    transport.dispose();
  });

  // After an outage nothing asked again for what had failed, and nothing said
  // the app was offline: the transport knew, and kept it to itself.
  test("an outage marks the data service unreachable, and the first answer after it ends it and is heard once", async () => {
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const recovered: string[] = [];
    health.subscribeRecovery((sourceId) => recovered.push(sourceId));
    let online = false;
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async () => {
      if (!online) throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
      return responseWithBody(async () => "{}");
    } });

    await expect(transport.request("/market/quote?symbol=AAPL")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    await expect(transport.request("/market/quote?symbol=MSFT")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(health.unreachableSince("gloom-cloud-http")).not.toBeNull();
    expect(recovered).toEqual([]);

    online = true;
    await transport.request("/market/quote?symbol=AAPL");
    await transport.request("/market/quote?symbol=MSFT");
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
    expect(recovered).toEqual(["gloom-cloud-http"]);
    transport.dispose();
  });

  // A stream that ticked while requests failed (a proxy that let it through)
  // ended the outage at every frame, and the next failed request began it
  // again: the note flickered and the panes reloaded at the tick rate.
  test("the quote stream answering checks the service over HTTP, at most once in two seconds, instead of ending the outage", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const recovered: string[] = [];
    health.subscribeRecovery((sourceId) => recovered.push(sourceId));
    let online = false;
    let checks = 0;
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url) => {
      if (new URL(url).pathname === "/health") checks += 1;
      if (!online) throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
      return responseWithBody(async () => "{}");
    } });
    try {
      await transport.request("/market/quote?symbol=AAPL").catch(() => {});
      for (let frame = 0; frame < 50; frame += 1) transport.noteServiceAnswered();
      await flush();
      expect(checks).toBe(1);
      jest.advanceTimersByTime(1_000);
      transport.noteServiceAnswered();
      await flush();
      expect(checks).toBe(1);
      expect(health.unreachableSince("gloom-cloud-http")).not.toBeNull();
      expect(recovered).toEqual([]);

      online = true;
      jest.advanceTimersByTime(1_000);
      transport.noteServiceAnswered();
      await flush();
      expect(checks).toBe(2);
      expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
      expect(recovered).toEqual(["gloom-cloud-http"]);
    } finally {
      transport.dispose();
    }
  });

  // An ad blocker refuses /telemetry/ in a browser that reaches everything
  // else: each blocked report said the app was offline and reloaded the panes.
  test("background traffic that never gets out says nothing of whether the service answers", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const recovered: string[] = [];
    health.subscribeRecovery((sourceId) => recovered.push(sourceId));
    const asked: string[] = [];
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url) => {
      const path = new URL(url).pathname;
      asked.push(path);
      if (path.startsWith("/telemetry/")) throw new TypeError("Failed to fetch");
      return responseWithBody(async () => "{}");
    } });
    try {
      await expect(transport.request("/telemetry/events", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(DataServiceUnreachableError);
      expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
      jest.advanceTimersByTime(30_000);
      await flush();
      await transport.request("/market/quote?symbol=AAPL");
      expect(asked).toEqual(["/telemetry/events", "/market/quote"]);
      expect(recovered).toEqual([]);
    } finally {
      transport.dispose();
    }
  });

  // A server from before yearly billing answers its status with 404: the Pro
  // tab then shows no yearly row, and Cloud must not read as failing for it.
  test("the yearly billing status a server does not have yet is not a Cloud failure", async () => {
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async () => ({
      ok: false,
      status: 404,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: "Not Found" }),
    }) as Response });
    try {
      await expect(transport.request("/stripe/subscription/yearly", { method: "GET" })).rejects.toBeInstanceOf(ApiRequestError);
      const cloud = health.getSnapshot().sources.find((source) => source.id === "gloom-cloud-http");
      expect(cloud?.status).toBe("idle");
      expect(cloud?.lastError).toBeNull();
      expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
    } finally {
      transport.dispose();
    }
  });

  // A web page offline asked nothing more once its panes had failed, so the
  // outage never ended: nothing was left to get the answer that ends it.
  test("an unreachable service is checked again on its own, backing off, until it answers", async () => {
    jest.useFakeTimers();
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    let online = false;
    const checks: number[] = [];
    const startedAt = Date.now();
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url) => {
      if (new URL(url).pathname === "/health") checks.push(Date.now() - startedAt);
      if (!online) throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
      return responseWithBody(async () => "{}");
    } });
    try {
      await transport.request("/market/quote?symbol=AAPL").catch(() => {});
      for (const step of [2_000, 4_000, 8_000]) {
        jest.advanceTimersByTime(step);
        await flush();
      }
      expect(checks).toEqual([2_000, 6_000, 14_000]);
      expect(health.unreachableSince("gloom-cloud-http")).not.toBeNull();

      // Stopped, the checks start again with the next request that goes unanswered.
      transport.dispose();
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(checks).toHaveLength(3);
      await transport.request("/market/quote?symbol=AAPL").catch(() => {});
      jest.advanceTimersByTime(15_000);
      await flush();
      expect(checks).toHaveLength(4);

      online = true;
      jest.advanceTimersByTime(15_000);
      await flush();
      expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(checks).toHaveLength(5);
    } finally {
      transport.dispose();
    }
  });

  // Some searches take five seconds on a working connection. One that slow
  // made the client take the connection for hung and refuse to send anything
  // for five seconds, so `search insur` exited non-zero.
  test("a slow search on a service that answers is waited for, and the requests after it are sent", async () => {
    jest.useFakeTimers();
    const asked: string[] = [];
    const transport = new CloudApiRequestTransport({ fetchTransport: async (url) => {
      const path = new URL(url).pathname;
      asked.push(path);
      const body = responseWithBody(async () => JSON.stringify([{ symbol: "INSW" }]));
      return path === "/market/search" ? new Promise<Response>((resolve) => setTimeout(() => resolve(body), 4_900)) : body;
    } });
    const search = transport.request("/market/search?q=insur");
    jest.advanceTimersByTime(1_000);
    await flush();
    jest.advanceTimersByTime(3_900);
    expect(await search).toEqual([{ symbol: "INSW" }]);

    expect(await transport.request("/market/quote?symbol=INSW")).toEqual([{ symbol: "INSW" }]);
    // The search is sent once more at two seconds, beside the first, whose answer is taken.
    expect(asked).toEqual(["/market/search", "/health", "/market/search", "/market/quote"]);
  });

  test("injected deadlines also govern research requests", async () => {
    const transport = new CloudApiRequestTransport({ marketRequestTimeoutMs: 10, fetchTransport: async () => new Promise<Response>(() => {}) });
    const error = await transport.request("/market/earnings-calendar?symbols=AAPL").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DataServiceUnreachableError);
    expect(String((error as Error).cause)).toContain("timed out after 10ms");
  });

  test("aborts when response headers never arrive", async () => {
    let signal: AbortSignal | null | undefined;
    const transport = new CloudApiRequestTransport({
      marketRequestTimeoutMs: 10,
      fetchTransport: async (_url, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => {});
      },
    });

    await expect(
      transport.request("/market/quote?symbol=AAPL"),
    ).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(signal?.aborted).toBe(true);
  });

  test("keeps the deadline active while reading the response body", async () => {
    let signal: AbortSignal | null | undefined;
    const transport = new CloudApiRequestTransport({
      marketRequestTimeoutMs: 10,
      fetchTransport: async (_url, init) => {
        signal = init?.signal;
        return responseWithBody(async () => new Promise<string>(() => {}));
      },
    });

    const error = await transport.request("/market/history?symbol=AAPL").catch((caught: unknown) => caught as Error);
    // Reports print the message: it says what timed out, never the service's endpoint, which the debug log keeps.
    expect(error.message).toBe("Cloud market request timed out after 10ms");
    expect(debugLog.getEntries({ source: "cloud-api" }).at(-1)).toMatchObject({ message: "Cloud market request timed out after 10ms", data: { endpoint: "/market/history" } });
    expect(signal?.aborted).toBe(true);
  });

  test("preserves a caller abort instead of replacing it with the market deadline", async () => {
    let fetchCalls = 0;
    const controller = new AbortController();
    controller.abort(new Error("cancelled by caller"));
    const transport = new CloudApiRequestTransport({
      marketRequestTimeoutMs: 100,
      fetchTransport: async () => {
        fetchCalls += 1;
        return responseWithBody(async () => "{}");
      },
    });

    await expect(
      transport.request("/market/quote?symbol=AAPL", {
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled by caller");
    expect(fetchCalls).toBe(0);
  });
});

// A deploy moves traffic to new servers and stops the old ones. The
// requests caught on an old one lost their connection, or got its "going
// away" answer, and the panes that sent them showed an error.
describe("CloudApiRequestTransport reads cut off by a server restart", () => {
  afterEach(() => jest.restoreAllMocks());

  /** Bun's error for a connection that closed under the request. */
  const dropped = () =>
    Object.assign(new Error("The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"), { code: "ECONNRESET" });
  const answer = (status: number, body: string, headers: Record<string, string> = {}) =>
    ({ ok: status < 400, status, headers: new Headers(headers), text: async () => body }) as Response;

  function transportAnswering(...answers: Array<(() => Response) | Record<string, string>>) {
    const asked: string[] = [];
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    // A leading record is the variables the transport reads a proxy from.
    const proxyEnvironment = typeof answers[0] === "object" ? answers.shift() as Record<string, string> : undefined;
    const transport = new CloudApiRequestTransport({
      connectionHealth: health,
      ...(proxyEnvironment ? { proxyEnvironment } : {}),
      fetchTransport: async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        const next = answers.shift() as (() => Response) | undefined;
        if (!next) throw new Error("asked once too often");
        return next();
      },
    });
    return { asked, health, transport };
  }

  test("a read whose connection drops is asked again once, and its answer is not an outage", async () => {
    spyOn(Math, "random").mockReturnValue(0);
    const { asked, health, transport } = transportAnswering(
      () => { throw dropped(); },
      () => answer(200, JSON.stringify({ teams: [] })),
    );
    await expect(transport.request("/teams")).resolves.toEqual({ teams: [] });
    expect(asked).toEqual(["GET /teams", "GET /teams"]);
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
    transport.dispose();
  });

  test("a batch quote read is asked again, and a write is never sent twice", async () => {
    spyOn(Math, "random").mockReturnValue(0);
    const quotes = transportAnswering(
      () => { throw dropped(); },
      () => answer(200, JSON.stringify({ items: [] })),
    );
    await expect(quotes.transport.request("/market/quotes/batch", { method: "POST", body: "{}" })).resolves.toEqual({ items: [] });
    expect(quotes.asked).toEqual(["POST /market/quotes/batch", "POST /market/quotes/batch"]);

    // The first may have reached the server before its connection dropped.
    const write = transportAnswering(() => { throw dropped(); });
    await expect(write.transport.request("/chat/channels/everyone/messages", { method: "POST", body: "{}" })).rejects.toThrow();
    expect(write.asked).toEqual(["POST /chat/channels/everyone/messages"]);
  });

  test("a server going away is asked again, and a 503 that is the service's answer is not", async () => {
    spyOn(Math, "random").mockReturnValue(0);
    const restarting = transportAnswering(
      () => answer(503, "Server shutting down", { "Retry-After": "0", Connection: "close" }),
      () => answer(502, "<html>502 Bad Gateway</html>", { "Content-Type": "text/html" }),
    );
    // Once only: a second failure is the service's state.
    await expect(restarting.transport.request("/theses")).rejects.toMatchObject({ status: 502 });
    expect(restarting.asked).toEqual(["GET /theses", "GET /theses"]);

    const notReady = transportAnswering(() => answer(503, JSON.stringify({ message: "Fund holdings have not been collected yet" })));
    await expect(notReady.transport.request("/cloud/members/ARKK")).rejects.toMatchObject({ status: 503 });
    expect(notReady.asked).toEqual(["GET /cloud/members/ARKK"]);

    // The API's own 502: an upstream it reads failed, which asking again at once does not mend.
    const upstream = transportAnswering(() => answer(502, JSON.stringify({ message: "The feed did not answer" }), { "Content-Type": "application/json" }));
    await expect(upstream.transport.request("/news/rss")).rejects.toMatchObject({ status: 502 });
    expect(upstream.asked).toEqual(["GET /news/rss"]);
  });

  test("a proxy that refuses to reach the service is no answer of the service's: the service is unreachable", async () => {
    spyOn(Math, "random").mockReturnValue(0);
    // The proxy is read from the transport's own variables: setting the process's would send every later fetch in
    // this test run through a proxy that is not there.
    const proxied = { HTTPS_PROXY: "http://127.0.0.1:7392" };
    // What Bun 1.3 hands back when the proxy answers CONNECT with a 502: its own status and body, no JSON. A 502
    // that is not JSON is asked again once, as a server going away is.
    const refusal = () => answer(502, "Bad Gateway", { "Content-Length": "11", Connection: "close" });
    const refused = transportAnswering(proxied, refusal, refusal);
    const error = await refused.transport.request("/market/search?q=galicia").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DataServiceUnreachableError);
    expect(refused.health.unreachableSince("gloom-cloud-http")).not.toBeNull();
    refused.transport.dispose();
    // Through the same proxy, the service's own 502 is its answer.
    const upstream = transportAnswering(proxied, () => answer(502, JSON.stringify({ message: "The feed did not answer" }), { "Content-Type": "application/json" }));
    await expect(upstream.transport.request("/news/rss")).rejects.toMatchObject({ status: 502 });
    // Without a proxy set, a 502 is the service's, as it always was.
    const direct = transportAnswering({}, () => answer(502, "Bad Gateway"), () => answer(502, "Bad Gateway"));
    await expect(direct.transport.request("/theses")).rejects.toBeInstanceOf(ApiRequestError);
  });

  test("a timeout is not asked again, and a caller who gives up during the pause stops it", async () => {
    const timedOut = transportAnswering(() => { throw new DOMException("The operation timed out.", "TimeoutError"); });
    await expect(timedOut.transport.request("/teams")).rejects.toThrow();
    expect(timedOut.asked).toEqual(["GET /teams"]);

    const controller = new AbortController();
    const giveUp = transportAnswering(() => {
      // Inside the pause before asking again, which is at least 100 ms.
      setTimeout(() => controller.abort(new Error("cancelled by caller")), 10);
      throw dropped();
    });
    await expect(giveUp.transport.request("/teams", { signal: controller.signal })).rejects.toThrow("cancelled by caller");
    expect(giveUp.asked).toEqual(["GET /teams"]);
  });
});

// Over a long network route about one request in fifteen got no answer at
// all, while the same read sent again was answered in under half a second.
// Each lost one put "couldn't reach its data service" in a pane, and for five
// seconds after, the requests beside it failed unsent.
describe("CloudApiRequestTransport reads lost on the way", () => {
  afterEach(() => jest.useRealTimers());

  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  const never = () => new Promise<Response>(() => {});
  const refused = () => Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });

  /** Each try is answered by `answer`, given its line and how many times that line was sent before. */
  function transportAnswering(answer: (line: string, earlier: number) => Response | Promise<Response>) {
    const sent: Array<{ line: string; fresh: boolean; signal: AbortSignal }> = [];
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const transport = new CloudApiRequestTransport({ connectionHealth: health, fetchTransport: async (url, init) => {
      const { pathname, search } = new URL(url);
      const line = `${init?.method ?? "GET"} ${pathname}${search}`;
      const earlier = sent.filter((entry) => entry.line === line).length;
      sent.push({ line, fresh: init?.keepalive === false, signal: init!.signal! });
      return answer(line, earlier);
    } });
    const lines = () => sent.map(({ line, fresh }) => `${line}${fresh ? " on a fresh connection" : ""}`);
    return { sent, lines, health, transport };
  }

  test("a read with nothing back is sent again on a fresh connection, and its answer comes with no outage", async () => {
    jest.useFakeTimers();
    const lost = transportAnswering((_line, earlier) => (earlier === 0 ? never() : Response.json({ volume: [1] })));
    const read = lost.transport.request("/cloud/short-volume?symbol=600690").catch((error: unknown) => error);
    await flush();
    jest.advanceTimersByTime(2_999);
    await flush();
    expect(lost.sent).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(await read).toEqual({ volume: [1] });
    expect(lost.lines()).toEqual(["GET /cloud/short-volume?symbol=600690", "GET /cloud/short-volume?symbol=600690 on a fresh connection"]);
    // The lost try is let go once the second is answered.
    expect(lost.sent[0]!.signal.aborted).toBe(true);
    expect(lost.health.unreachableSince("gloom-cloud-http")).toBeNull();

    // A read that could not connect at all is sent again at once.
    const unconnected = transportAnswering((_line, earlier) => {
      if (earlier === 0) throw refused();
      return Response.json({ price: 1 });
    });
    expect(await unconnected.transport.request("/market/quote?symbol=AAPL")).toEqual({ price: 1 });
    expect(unconnected.lines()).toEqual(["GET /market/quote?symbol=AAPL", "GET /market/quote?symbol=AAPL on a fresh connection"]);
    expect(unconnected.health.unreachableSince("gloom-cloud-http")).toBeNull();
  });

  test("a pending profile read keeps its transport when a new one is installed before the retry", async () => {
    jest.useFakeTimers();
    const transport = new CloudApiRequestTransport();
    const originalTransport = jest.fn(async (_url: string, init?: RequestInit) =>
      init?.keepalive === false ? Response.json({ profile: { id: "original" } }) : never());
    const replacementTransport = jest.fn(async () => Response.json({ items: [] }));
    setCloudApiFetchTransport(originalTransport);
    try {
      const profile = transport.request("/account/profile");
      expect(originalTransport).toHaveBeenCalledTimes(1);
      setCloudApiFetchTransport(replacementTransport);
      await transport.request("/layouts");
      jest.advanceTimersByTime(3_000);

      const answer = await profile;
      expect(replacementTransport).toHaveBeenCalledTimes(1);
      expect(originalTransport).toHaveBeenCalledTimes(2);
      expect(answer).toEqual({ profile: { id: "original" } });
    } finally {
      setCloudApiFetchTransport(null);
      transport.dispose();
    }
  });

  test("a read lost on both tries fails alone: the requests beside it and after it, reads and writes, are sent and answered", async () => {
    jest.useFakeTimers();
    const { lines, health, transport } = transportAnswering((line) => (line.includes("symbol=LOST") ? never() : Response.json({ ok: true })));
    const lost = transport.request("/market/quote?symbol=LOST").catch((error: unknown) => error);
    expect(await transport.request("/market/quote?symbol=AAPL")).toEqual({ ok: true });
    jest.advanceTimersByTime(3_000);
    await flush();
    // Past the ten seconds a request waits for any answer.
    jest.advanceTimersByTime(7_500);
    await flush();
    expect(await transport.request("/market/history?symbol=AAPL")).toEqual({ ok: true });
    expect(await transport.request("/sync/snapshot", { method: "PUT", body: "{}" })).toEqual({ ok: true });
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();

    jest.advanceTimersByTime(15_000);
    const failure = await lost;
    expect(failure).toBeInstanceOf(OperationTimeoutError);
    expect(isNetworkFailure(failure)).toBe(false);
    expect(lines().filter((line) => line.includes("LOST"))).toEqual(["GET /market/quote?symbol=LOST", "GET /market/quote?symbol=LOST on a fresh connection"]);
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
    transport.dispose();
  });

  test("a read refused on both tries fails at once as unreachable, and while it is, a refused read is not sent again", async () => {
    const { lines, health, transport } = transportAnswering(() => { throw refused(); });
    await expect(transport.request("/market/quote?symbol=AAPL")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(lines()).toEqual(["GET /market/quote?symbol=AAPL", "GET /market/quote?symbol=AAPL on a fresh connection"]);
    expect(health.unreachableSince("gloom-cloud-http")).not.toBeNull();

    await expect(transport.request("/market/quote?symbol=MSFT")).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(lines().slice(2)).toEqual(["GET /market/quote?symbol=MSFT"]);
    transport.dispose();
  });

  test("a write is sent once, whether it gets no answer or cannot connect", async () => {
    jest.useFakeTimers();
    const hung = transportAnswering(() => never());
    const save = hung.transport.request("/sync/snapshot", { method: "PUT", body: "{}" }).catch((error: unknown) => error);
    for (const step of [3_000, 1_000, 3_000, 3_000]) {
      jest.advanceTimersByTime(step);
      await flush();
    }
    expect(await save).toBeInstanceOf(DataServiceUnreachableError);
    expect(hung.lines().filter((line) => !line.includes("/health"))).toEqual(["PUT /sync/snapshot"]);
    hung.transport.dispose();
    jest.useRealTimers();

    const unconnected = transportAnswering(() => { throw refused(); });
    await expect(unconnected.transport.request("/activity/research", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(DataServiceUnreachableError);
    expect(unconnected.lines()).toEqual(["POST /activity/research"]);
    unconnected.transport.dispose();
  });

  // A kept-open connection can go quiet: the request sent on it gets nothing
  // back, and another taken from the same pool may be as quiet.
  test("the second try goes out on a new connection, not on another kept-open one that went quiet", async () => {
    const quiet = new Set<number>();
    let quieted = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, self) {
        const port = self.requestIP(request)?.port ?? -1;
        if (!quieted) quiet.add(port);
        else if (quiet.has(port)) return new Promise<Response>(() => {});
        // Long enough that the two warming requests need two connections.
        await Bun.sleep(20);
        return Response.json({ port });
      },
    });
    const local = `http://127.0.0.1:${server.port}`;
    try {
      // Two connections kept open by earlier requests, which then go quiet.
      await Promise.all([1, 2].map(async () => (await fetch(`${local}/warm`)).text()));
      expect(quiet.size).toBe(2);
      quieted = true;
      const transport = new CloudApiRequestTransport({
        marketRequestTimeoutMs: 1_000,
        fetchTransport: (url, init) => fetch(`${local}${new URL(url).pathname}${new URL(url).search}`, init),
      });
      const answer = await transport.request<{ port: number }>("/market/quote?symbol=AAPL");
      expect(quiet.has(answer.port)).toBe(false);
      transport.dispose();
    } finally {
      await server.stop(true);
    }
  });
});

// The service answers a filing text read 503 with a Retry-After of 2 to 600 s
// when the SEC turns it away or its line to the SEC stays busy. INS and the
// SEC pane showed each such filing as not read.
describe("CloudApiRequestTransport filing text told to come back", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const FILING = "/cloud/sec/filing/content?cik=80424&accession=0001127602-26-021734&form=4";
  const READ = "GET /cloud/sec/filing/content";
  const busy = (retryAfter: string) => () => ({
    ok: false, status: 503, headers: new Headers({ "Retry-After": retryAfter, "Content-Type": "application/json" }), text: async () => JSON.stringify({ message: "SEC filing text is busy; try again shortly" }),
  }) as Response;
  const text = () => Response.json({ content: "<ownershipDocument/>" });
  const flush = async () => {
    for (let index = 0; index < 50; index += 1) await Promise.resolve();
  };

  function transportAnswering(...answers: Array<() => Response | Promise<Response>>) {
    const asked: string[] = [];
    const health = new ConnectionHealthRegistry();
    registerGloomCloudConnectionSources(health);
    const transport = new CloudApiRequestTransport({
      connectionHealth: health,
      fetchTransport: async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        const next = answers.shift();
        if (!next) throw new Error("asked once too often");
        return next();
      },
    });
    return { asked, health, transport };
  }

  test("is asked once more after the whole wait it was told, up to four seconds, and the wait is no outage", async () => {
    jest.useFakeTimers();
    // The text comes seven seconds after it is asked again: eleven in all, past the ten an unanswered request waits.
    const { asked, health, transport } = transportAnswering(busy("4"), () => new Promise<Response>((resolve) => setTimeout(() => resolve(text()), 7_000)));
    const read = transport.request(FILING).catch((error: unknown) => error);
    await flush();
    jest.advanceTimersByTime(3_999);
    await flush();
    expect(asked).toEqual([READ]);
    jest.advanceTimersByTime(1);
    await flush();
    expect(asked).toEqual([READ, READ]);
    jest.advanceTimersByTime(7_000);
    expect(await read).toEqual({ content: "<ownershipDocument/>" });
    // No check whether the service answers: it had.
    expect(asked).toEqual([READ, READ]);
    expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
  });

  test("a longer wait, or one that is no number of seconds, is not cut short: the read fails as before", async () => {
    for (const retryAfter of ["5", "600", "2.5", "soon", "", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      const { asked, transport } = transportAnswering(busy(retryAfter));
      await expect(transport.request(FILING)).rejects.toMatchObject({ status: 503 });
      expect(asked).toEqual([READ]);
    }
    // Only the filing text: another read's 503 stands as the service's answer.
    const other = transportAnswering(busy("2"));
    await expect(other.transport.request("/cloud/sec/filing/documents?cik=80424")).rejects.toMatchObject({ status: 503 });
    expect(other.asked).toEqual(["GET /cloud/sec/filing/documents"]);
  });

  test("is asked again once in all: a second 503 stands, after a server going away too", async () => {
    jest.useFakeTimers();
    const twice = transportAnswering(busy("2"), busy("2"));
    const read = twice.transport.request(FILING).catch((error: unknown) => error);
    await flush();
    jest.advanceTimersByTime(2_000);
    await flush();
    jest.advanceTimersByTime(10_000);
    expect(await read).toMatchObject({ status: 503, retryAfterMs: 2_000 });
    expect(twice.asked).toEqual([READ, READ]);

    spyOn(Math, "random").mockReturnValue(0);
    const restarted = transportAnswering(busy("0"), busy("3"));
    const after = restarted.transport.request(FILING).catch((error: unknown) => error);
    await flush();
    jest.advanceTimersByTime(100);
    await flush();
    jest.advanceTimersByTime(10_000);
    expect(await after).toMatchObject({ status: 503 });
    expect(restarted.asked).toEqual([READ, READ]);
  });

  test("a caller who gives up during the wait stops it, and nothing is asked after", async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const { asked, transport } = transportAnswering(busy("3"), text);
    const read = transport.request(FILING, { signal: controller.signal }).catch((error: unknown) => error);
    await flush();
    jest.advanceTimersByTime(1_000);
    controller.abort(new Error("INS closed"));
    expect(await read).toMatchObject({ message: "INS closed" });
    jest.advanceTimersByTime(10_000);
    await flush();
    expect(asked).toEqual([READ]);
  });
});

describe("CloudApiRequestTransport shared reads", () => {
  test("identical GETs asked while one is out share it, and one caller giving up leaves it to the others", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const { promise: body, resolve: answer } = Promise.withResolvers<string>();
    const transport = new CloudApiRequestTransport({
      fetchTransport: async (_url, init) => {
        signals.push(init?.signal);
        return responseWithBody(() => body);
      },
    });
    const leaving = new AbortController();
    const first = transport.request<{ price: number }>("/market/quote?symbol=NVDA");
    const second = transport.request<{ price: number }>("/market/quote?symbol=NVDA", { signal: leaving.signal });
    const other = transport.request("/market/quote?symbol=AAPL");
    const posted = transport.request("/market/quote?symbol=NVDA", { method: "POST", body: "{}" });
    leaving.abort(new Error("pane closed"));
    await expect(second).rejects.toThrow("pane closed");
    answer(JSON.stringify({ price: 1 }));
    const [nvda] = await Promise.all([first, other, posted]);
    expect(nvda).toEqual({ price: 1 });
    expect(signals).toHaveLength(3);
    expect(signals[0]?.aborted).toBe(false);
    // Asked again once the answer is in, it goes out again.
    await transport.request("/market/quote?symbol=NVDA");
    expect(signals).toHaveLength(4);
  });

  test("the last caller to give up cancels the request", async () => {
    let signal: AbortSignal | null | undefined;
    const transport = new CloudApiRequestTransport({
      fetchTransport: async (_url, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => {});
      },
    });
    const a = new AbortController();
    const b = new AbortController();
    const first = transport.request("/market/history?symbol=NVDA", { signal: a.signal });
    const second = transport.request("/market/history?symbol=NVDA", { signal: b.signal });
    a.abort(new Error("a left"));
    await expect(first).rejects.toThrow("a left");
    expect(signal?.aborted).toBe(false);
    b.abort(new Error("b left"));
    await expect(second).rejects.toThrow("b left");
    expect(signal?.aborted).toBe(true);
  });

  test("market GETs only share a response with the same redirect policy", async () => {
    for (const policies of [[undefined, "error", "manual"], ["error", undefined, "manual"]] as const) {
      const { promise: ready, resolve: answer } = Promise.withResolvers<void>();
      const calls: Array<RequestRedirect | undefined> = [];
      const transport = new CloudApiRequestTransport({
        fetchTransport: async (_url, init) => {
          calls.push(init?.redirect);
          return responseWithBody(async () => {
            await ready;
            return JSON.stringify({ redirect: init?.redirect ?? "follow" });
          });
        },
      });
      const requested = [...policies, ...policies];
      const pending = requested.map((redirect) => transport.request("/market/quote?symbol=NVDA", { redirect }));
      answer();
      expect(await Promise.all(pending)).toEqual(requested.map((redirect) => ({ redirect: redirect ?? "follow" })));
      expect(calls).toEqual([...policies]);
    }
  });
});

describe("CloudApiRequestTransport shared reads after a change", () => {
  function pendingReads() {
    const bodies: Array<(text: string) => void> = [];
    const asked: string[] = [];
    const transport = new CloudApiRequestTransport({
      fetchTransport: async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        if ((init?.method ?? "GET") !== "GET") return new Response("{}");
        const { promise, resolve } = Promise.withResolvers<string>();
        bodies.push(resolve);
        return responseWithBody(() => promise);
      },
    });
    return { transport, asked, answerAll: () => bodies.forEach((answer) => answer("{}")) };
  }

  test("a GET asked after a write, or during one, goes out again", async () => {
    const { transport, asked, answerAll } = pendingReads();
    const before = transport.request("/market/quote?symbol=NVDA");
    await transport.request("/brokers/alpaca/orders", { method: "POST", body: "{}" });
    const after = transport.request("/market/quote?symbol=NVDA");
    // A batch read sent as a POST changes nothing: the next GET still joins.
    await transport.request("/market/quotes/batch", { method: "POST", body: "{}" });
    const joined = transport.request("/market/quote?symbol=NVDA");
    answerAll();
    await Promise.all([before, after, joined]);
    expect(asked).toEqual(["GET /market/quote", "POST /brokers/alpaca/orders", "GET /market/quote", "POST /market/quotes/batch"]);
  });

  test("market and broker reads are shared, and not when the caller wants a fresh copy", async () => {
    const { transport, asked, answerAll } = pendingReads();
    const reads = [
      transport.request("/market/history?symbol=NVDA"),
      transport.request("/market/history?symbol=NVDA", { cache: "no-cache" }),
      transport.request("/brokers/snaptrade/snapshot"),
      transport.request("/brokers/snaptrade/snapshot"),
      transport.request("/cloud/sec/13f/funds?name=Berkshire"),
      transport.request("/cloud/sec/13f/funds?name=Berkshire"),
    ];
    answerAll();
    await Promise.all(reads);
    expect(asked).toEqual([
      "GET /market/history",
      "GET /market/history",
      "GET /brokers/snaptrade/snapshot",
      "GET /cloud/sec/13f/funds",
      "GET /cloud/sec/13f/funds",
    ]);
  });

  test("a slow broker read is not speculatively hedged after three seconds", async () => {
    jest.useFakeTimers();
    try {
      const paths: string[] = [];
      const transport = new CloudApiRequestTransport({
        fetchTransport: async (url) => {
          const pathname = new URL(url).pathname;
          paths.push(pathname);
          if (pathname === "/health") return Response.json({ ok: true });
          return new Promise<Response>((resolve) =>
            setTimeout(() => resolve(Response.json({ accounts: [], positions: [] })), 6_000),
          );
        },
      });
      const read = transport.request("/brokers/snaptrade/snapshot");
      jest.advanceTimersByTime(3_500);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(paths.filter((pathname) => pathname === "/brokers/snaptrade/snapshot")).toHaveLength(1);
      jest.advanceTimersByTime(3_000);
      expect(await read).toEqual({ accounts: [], positions: [] });
      expect(paths.filter((pathname) => pathname === "/brokers/snaptrade/snapshot")).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a slow intraday futures history read is not speculatively hedged for aliases, dated contracts, or generics", async () => {
    jest.useFakeTimers();
    try {
      const flush = async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      };
      const cases = [
        "/market/history?symbol=ES%3DF&exchange=&interval=5min&startDate=2026-10-16T10:00:00Z&endDate=2026-10-16T14:00:00Z",
        "/market/history?symbol=MGC%3DF&exchange=&interval=1min&rangeKey=1D",
        "/market/history?symbol=CLZ26.NYM&exchange=&interval=1min&startDate=2026-10-16T10:00:00Z&endDate=2026-10-16T14:00:00Z",
        "/market/history?symbol=ESZ26.CME&exchange=CME&interval=15min",
        "/market/history?symbol=MGCZ26.CMX&exchange=&interval=30min",
        "/market/history?symbol=MBTX26.CME&exchange=&interval=1h",
        "/market/history?symbol=CLZ26&exchange=NYMEX&interval=5min",
        "/market/history?symbol=ESZ26%3ACME&exchange=&interval=5min",
        "/market/history?symbol=CL1&exchange=&interval=5min",
      ];
      for (const path of cases) {
        const sent: string[] = [];
        const transport = new CloudApiRequestTransport({
          fetchTransport: async (url) => {
            const pathname = new URL(url).pathname;
            sent.push(pathname);
            if (pathname === "/health") return Response.json({ ok: true });
            return new Promise<Response>((resolve) =>
              setTimeout(() => resolve(Response.json({ status: "success", data: [{ date: "2026-10-16T14:00:00Z", close: 100 }] })), 6_000),
            );
          },
        });
        try {
          const read = transport.request(path);
          jest.advanceTimersByTime(3_500);
          await flush();
          expect(sent.filter((pathname) => pathname === "/market/history"), path).toHaveLength(1);
          jest.advanceTimersByTime(3_000);
          await flush();
          expect(await read, path).toEqual({ status: "success", data: [{ date: "2026-10-16T14:00:00Z", close: 100 }] });
          expect(sent.filter((pathname) => pathname === "/market/history"), path).toHaveLength(1);
        } finally {
          transport.dispose();
        }
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("intraday futures history still retries real dropped connections and server restarts, and honors cancellation and deadlines", async () => {
    const dropped = () =>
      Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
    spyOn(Math, "random").mockReturnValue(0);
    try {
      for (const path of [
        "/market/history?symbol=ES%3DF&exchange=&interval=5min",
        "/market/history?symbol=CLZ26.NYM&exchange=&interval=1min",
      ]) {
        const attempts: Array<{ fresh: boolean }> = [];
        const health = new ConnectionHealthRegistry();
        registerGloomCloudConnectionSources(health);
        const transport = new CloudApiRequestTransport({
          connectionHealth: health,
          fetchTransport: async (_url, init) => {
            attempts.push({ fresh: init?.keepalive === false });
            if (attempts.length === 1) throw dropped();
            return Response.json({ status: "success", data: [{ date: "2026-10-16T14:00:00Z", close: 5900 }] });
          },
        });
        expect(await transport.request(path)).toEqual({
          status: "success",
          data: [{ date: "2026-10-16T14:00:00Z", close: 5900 }],
        });
        expect(attempts, path).toEqual([{ fresh: false }, { fresh: true }]);
        expect(health.unreachableSince("gloom-cloud-http")).toBeNull();
        transport.dispose();
      }

      // Server restart 503 with Retry-After: 0 still retries once on a fresh connection.
      const restartAttempts: Array<{ fresh: boolean }> = [];
      const restartTransport = new CloudApiRequestTransport({
        fetchTransport: async (_url, init) => {
          restartAttempts.push({ fresh: init?.keepalive === false });
          if (restartAttempts.length === 1) {
            return {
              ok: false,
              status: 503,
              headers: new Headers({ "Retry-After": "0", Connection: "close" }),
              text: async () => "Server shutting down",
            } as Response;
          }
          return Response.json({ status: "success", data: [] });
        },
      });
      await expect(restartTransport.request("/market/history?symbol=CLZ26.NYM&exchange=NYM&interval=5min"))
        .resolves.toEqual({ status: "success", data: [] });
      expect(restartAttempts).toEqual([{ fresh: false }, { fresh: true }]);
      restartTransport.dispose();
    } finally {
      jest.restoreAllMocks();
    }

    // Caller cancellation aborts the single attempt immediately without retrying.
    jest.useFakeTimers();
    try {
      const flush = async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      };
      const controller = new AbortController();
      const signals: AbortSignal[] = [];
      const cancelTransport = new CloudApiRequestTransport({
        fetchTransport: async (url, init) => {
          if (new URL(url).pathname === "/market/history") signals.push(init!.signal!);
          return new Promise<Response>(() => {});
        },
      });
      const cancelled = cancelTransport.request("/market/history?symbol=ES%3DF&interval=5min", { signal: controller.signal })
        .catch((error: unknown) => error);
      jest.advanceTimersByTime(5_000);
      await flush();
      expect(signals).toHaveLength(1);
      controller.abort(new Error("chart closed"));
      expect(await cancelled).toMatchObject({ message: "chart closed" });
      expect(signals[0]?.aborted).toBe(true);
      cancelTransport.dispose();

      // Reachable service still enforces the 25s market read deadline without hedging.
      const hungSignals: AbortSignal[] = [];
      const deadlineTransport = new CloudApiRequestTransport({
        fetchTransport: async (url, init) => {
          if (new URL(url).pathname === "/health") return Response.json({ ok: true });
          hungSignals.push(init!.signal!);
          return new Promise<Response>(() => {});
        },
      });
      const timedOut = deadlineTransport.request("/market/history?symbol=CLZ26.NYM&interval=5min")
        .catch((error: unknown) => error);
      jest.advanceTimersByTime(4_000);
      await flush();
      jest.advanceTimersByTime(20_999);
      await flush();
      expect(hungSignals).toHaveLength(1);
      expect(hungSignals[0]?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      const timeoutError = await timedOut;
      expect(timeoutError).toBeInstanceOf(OperationTimeoutError);
      expect((timeoutError as Error).message).toBe("Cloud market request timed out after 25000ms");
      expect(hungSignals[0]?.aborted).toBe(true);
      deadlineTransport.dispose();

      // Unreachable service still enforces the 10s answer deadline without hedging.
      const unreachableSignals: AbortSignal[] = [];
      const unreachableTransport = new CloudApiRequestTransport({
        fetchTransport: async (url, init) => {
          if (new URL(url).pathname === "/market/history") unreachableSignals.push(init!.signal!);
          return new Promise<Response>(() => {});
        },
      });
      const unreachable = unreachableTransport.request("/market/history?symbol=ES%3DF&interval=5min")
        .catch((error: unknown) => error);
      jest.advanceTimersByTime(10_000);
      await flush();
      expect(await unreachable).toBeInstanceOf(DataServiceUnreachableError);
      expect(unreachableSignals).toHaveLength(1);
      expect(unreachableSignals[0]?.aborted).toBe(true);
      unreachableTransport.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("unaffected reads still speculatively hedge after three seconds", async () => {
    jest.useFakeTimers();
    try {
      const flush = async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      };
      const hedgedCases = [
        "/market/history?symbol=AAPL&exchange=NASDAQ&interval=5min",
        "/market/history?symbol=ES&exchange=NYSE&interval=5min",
        "/market/history?symbol=PL8&exchange=ASX&interval=5min",
        "/market/history?symbol=DX-Y.NYB&exchange=NYB&interval=5min",
        "/market/history?symbol=ES%3DF&exchange=&interval=1day",
        "/market/history?symbol=CLZ26.NYM&exchange=&interval=1day",
        "/market/quote?symbol=ES%3DF&exchange=CME",
      ];
      for (const path of hedgedCases) {
        const attempts: Array<{ fresh: boolean }> = [];
        const transport = new CloudApiRequestTransport({
          fetchTransport: async (url, init) => {
            const pathname = new URL(url).pathname;
            if (pathname === "/health") return Response.json({ ok: true });
            attempts.push({ fresh: init?.keepalive === false });
            if (attempts.length === 1) return new Promise<Response>(() => {});
            return Response.json({ status: "success", data: [] });
          },
        });
        try {
          const read = transport.request(path);
          jest.advanceTimersByTime(3_000);
          await flush();
          expect(await read, path).toEqual({ status: "success", data: [] });
          expect(attempts, path).toEqual([{ fresh: false }, { fresh: true }]);
        } finally {
          transport.dispose();
        }
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("a GET asked after signing in or out, or after the session changes, goes out again", async () => {
    const { transport, asked, answerAll } = pendingReads();
    transport.setCookieSessionMode(true);
    const signedOut = transport.request("/market/quote?symbol=NVDA");
    await transport.request("/auth/sign-in/email", { method: "POST", body: "{}" });
    const signedIn = transport.request("/market/quote?symbol=NVDA");
    transport.forgetSharedReads();
    const otherAccount = transport.request("/market/quote?symbol=NVDA");
    answerAll();
    await Promise.all([signedOut, signedIn, otherAccount]);
    expect(asked.filter((line) => line.startsWith("GET"))).toHaveLength(3);
  });

  test("a repeatable read does not send a hedged resend after the request auth scope changes", async () => {
    jest.useFakeTimers();
    try {
      let scope = "cookie|ready|user-a";
      const attempts: Array<{ fresh: boolean; scope: string }> = [];
      const firstResponse = Promise.withResolvers<Response>();
      const transport = new CloudApiRequestTransport({
        getRequestAuthScope: () => scope,
        fetchTransport: async (url, init) => {
          const { pathname } = new URL(url);
          if (pathname === "/health") return Response.json({ ok: true });
          attempts.push({ fresh: init?.keepalive === false, scope });
          return firstResponse.promise;
        },
      });
      try {
        const read = transport.request<{ owner: string }>("/market/quote?symbol=NVDA");
        expect(attempts).toEqual([{ fresh: false, scope: "cookie|ready|user-a" }]);
        scope = "cookie|ready|user-b";
        jest.advanceTimersByTime(3_000);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        expect(attempts).toEqual([{ fresh: false, scope: "cookie|ready|user-a" }]);
        firstResponse.resolve(Response.json({ owner: "user-a" }));
        expect(await read).toEqual({ owner: "user-a" });
      } finally {
        transport.dispose();
      }
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("putWithRevision", () => {
  class ItemConflictError extends RevisionConflictError<{ revision: number }> {}
  const refuse = async (_path: string, init?: RequestInit): Promise<never> => {
    expect(init?.headers).toEqual({ "if-match": "3" });
    throw new ApiRequestError("Edited since you opened it.", 412);
  };

  test("a 412 throws the caller's conflict with what the server holds now", async () => {
    const conflict = await putWithRevision(refuse, "/items/1", { value: 1 }, {
      expected: 3,
      loadCurrent: async () => ({ revision: 5 }),
      conflict: ItemConflictError,
    }).catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(ItemConflictError);
    expect(conflict).toMatchObject({ message: "Edited since you opened it.", current: { revision: 5 }, currentRevision: 5 });
  });

  test("an unreadable current version still reports the next revision", async () => {
    const conflict = await putWithRevision(refuse, "/items/1", { value: 1 }, {
      expected: 3,
      loadCurrent: async () => { throw new Error("offline"); },
      conflict: ItemConflictError,
    }).catch((error: unknown) => error);
    expect(conflict).toMatchObject({ current: null, currentRevision: 4 });
  });
});

describe("CloudApiRequestTransport errors", () => {
  test("a failure carries the body's error code next to its message", async () => {
    const answer = (status: number, body: string) => new CloudApiRequestTransport({
      fetchTransport: async () => ({ ok: false, status, headers: new Headers(), text: async () => body }) as Response,
    });

    const unsupported = await answer(422, JSON.stringify({ error: "unsupported", message: "Robinhood does not support this in Gloom." }))
      .request("/brokers/robinhood/orders")
      .catch((error: unknown) => error);
    expect(unsupported).toBeInstanceOf(ApiRequestError);
    expect(unsupported).toMatchObject({ status: 422, code: "unsupported" });

    const toolError = await answer(422, JSON.stringify({ error: "tool_error", message: "IBKR could not complete the request." }))
      .request("/brokers/ibkr/orders")
      .catch((error: unknown) => error);
    expect(toolError).toMatchObject({ status: 422, code: "tool_error" });

    const plain = await answer(502, "Bad gateway").request("/brokers/ibkr/orders").catch((error: unknown) => error);
    expect(plain).toMatchObject({ status: 502, code: undefined });
  });
});
