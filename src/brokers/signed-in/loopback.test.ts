import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { apiClient } from "../../api-client";
import { ApiRequestError } from "../../api-client/errors";
import { listSignedInBrokers, type SignedInBroker } from "./client";
import {
  parseSignInAddress,
  readSignInAnswer,
  startLoopbackListener,
  type BrokerLoopbackHost,
  type BrokerLoopbackListener,
  type BrokerSignInAnswer,
} from "./loopback";
import { BrokerSignInController, type BrokerSignInIo, type BrokerSignInSnapshot } from "./sign-in";

const STATE = "state-from-cloud";
const CONNECT_URL = "https://gloom.sh/connect/ticket-1";

describe("the broker's answer", () => {
  test("is one state with a code or an error, and nothing else the broker adds", () => {
    expect(readSignInAnswer(new URLSearchParams(`code=c1&state=${STATE}&iss=https%3A%2F%2Frobinhood.com`)))
      .toEqual({ state: STATE, code: "c1" });
    expect(readSignInAnswer(new URLSearchParams(`error=access_denied&error_description=no&state=${STATE}`)))
      .toEqual({ state: STATE, error: "access_denied" });
    for (const query of [
      "code=c1",
      `code=c1&error=access_denied&state=${STATE}`,
      `code=c1&state=${STATE}&state=other`,
      `code=c1&code=c2&state=${STATE}`,
      `code=&state=${STATE}`,
      `error=%3Cscript%3E&state=${STATE}`,
      `state=${STATE}`,
      `code=${"x".repeat(2049)}&state=${STATE}`,
    ]) {
      expect(readSignInAnswer(new URLSearchParams(query))).toBeNull();
    }
  });

  test("pasted, it is read from the whole address or its query, for this sign-in only", () => {
    const answer = { ok: true, answer: { state: STATE, code: "c1" } };
    expect(parseSignInAddress(`  http://localhost:53682/callback?code=c1&state=${STATE}&iss=x \n`, STATE)).toEqual(answer);
    expect(parseSignInAddress(`<http://localhost:53682/callback/?code=c1&state=${STATE}>`, STATE)).toEqual(answer);
    expect(parseSignInAddress(`?code=c1&state=${STATE}`, STATE)).toEqual(answer);
    expect(parseSignInAddress(`code=c1&state=${STATE}`, STATE)).toEqual(answer);
    expect(parseSignInAddress(`http://localhost:53682/callback?code=c1&state=an-older-link`, STATE))
      .toEqual({ ok: false, reason: "other-sign-in" });
    for (const text of ["", "c1", "http://localhost:53682/callback", "https://robinhood.com/oauth/error", "not a url at all ?x"]) {
      expect(parseSignInAddress(text, STATE)).toEqual({ ok: false, reason: "unreadable" });
    }
  });
});

describe("the listener on this device", () => {
  const open: BrokerLoopbackListener[] = [];
  afterEach(() => {
    for (const listener of open.splice(0)) listener.close();
  });

  function listen(): { listener: BrokerLoopbackListener; hosts: string[] } {
    const hosts: string[] = [];
    const listener = startLoopbackListener((options) => {
      const server = Bun.serve(options);
      hosts.push(options.hostname);
      return server;
    });
    open.push(listener);
    return { listener, hosts };
  }

  const redirect = (port: number, query: string, host = "127.0.0.1") =>
    fetch(`http://${host === "::1" ? "[::1]" : host}:${port}/callback?${query}`, { redirect: "manual" });

  test("takes this sign-in's answer once, holds the browser while Gloom finishes, then sends it to the connect page", async () => {
    const { listener } = listen();
    expect(await listener.take(STATE, 0)).toBeNull();
    const browser = redirect(listener.port, `code=c1&state=${STATE}&iss=x`);
    expect(await listener.take(STATE, 2_000)).toEqual({ state: STATE, code: "c1" });
    listener.release(CONNECT_URL);
    const response = await browser;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(CONNECT_URL);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    // Taken: the same answer again, or another, changes nothing.
    expect((await redirect(listener.port, `code=c2&state=${STATE}`)).status).toBe(409);
    expect(await listener.take(STATE, 0)).toBeNull();
  });

  test("refuses another sign-in's answer and anything that is not an answer, and keeps waiting", async () => {
    const { listener, hosts } = listen();
    expect(await listener.take(STATE, 0)).toBeNull();
    expect((await redirect(listener.port, "code=c1&state=an-older-link")).status).toBe(400);
    const favicon = await fetch(`http://127.0.0.1:${listener.port}/favicon.ico`);
    expect(favicon.status).toBe(404);
    expect((await redirect(listener.port, `code=c1&error=x&state=${STATE}`)).status).toBe(400);
    expect(await listener.take(STATE, 20)).toBeNull();
    // `localhost` may resolve to either loopback address, so both answer.
    expect(hosts[0]).toBe("127.0.0.1");
    if (hosts.includes("::1")) {
      expect((await redirect(listener.port, "code=c1&state=an-older-link", "::1")).status).toBe(400);
    }
    const browser = redirect(listener.port, `error=access_denied&state=${STATE}`);
    expect(await listener.take(STATE, 2_000)).toEqual({ state: STATE, error: "access_denied" });
    listener.release(null);
    expect((await browser).status).toBe(200);
  });

  test("refuses every answer until Gloom names the state it waits for, this sign-in's own too", async () => {
    const { listener } = listen();
    expect((await redirect(listener.port, "code=c1&state=an-older-link")).status).toBe(400);
    expect((await redirect(listener.port, `code=c1&state=${STATE}`)).status).toBe(400);
    expect(await listener.take(STATE, 0)).toBeNull();
    const browser = redirect(listener.port, `code=c2&state=${STATE}`);
    expect(await listener.take(STATE, 2_000)).toEqual({ state: STATE, code: "c2" });
    listener.release(null);
    expect((await browser).status).toBe(200);
  });

  /** A `serve` whose `::1` side fails as `ipv6Error` says on each try; every server it made, stopped or not. */
  function fakeServe(ipv6Error: (attempt: number) => Error | null) {
    const made: Array<{ hostname: string; port: number; stopped: boolean }> = [];
    let ipv6Tries = 0;
    const serve: Parameters<typeof startLoopbackListener>[0] = (options) => {
      if (options.hostname === "::1") {
        ipv6Tries += 1;
        const error = ipv6Error(ipv6Tries);
        if (error) throw error;
      }
      const server = { hostname: options.hostname, port: options.port || 50_000 + made.length, stopped: false };
      made.push(server);
      return { port: server.port, stop: () => { server.stopped = true; } };
    };
    return { serve, made };
  }
  const failure = (code: string) => Object.assign(new Error(`Failed to start server (${code})`), { code });

  test("a port whose ::1 side another program holds is never kept: it tries another, then gives up", () => {
    const busyOnce = fakeServe((attempt) => (attempt === 1 ? failure("EADDRINUSE") : null));
    const listener = startLoopbackListener(busyOnce.serve);
    open.push(listener);
    expect(listener.port).toBe(50_001);
    expect(busyOnce.made).toEqual([
      { hostname: "127.0.0.1", port: 50_000, stopped: true },
      { hostname: "127.0.0.1", port: 50_001, stopped: false },
      { hostname: "::1", port: 50_001, stopped: false },
    ]);

    const busy = fakeServe(() => failure("EADDRINUSE"));
    expect(() => startLoopbackListener(busy.serve)).toThrow("No port was free on both loopback addresses after 5 tries.");
    expect(busy.made).toHaveLength(5);
    expect(busy.made.every((server) => server.hostname === "127.0.0.1" && server.stopped)).toBe(true);
  });

  test("a machine without an IPv6 loopback listens on 127.0.0.1 alone", () => {
    const noIpv6 = fakeServe(() => failure("EADDRNOTAVAIL"));
    const listener = startLoopbackListener(noIpv6.serve);
    open.push(listener);
    expect(noIpv6.made).toEqual([{ hostname: "127.0.0.1", port: 50_000, stopped: false }]);
  });

  test("closing tells a waiting browser to go back to Gloom", async () => {
    const { listener } = listen();
    await listener.take(STATE, 0);
    const browser = redirect(listener.port, `code=c1&state=${STATE}`);
    await Bun.sleep(20);
    listener.close();
    const response = await browser;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Gloom");
  });
});

describe("listing the brokers", () => {
  test("asks Cloud for brokers that come back to the device only where this app can listen for them", async () => {
    const request = spyOn(apiClient, "brokerRequest").mockResolvedValue({ connectors: [] });
    try {
      await listSignedInBrokers(fakeHost().host);
      await listSignedInBrokers(null);
      expect(request.mock.calls.map((call) => call.slice(0, 2))).toEqual([["connectors", "?loopback=1"], ["connectors", ""]]);
    } finally {
      request.mockRestore();
    }
  });
});

const ROBINHOOD: SignedInBroker = {
  id: "robinhood",
  name: "Robinhood",
  capabilities: { history: false, executions: false, orders: false, singleConnection: false },
  loopback: true,
};

/** A host whose listener hands out `answers` one take at a time, recording what the flow did with it. */
function fakeHost(answers: Array<BrokerSignInAnswer | null> = []) {
  const calls: string[] = [];
  const host: BrokerLoopbackHost = {
    async listen() {
      calls.push("listen");
      return { id: "l1", port: 53682 };
    },
    async take(_id, state) {
      calls.push(`take ${state}`);
      await Bun.sleep(1);
      return answers.shift() ?? null;
    },
    async release(_id, url) {
      calls.push(`release ${url}`);
    },
    async close() {
      calls.push("close");
    },
  };
  return { host, calls };
}

function controller(io: Partial<BrokerSignInIo>) {
  const started: unknown[][] = [];
  const completed: BrokerSignInAnswer[] = [];
  const instance = new BrokerSignInController(ROBINHOOD, false, {
    async start(...args) {
      started.push(args);
      return { connectUrl: CONNECT_URL, expiresAt: new Date(Date.now() + 60_000).toISOString(), state: STATE };
    },
    async fetchConnection() {
      return { status: "not_connected", connectedAt: null };
    },
    async complete(_broker, answer) {
      completed.push(answer);
      return { status: "connected", connectedAt: "2026-12-01T12:00:00.000Z" };
    },
    now: () => Date.now(),
    delay: () => Bun.sleep(1),
    ...io,
  });
  return { instance, started, completed };
}

function phase(instance: BrokerSignInController, wanted: BrokerSignInSnapshot["phase"]): Promise<BrokerSignInSnapshot> {
  const now = instance.getSnapshot();
  if (now.phase === wanted) return Promise.resolve(now);
  return new Promise((resolve) => {
    const unsubscribe = instance.subscribe((snapshot) => {
      if (snapshot.phase !== wanted) return;
      unsubscribe();
      resolve(snapshot);
    });
  });
}

describe("connecting a broker that comes back to this device", () => {
  test("listens first, gives Cloud the port, and hands it the answer for that state", async () => {
    const { host, calls } = fakeHost([null, { state: STATE, code: "c1" }]);
    const { instance, started, completed } = controller({ loopback: () => host });
    instance.start();
    expect((await phase(instance, "waiting")).paste).toBe(true);
    await phase(instance, "connected");
    await Bun.sleep(5);
    expect(started).toEqual([["robinhood", false, 53682]]);
    expect(completed).toEqual([{ state: STATE, code: "c1" }]);
    expect(calls).toEqual(["listen", `take ${STATE}`, `take ${STATE}`, `release ${CONNECT_URL}`, "close"]);
  });

  test("takes a pasted address for this sign-in, and says so when it is not one", async () => {
    const { host } = fakeHost();
    const { instance, completed } = controller({ loopback: () => host });
    instance.start();
    await phase(instance, "waiting");
    instance.submitAddress("http://localhost:53682/callback?code=c1&state=an-older-link");
    expect(instance.getSnapshot()).toMatchObject({ phase: "waiting", error: "That address is from another sign-in. Use the newest link." });
    instance.submitAddress("https://robinhood.com/oauth/error");
    expect(instance.getSnapshot().error).toBe("That is not the address the browser ended on.");
    instance.submitAddress(`http://localhost:53682/callback?code=pasted&state=${STATE}`);
    await phase(instance, "connected");
    expect(completed).toEqual([{ state: STATE, code: "pasted" }]);
    instance.cancel();
  });

  test("ends on Cloud's refusal, sending the browser on and closing the listener", async () => {
    const { host, calls } = fakeHost([{ state: STATE, error: "access_denied" }]);
    const { instance } = controller({
      loopback: () => host,
      complete: async () => {
        throw new ApiRequestError("The Robinhood sign-in was cancelled.", 400, undefined, "sign_in_refused");
      },
    });
    instance.start();
    const ended = await phase(instance, "error");
    expect(ended.error).toBe("The Robinhood sign-in was cancelled. Press r to start again.");
    expect(ended.paste).toBe(false);
    await Bun.sleep(5);
    expect(calls.slice(-2)).toEqual([`release ${CONNECT_URL}`, "close"]);
  });

  test("a reply that never came is sent again, and a sign-in it went through counts as connected", async () => {
    const { host } = fakeHost([{ state: STATE, code: "c1" }]);
    let tries = 0;
    let reads = 0;
    const { instance } = controller({
      loopback: () => host,
      async fetchConnection() {
        reads += 1;
        return reads === 1
          ? { status: "not_connected", connectedAt: null }
          : { status: "connected", connectedAt: "2026-12-01T12:00:00.000Z" };
      },
      complete: async () => {
        tries += 1;
        if (tries === 1) throw new TypeError("fetch failed");
        throw new ApiRequestError("This link expired.", 410, undefined, "authorization_expired");
      },
    });
    instance.start();
    await phase(instance, "connected");
    expect(tries).toBe(2);
  });

  test("an app that cannot listen says so instead of waiting", async () => {
    const { instance, started } = controller({ loopback: () => null });
    instance.start();
    expect((await phase(instance, "error")).error).toBe("Robinhood cannot be connected from this app.");
    expect(started).toEqual([]);
  });
});
