import { afterEach, describe, expect, test } from "bun:test";
import type { CrashReportsPayload } from "../api-client";
import { describeBrowserClient, whenPageInUse } from "./crash-reports-dom";
import {
  crashReportsEnabled,
  flushCrashReports,
  installCrashReporter,
  reportCrash,
  resetCrashReporterForTests,
  spoolPendingCrashReports,
  stripHomeDir,
  type CrashReporterHost,
  type SpooledCrashReport,
} from "./crash-reports";

function fakeHost(overrides: Partial<CrashReporterHost> = {}) {
  const sent: CrashReportsPayload[] = [];
  const host: CrashReporterHost = {
    surface: "terminal",
    os: "linux 6.1 x64",
    homeDir: "/home/user",
    isEnabled: () => true,
    getInstallId: () => "0f1e2d3c-4b5a-4968-8776-655443322110",
    send: async (payload) => {
      sent.push(payload);
    },
    ...overrides,
  };
  return { host, sent };
}

function errorAt(message: string, frame: string): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at ${frame}\n    at run (/home/user/app.ts:2:2)`;
  return error;
}

afterEach(() => {
  resetCrashReporterForTests();
});

describe("crashReportsEnabled", () => {
  test("on unless the config or the environment says otherwise", () => {
    expect(crashReportsEnabled(null)).toBe(true);
    expect(crashReportsEnabled({ telemetry: {} })).toBe(true);
    expect(crashReportsEnabled({ telemetry: { crashReports: false } })).toBe(false);
    expect(crashReportsEnabled({}, { GLOOMBERB_NO_TELEMETRY: "1" })).toBe(false);
    expect(crashReportsEnabled({}, { DO_NOT_TRACK: "1" })).toBe(false);
    expect(crashReportsEnabled({}, { DO_NOT_TRACK: "0", GLOOMBERB_NO_TELEMETRY: "" })).toBe(true);
  });
});

describe("describeBrowserClient", () => {
  test("extracts fixed browser and OS families in user agents with overlapping tokens", () => {
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/131.0" }))
      .toEqual({ browser: "Edge 131", os: "Windows", automation: "not-detected" });
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) FxiOS/129.0 Safari/605.1.15" }))
      .toEqual({ browser: "Firefox 129", os: "iOS", automation: "not-detected" });
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" }))
      .toEqual({ browser: "Chrome 131", os: "Android", automation: "not-detected" });
  });

  test("distinguishes positive automation signals from a missing signal", () => {
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (Windows NT 10.0) HeadlessChrome/131.0 Safari/537.36" }))
      .toEqual({ browser: "Chrome 131", os: "Windows", automation: "headless-ua" });
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0", webdriver: true }))
      .toEqual({ browser: "Firefox 130", os: "Linux", automation: "webdriver" });
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1)" }))
      .toEqual({ browser: "unknown", os: "unknown", automation: "crawler-ua" });
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ShapBot/0.1.0" }).automation)
      .toBe("crawler-ua");
    expect(describeBrowserClient({ userAgent: "Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.1; Trident/6.0)" }).automation)
      .toBe("not-detected");
    expect(describeBrowserClient({ userAgent: "unrecognized local client" }))
      .toEqual({ browser: "unknown", os: "unknown", automation: "not-detected" });
  });
});

describe("whenPageInUse", () => {
  function fakePage(visibilityState: "visible" | "hidden", hasBeenActive = false) {
    const document = Object.assign(new EventTarget(), { visibilityState });
    const page = Object.assign(new EventTarget(), { document, navigator: { userActivation: { hasBeenActive } } });
    const setVisibility = (state: "visible" | "hidden") => {
      document.visibilityState = state;
      document.dispatchEvent(new Event("visibilitychange"));
    };
    return { page: page as unknown as Window, setVisibility };
  }
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("answers once, at the first input or after the page has stayed in view", async () => {
    const uses: string[] = [];
    const typed = fakePage("visible");
    whenPageInUse((use) => uses.push(use), typed.page, 20);
    typed.page.dispatchEvent(new Event("keydown"));
    typed.page.dispatchEvent(new Event("pointerdown"));
    await tick(40);
    expect(uses).toEqual(["input"]);

    const read = fakePage("visible");
    whenPageInUse((use) => uses.push(use), read.page, 20);
    await tick(40);
    expect(uses).toEqual(["input", "visible"]);

    whenPageInUse((use) => uses.push(use), fakePage("hidden", true).page, 20);
    expect(uses).toEqual(["input", "visible", "input"]);
  });

  test("a page left in the background or closed in time never answers", async () => {
    const uses: string[] = [];
    const background = fakePage("hidden");
    whenPageInUse((use) => uses.push(use), background.page, 20);
    await tick(40);
    background.setVisibility("visible");
    await tick(10);
    background.setVisibility("hidden");
    await tick(40);

    const closed = fakePage("visible");
    const stop = whenPageInUse((use) => uses.push(use), closed.page, 20);
    stop();
    closed.page.dispatchEvent(new Event("pointerdown"));
    await tick(40);
    expect(uses).toEqual([]);
  });
});

describe("stripHomeDir", () => {
  test("replaces the home directory in every form a stack can carry it", () => {
    expect(stripHomeDir("at run (/home/user/.gloomberb/plugins/x/index.ts:1:1)", "/home/user"))
      .toBe("at run (~/.gloomberb/plugins/x/index.ts:1:1)");
    expect(stripHomeDir("file:///home/user/app.ts", "/home/user")).toBe("file://~/app.ts");
    expect(stripHomeDir("C:\\Users\\John Doe\\x.js and file:///C:/Users/John%20Doe/x.js", "C:\\Users\\John Doe"))
      .toBe("~\\x.js and file:///~/x.js");
    expect(stripHomeDir("/home/user/x", null)).toBe("/home/user/x");
  });
});

describe("reportCrash", () => {
  test("strips the home directory, clips, and sends the surface and version", async () => {
    const { host, sent } = fakeHost();
    installCrashReporter(host);
    reportCrash(errorAt(`bad ${"x".repeat(3000)} in /home/user/secret.json`, "boom (/home/user/a.ts:1:1)"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent).toHaveLength(1);
    const [payload] = sent;
    expect(payload).toMatchObject({
      installId: "0f1e2d3c-4b5a-4968-8776-655443322110",
      surface: "terminal",
      os: "linux 6.1 x64",
    });
    expect(payload!.appVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(payload!.errors).toHaveLength(1);
    const [error] = payload!.errors;
    expect(error!.kind).toBe("uncaught");
    expect(error!.type).toBe("Error");
    expect(error!.message).toHaveLength(2000);
    expect(error!.message).not.toContain("/home/user");
    expect(error!.stack).toContain("boom (~/a.ts:1:1)");
    expect(error!.stack).not.toContain("/home/user");
  });

  // A failed request's error quotes its URL, and some data services take the key in the query.
  test("credentials an error quotes are scrubbed from its message and stack, as feedback scrubs them", async () => {
    const { host, sent } = fakeHost();
    installCrashReporter(host);
    const key = "q8Zr2vK1x0Lp9sT4";
    const error = new Error(`GET https://api.example.com/v1/quote?symbol=AAPL&apikey=${key} failed: 401`);
    error.stack = `Error: request failed with Authorization: Bearer ${key}\n    at load (file:///home/user/app.ts:4:2)`;
    reportCrash(error, { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });

    const [sentError] = sent[0]!.errors;
    expect(sentError!.message).toBe("GET https://api.example.com/v1/quote?symbol=AAPL&apikey=[redacted] failed: 401");
    expect(sentError!.stack).toContain("at load (file://~/app.ts:4:2)");
    expect(JSON.stringify(sent)).not.toContain(key);
  });

  // A plugin load failure carries the state of the plugin's files in
  // `detail`, which can quote a second error with its Windows path.
  test("a plugin's detail is sent in the message, without the home folder", async () => {
    const { host, sent } = fakeHost({ homeDir: "C:\\Users\\bob", os: "win32 10.0.26200 x64" });
    installCrashReporter(host);
    const from = "C:\\Users\\bob\\.gloomberb\\plugins\\gloom-ibkr-gateway\\plugin.tsx";
    reportCrash(new Error(`Cannot find module 'gloom-ibkr/gateway-bridge' from '${from}'`), {
      kind: "plugin",
      plugin: "gloom-ibkr-gateway",
      detail: `retry=failed retry-error=Cannot find module 'gloom-ibkr/x' from '${from}' quoted=${JSON.stringify(from)}`,
    });
    await flushCrashReports({ timeoutMs: 500 });

    const message = sent[0]!.errors[0]!.message;
    expect(message).toBe(
      "Cannot find module 'gloom-ibkr/gateway-bridge' from '~\\.gloomberb\\plugins\\gloom-ibkr-gateway\\plugin.tsx'"
        + " [retry=failed retry-error=Cannot find module 'gloom-ibkr/x' from '~\\.gloomberb\\plugins\\gloom-ibkr-gateway\\plugin.tsx'"
        + " quoted=\"~\\\\.gloomberb\\\\plugins\\\\gloom-ibkr-gateway\\\\plugin.tsx\"]",
    );
    expect(message.toLowerCase()).not.toContain("bob");
  });

  test("the same error is sent once per session, a different frame is another error", async () => {
    const { host, sent } = fakeHost();
    installCrashReporter(host);
    reportCrash(errorAt("boom", "a (/x.ts:1:1)"), { kind: "uncaught" });
    reportCrash(errorAt("boom", "a (/x.ts:1:1)"), { kind: "unhandled-rejection" });
    reportCrash(errorAt("boom", "b (/y.ts:1:1)"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent.flatMap((payload) => payload.errors.map((error) => error.stack?.split("\n")[1]?.trim()))).toEqual([
      "at a (/x.ts:1:1)",
      "at b (/y.ts:1:1)",
    ]);
  });

  test("at most 20 errors per session, 10 per request", async () => {
    const { host, sent } = fakeHost();
    installCrashReporter(host);
    for (let index = 0; index < 30; index += 1) {
      reportCrash(new Error(`error ${index}`), { kind: "uncaught" });
    }
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent.map((payload) => payload.errors.length)).toEqual([10, 10]);
    reportCrash(new Error("one more"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });
    expect(sent).toHaveLength(2);
  });

  test("errors before the host is installed are sent once it is", async () => {
    reportCrash(new Error("early"), { kind: "plugin", plugin: "broken-plugin" });
    const { host, sent } = fakeHost();
    installCrashReporter(host);
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.errors[0]).toMatchObject({ kind: "plugin", plugin: "broken-plugin", message: "early" });
  });

  test("nothing is queued or sent when the switch is off", async () => {
    const { host, sent } = fakeHost({ isEnabled: () => false });
    reportCrash(new Error("before"), { kind: "uncaught" });
    installCrashReporter(host);
    reportCrash(new Error("after"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent).toEqual([]);
  });

  test("a failed send neither throws nor blocks later reports", async () => {
    let attempts = 0;
    const { host, sent } = fakeHost({
      send: async (payload) => {
        attempts += 1;
        if (attempts === 1) throw new Error("offline");
        sent.push(payload);
      },
    });
    installCrashReporter(host);
    reportCrash(new Error("first"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });
    reportCrash(new Error("second"), { kind: "uncaught" });
    await flushCrashReports({ timeoutMs: 500 });

    expect(sent.map((payload) => payload.errors[0]!.message)).toEqual(["second"]);
  });

  test("a spooled batch is cleared once sent, and a leftover one goes out at the next launch", async () => {
    let spooled: SpooledCrashReport[] = [];
    const { host, sent } = fakeHost({
      spool: (report) => { spooled = [report]; },
      clearSpool: () => { spooled = []; },
      takeSpooled: async () => spooled.splice(0),
    });
    installCrashReporter(host);
    reportCrash(errorAt("fatal in /home/user/x", "die (/home/user/x.ts:1:1)"), { kind: "uncaught" });
    spoolPendingCrashReports();
    expect(spooled).toHaveLength(1);
    expect(spooled[0]).not.toHaveProperty("installId");
    await flushCrashReports({ timeoutMs: 500 });
    expect(sent).toHaveLength(1);
    expect(spooled).toEqual([]);

    // Next session: the batch survived on disk, so it is sent with the install id and scrubbed.
    resetCrashReporterForTests();
    spooled = [{ surface: "desktop", appVersion: "0.1.0", errors: [{ kind: "uncaught", type: "Error", message: "left in /home/user" }] }];
    const next = fakeHost({ takeSpooled: async () => spooled.splice(0) });
    installCrashReporter(next.host);
    await flushCrashReports({ timeoutMs: 500 });
    await Bun.sleep(0);
    expect(next.sent).toHaveLength(1);
    expect(next.sent[0]).toMatchObject({ installId: "0f1e2d3c-4b5a-4968-8776-655443322110", appVersion: "0.1.0", surface: "desktop" });
    expect(next.sent[0]!.errors[0]!.message).toBe("left in ~");
  });
});
