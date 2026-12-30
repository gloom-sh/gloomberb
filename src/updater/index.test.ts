import { afterEach, describe, expect, it, jest, spyOn, test } from "bun:test";
import { createHash } from "crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "os";
import { join } from "path";
import { gzipSync } from "zlib";
import { installUpdateFailureReporter } from "../telemetry/update-failures";
import type { UpdateChannel } from "../types/config";
import { GITHUB_LATEST_RELEASE_API_URL, GITHUB_RELEASES_API_URL } from "./github-releases";
import {
  applyUpdate,
  canRestartToApply,
  checkForUpdate,
  checkForUpdateDetailed,
  describeUnwritableInstall,
  detectUpdateAction,
  discardStagedUpdate,
  getAssetBaseNameForRuntime,
  performUpdate,
  resolveSelfUpdateTargetPath,
  setUpdateHost,
  type ReleaseInfo,
  type UpdateProgress,
} from "./index";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setUpdateHost(null);
});

function expectedAssetName(compressed = false): string {
  const os = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const extension = os === "windows" ? ".exe" : "";
  return compressed ? `gloom-${os}-${arch}${extension}.gz` : `gloom-${os}-${arch}${extension}`;
}

describe("getAssetBaseNameForRuntime", () => {
  test("uses the Windows executable release asset name on win32", () => {
    expect(getAssetBaseNameForRuntime({
      platform: "win32",
      arch: "x64",
    })).toBe("gloom-windows-x64.exe");
  });

  test("keeps macOS arm64 runtimes on the arm64 asset", () => {
    expect(getAssetBaseNameForRuntime({
      platform: "darwin",
      arch: "arm64",
    })).toBe("gloom-darwin-arm64");
  });

  // An arm64 asset cannot run on an x64 macOS runtime, so it must never be
  // offered as that runtime's update.
  test("asks for an x64 asset on an x64 macOS runtime", () => {
    expect(getAssetBaseNameForRuntime({
      platform: "darwin",
      arch: "x64",
    })).toBe("gloom-darwin-x64");
  });

  // The glibc build cannot start on musl, so a musl binary must never update to it.
  test("keeps a musl system on the musl asset", () => {
    expect(getAssetBaseNameForRuntime({ platform: "linux", arch: "x64" }, "musl")).toBe("gloom-linux-x64-musl");
    expect(getAssetBaseNameForRuntime({ platform: "linux", arch: "arm64" }, "musl")).toBe("gloom-linux-arm64-musl");
    expect(getAssetBaseNameForRuntime({ platform: "linux", arch: "x64" }, "glibc")).toBe("gloom-linux-x64");
  });
});

describe("detectUpdateAction", () => {
  test("uses self-update for standalone binaries", () => {
    expect(detectUpdateAction(
      "/Users/ada/.local/bin/gloomberb",
      ["/Users/ada/.local/bin/gloomberb"],
    )).toEqual({ kind: "self" });
  });

  test("reports a standalone binary the process cannot overwrite as package-managed", () => {
    // #684: a Nix store path is read-only, and the self-updater used to get
    // as far as writing the download next to the binary before failing with
    // "EROFS: read-only file system" in the header.
    if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) return;
    const dir = mkdtempSync(join(tmpdir(), "gloom-readonly-install-"));
    const binary = join(dir, "gloomberb");
    writeFileSync(binary, "#!/bin/sh\n");
    chmodSync(binary, 0o555);
    chmodSync(dir, 0o555);
    try {
      expect(detectUpdateAction(binary, [binary])).toEqual({
        kind: "managed",
        reason: "the install directory is not writable",
      });
      expect(describeUnwritableInstall("/nonexistent/gloomberb")).toBeNull();
    } finally {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uses manual bun updates for bun-managed installs", () => {
    expect(detectUpdateAction(
      "/opt/homebrew/bin/bun",
      ["/opt/homebrew/bin/bun", "/Users/ada/.bun/install/global/node_modules/gloomberb/bin/gloomberb"],
      "darwin",
    )).toEqual({
      kind: "manual",
      command: "bun install -g gloomberb@latest",
    });
  });

  // The package's command needs `sh` there: installing it again could leave no command that starts.
  test("moves package installs on Windows to the standalone build, removing the package with what installed it", () => {
    const local = "C:\\Users\\ada\\AppData\\Local";
    const installs: Array<[string, string]> = [
      ["C:\\Users\\ada\\.bun\\install\\global\\node_modules\\gloomberb\\bin\\gloom", "bun remove -g gloomberb"],
      ["C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\@gloom-sh\\terminal\\bin\\gloom", "npm uninstall -g gloomberb"],
      [`${local}\\Yarn\\Data\\global\\node_modules\\gloomberb\\bin\\gloom`, "yarn global remove gloomberb"],
      // Node from pnpm, the package from its npm.
      [`${local}\\pnpm\\nodejs\\22.12.0\\node_modules\\gloomberb\\bin\\gloom`, "npm uninstall -g gloomberb"],
      [`${local}\\pnpm\\global\\5\\.pnpm\\gloomberb@0.21.7\\node_modules\\gloomberb\\bin\\gloom`, "pnpm remove -g gloomberb"],
      [`${local}\\pnpm\\store\\v11\\links\\@gloom-sh\\terminal\\0.21.7\\f3b5\\node_modules\\@gloom-sh\\terminal\\bin\\gloom`, "pnpm remove -g gloomberb"],
      ["D:\\.pnpm-store\\v11\\links\\@gloom-sh\\terminal\\0.21.7\\f3b5\\node_modules\\@gloom-sh\\terminal\\bin\\gloom", "pnpm remove -g gloomberb"],
    ];
    for (const [entrypoint, remove] of installs) {
      const execPath = "C:\\Users\\ada\\.bun\\bin\\bun.exe";
      expect(detectUpdateAction(execPath, [execPath, entrypoint], "win32"), entrypoint)
        .toEqual({ kind: "manual", command: "irm https://gloom.sh/install.ps1 | iex", remove });
    }
  });

  test("uses manual npm updates for node-managed installs", () => {
    expect(detectUpdateAction(
      "/opt/homebrew/bin/node",
      ["/opt/homebrew/bin/node", "/usr/local/lib/node_modules/gloomberb/bin/gloomberb"],
      "linux",
    )).toEqual({
      kind: "manual",
      command: "npm install -g gloomberb@latest",
    });
  });

  test("does not offer self-update for standalone Windows executables", () => {
    expect(detectUpdateAction(
      "C:\\Users\\ada\\Downloads\\gloomberb.exe",
      ["C:\\Users\\ada\\Downloads\\gloomberb.exe"],
    )).toBeNull();
  });

  test("skips updates when launched from source under bun", () => {
    expect(detectUpdateAction(
      "/opt/homebrew/bin/bun",
      ["/opt/homebrew/bin/bun", "src/cli/entry.ts"],
    )).toBeNull();
  });

  test("does not treat a macOS app bundle launcher as a standalone CLI binary", () => {
    expect(detectUpdateAction(
      "/Applications/Gloomberb.app/Contents/MacOS/launcher",
      ["/Applications/Gloomberb.app/Contents/MacOS/launcher"],
    )).toBeNull();
  });

  test("does not suggest Bun-managed updates for the bundled macOS app runtime", () => {
    expect(detectUpdateAction(
      "/Applications/Gloomberb.app/Contents/MacOS/bun",
      ["/Applications/Gloomberb.app/Contents/MacOS/bun", "/Applications/Gloomberb.app/Contents/Resources/gloomberb-tui/tui-entry.js"],
    )).toBeNull();
  });

  test("does not suggest Bun-managed updates for the bundled Windows app TUI runtime", () => {
    expect(detectUpdateAction(
      "C:\\Users\\ada\\AppData\\Local\\Programs\\Gloomberb\\bin\\bun.exe",
      [
        "C:\\Users\\ada\\AppData\\Local\\Programs\\Gloomberb\\bin\\bun.exe",
        "C:\\Users\\ada\\AppData\\Local\\Programs\\Gloomberb\\Resources\\gloomberb-tui\\tui-entry.js",
      ],
      "win32",
    )).toBeNull();
  });
});

describe("resolveSelfUpdateTargetPath", () => {
  it("rejects Bun runtime paths", () => {
    expect(resolveSelfUpdateTargetPath(
      "/Users/ada/.bun/bin/bun",
      ["/Users/ada/.bun/bin/bun", "src/cli/entry.ts"],
    )).toBeNull();
  });

  it("rejects Node runtime paths", () => {
    expect(resolveSelfUpdateTargetPath(
      "/usr/local/bin/node",
      ["/usr/local/bin/node", "dist/index.js"],
    )).toBeNull();
  });

  it("rejects Windows Bun runtime paths", () => {
    expect(resolveSelfUpdateTargetPath(
      "C:\\Program Files\\Bun\\bun.exe",
      ["C:\\Program Files\\Bun\\bun.exe", "dist\\index.js"],
    )).toBeNull();
  });

  it("accepts packaged gloomberb binaries", () => {
    expect(resolveSelfUpdateTargetPath(
      "/Applications/gloomberb",
      ["/Applications/gloomberb"],
    )).toBe("/Applications/gloomberb");
  });

  it("rejects launchers inside macOS app bundles", () => {
    expect(resolveSelfUpdateTargetPath(
      "/Applications/Gloomberb.app/Contents/MacOS/launcher",
      ["/Applications/Gloomberb.app/Contents/MacOS/launcher"],
    )).toBeNull();
  });
});

describe("update host", () => {
  test("delegates update checks to an installed host", async () => {
    setUpdateHost({
      async checkForUpdateDetailed() {
        return {
          kind: "available",
          release: {
            version: "0.4.0",
            tagName: "v0.4.0",
            downloadUrl: "https://example.com/stable-macos-arm64-update.json",
            publishedAt: "",
            updateAction: { kind: "desktop" },
          },
        };
      },
      async performUpdate() {},
    });

    await expect(checkForUpdateDetailed("0.3.1")).resolves.toEqual({
      kind: "available",
      release: {
        version: "0.4.0",
        tagName: "v0.4.0",
        downloadUrl: "https://example.com/stable-macos-arm64-update.json",
        publishedAt: "",
        updateAction: { kind: "desktop" },
      },
    });
  });

  test("delegates update installation and progress to an installed host", async () => {
    const progress: UpdateProgress[] = [];
    const release: ReleaseInfo = {
      version: "0.4.0",
      tagName: "v0.4.0",
      downloadUrl: "https://example.com/stable-macos-arm64-update.json",
      publishedAt: "",
      updateAction: { kind: "desktop" },
    };

    setUpdateHost({
      async checkForUpdateDetailed() {
        return { kind: "current" };
      },
      async performUpdate(_release, onProgress) {
        onProgress({ phase: "downloading", percent: 50 });
        onProgress({ phase: "done", message: "Update installed, restarting..." });
      },
    });

    await performUpdate(release, (entry) => {
      progress.push(entry);
    });

    expect(progress).toEqual([
      { phase: "downloading", percent: 50 },
      { phase: "done", message: "Update installed, restarting..." },
    ]);
  });
});

describe("restarting into a ready update", () => {
  test("only a host that can relaunch offers it, and the terminal never restarts itself", async () => {
    expect(canRestartToApply({ phase: "ready", canRestart: true })).toBe(true);
    // The terminal binary is swapped and says so; there is nothing to click.
    expect(canRestartToApply({ phase: "ready" })).toBe(false);
    expect(canRestartToApply({ phase: "replacing", canRestart: true })).toBe(false);

    const progress: UpdateProgress[] = [];
    await applyUpdate((entry) => { progress.push(entry); });
    expect(progress).toEqual([
      { phase: "error", error: "Restarting to apply an update is unavailable in this runtime." },
    ]);

    let applied = 0;
    setUpdateHost({
      async checkForUpdateDetailed() { return { kind: "current" }; },
      async performUpdate() {},
      async applyUpdate() { applied += 1; },
    });
    await applyUpdate(() => {});
    expect(applied).toBe(1);
  });
});

describe("checkForUpdate", () => {
  it("skips update checks when running from source", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;

    try {
      Object.defineProperty(process, "execPath", { value: "/Users/ada/.bun/bin/bun", configurable: true });
      Object.defineProperty(process, "argv", {
        value: ["/Users/ada/.bun/bin/bun", "src/cli/entry.ts"],
        configurable: true,
      });

      await expect(checkForUpdate("0.2.0")).resolves.toBeNull();
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });

  it("finds gzipped release assets published on GitHub", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      tag_name: "v0.3.2",
      published_at: "2026-04-03T00:00:00Z",
      assets: [{
        name: expectedAssetName(true),
        browser_download_url: "https://example.com/gloomberb.gz",
        digest: `sha256:${"ab".repeat(32)}`,
      }],
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", {
        value: ["/Applications/gloomberb"],
        configurable: true,
      });

      await expect(checkForUpdate("0.3.1")).resolves.toEqual({
        version: "0.3.2",
        tagName: "v0.3.2",
        downloadUrl: "https://example.com/gloomberb.gz",
        publishedAt: "2026-04-03T00:00:00Z",
        updateAction: { kind: "self" },
        compressed: true,
        checksum: "ab".repeat(32),
      });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });

  // Releases carry the binary as gloom-* and, for a while, gloomberb-*;
  // releases before that carry only gloomberb-*.
  it("takes the gloom-named binary, and the gloomberb-named one from a release without it", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const legacy = {
      name: expectedAssetName(true).replace(/^gloom-/, "gloomberb-"),
      browser_download_url: "https://example.com/legacy.gz",
      digest: `sha256:${"cd".repeat(32)}`,
    };
    const current = {
      name: expectedAssetName(true),
      browser_download_url: "https://example.com/current.gz",
      digest: `sha256:${"ab".repeat(32)}`,
    };
    const release = (assets: unknown[]) => (async () => new Response(JSON.stringify({
      tag_name: "v0.3.2",
      published_at: "2026-04-03T00:00:00Z",
      assets,
    }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", { value: ["/Applications/gloomberb"], configurable: true });

      globalThis.fetch = release([legacy, current]);
      expect((await checkForUpdate("0.3.1"))?.downloadUrl).toBe("https://example.com/current.gz");
      globalThis.fetch = release([legacy]);
      expect((await checkForUpdate("0.3.1"))?.downloadUrl).toBe("https://example.com/legacy.gz");
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });
});

describe("checkForUpdateDetailed", () => {
  it("returns a useful error when GitHub rejects the request", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    globalThis.fetch = (async () => new Response("busy", { status: 503 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", {
        value: ["/Applications/gloomberb"],
        configurable: true,
      });

      await expect(checkForUpdateDetailed("0.3.1")).resolves.toEqual({
        kind: "error",
        error: "GitHub returned 503",
        failure: { phase: "check", code: "server_error" },
      });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });

  test.each([
    ["missing", undefined],
    ["malformed", "sha256:not-a-checksum"],
  ])("rejects release assets with a %s digest", async (_label, digest) => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      tag_name: "v0.3.2",
      published_at: "2026-04-03T00:00:00Z",
      assets: [{
        name: expectedAssetName(),
        browser_download_url: "https://example.com/gloomberb",
        ...(digest ? { digest } : {}),
      }],
    }), { status: 200 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", { value: ["/Applications/gloomberb"], configurable: true });

      await expect(checkForUpdateDetailed("0.3.1")).resolves.toEqual({
        kind: "error",
        error: expect.stringContaining("valid SHA-256 digest"),
        failure: { phase: "check", code: "no_build" },
      });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });
  // Splitting on "." read "1-beta" as NaN, and NaN <= 0 is false, so these
  // were offered as updates.
  test.each([
    ["a prerelease of the running version", "v0.3.1-beta.1"],
    ["a tag that is not a version", "nightly"],
  ])("does not offer %s as an update", async (_label, tagName) => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      tag_name: tagName,
      published_at: "2026-04-03T00:00:00Z",
      assets: [{
        name: expectedAssetName(),
        browser_download_url: "https://example.com/gloomberb",
        digest: `sha256:${"ab".repeat(32)}`,
      }],
    }), { status: 200 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", { value: ["/Applications/gloomberb"], configurable: true });

      await expect(checkForUpdateDetailed("0.3.1")).resolves.toEqual({ kind: "current" });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });
});

describe("terminal release lookup over HTTP", () => {
  const release = {
    tag_name: "v0.3.2",
    published_at: "2026-04-03T00:00:00Z",
    assets: [{
      name: `${getAssetBaseNameForRuntime()}.gz`,
      browser_download_url: "https://example.com/gloomberb.gz",
      digest: `sha256:${"ab".repeat(32)}`,
    }],
  };
  const latest = JSON.stringify(release);

  function stallBody(response: ServerResponse) {
    // Flush a 200 and part of its JSON, leaving the declared body incomplete.
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(latest) });
    response.write(latest.slice(0, 12));
  }

  async function lookup(serve: (response: ServerResponse, request: number) => void, channel?: UpdateChannel) {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const attempts: { url: string; signal: AbortSignal | null | undefined; status?: number }[] = [];
    const reports: { phase: string; code: string; channel: string }[] = [];
    let requests = 0;
    const server = createServer((_request, response) => serve(response, ++requests));
    await once(server.listen(0, "127.0.0.1"), "listening");
    const port = (server.address() as { port: number }).port;
    const uninstall = installUpdateFailureReporter({
      installKind: "terminal-binary",
      platform: process.platform,
      arch: process.arch,
      load: () => ({ sent: {} }),
      save: () => {},
      send: (report) => reports.push(report),
    });
    try {
      Object.defineProperty(process, "execPath", { value: "/Applications/gloomberb", configurable: true });
      Object.defineProperty(process, "argv", { value: ["/Applications/gloomberb"], configurable: true });
      globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        const attempt: (typeof attempts)[number] = { url: url.href, signal: init?.signal };
        attempts.push(attempt);
        const response = await originalFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
        attempt.status = response.status;
        return response;
      }) as typeof fetch;

      const started = performance.now();
      const result = await checkForUpdateDetailed("0.3.1", channel);
      return { result, attempts, requests, reports, elapsed: performance.now() - started };
    } finally {
      uninstall();
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  test("retries a stalled 200 body once with a fresh deadline", async () => {
    const { result, attempts, requests, reports, elapsed } = await lookup((response, request) => {
      if (request === 1) stallBody(response);
      else response.end(latest);
    });
    expect(result).toMatchObject({
      kind: "available",
      release: { version: "0.3.2", compressed: true, checksum: "ab".repeat(32) },
    });
    expect(requests).toBe(2);
    expect(attempts.map(({ url, status }) => [url, status])).toEqual([
      [GITHUB_LATEST_RELEASE_API_URL, 200],
      [GITHUB_LATEST_RELEASE_API_URL, 200],
    ]);
    expect(attempts[0]?.signal?.aborted).toBe(true);
    expect(attempts[1]?.signal?.aborted).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(reports).toEqual([]);
  }, 9000);

  test("reports only the final timeout when both 200 bodies stall", async () => {
    const { result, attempts, requests, reports, elapsed } = await lookup(stallBody);
    expect(result).toEqual({
      kind: "error",
      error: "Update check timed out",
      failure: { phase: "check", code: "timeout" },
    });
    expect(requests).toBe(2);
    expect(attempts.map(({ status, signal }) => [status, signal?.aborted])).toEqual([[200, true], [200, true]]);
    expect(attempts[0]?.signal).not.toBe(attempts[1]?.signal);
    expect(elapsed).toBeGreaterThanOrEqual(9900);
    expect(reports).toEqual([expect.objectContaining({ phase: "check", code: "timeout", channel: "stable" })]);
  }, 14000);

  test("retries a dropped connection on the selected nightly endpoint", async () => {
    const { result, attempts, requests, reports } = await lookup((response, request) => {
      if (request === 1) {
        stallBody(response);
        response.setTimeout(100, () => response.destroy());
      } else {
        response.end(JSON.stringify([release]));
      }
    }, "nightly");
    expect(result).toMatchObject({ kind: "available", release: { channel: "nightly", version: "0.3.2" } });
    expect(requests).toBe(2);
    expect(attempts.map(({ url, status }) => [url, status])).toEqual([
      [`${GITHUB_RELEASES_API_URL}?per_page=30`, 200],
      [`${GITHUB_RELEASES_API_URL}?per_page=30`, 200],
    ]);
    expect(attempts[0]?.signal).not.toBe(attempts[1]?.signal);
    expect(reports).toEqual([]);
  });

  test.each([
    ["valid metadata", 200, latest, null],
    ["a denial", 403, "denied", "rate_limited"],
    ["invalid JSON", 200, "{", "bad_response"],
    ["a missing build", 200, JSON.stringify({ ...release, assets: [] }), "no_build"],
  ])("uses one request for %s", async (_label, status, body, code) => {
    const { result, requests, attempts, reports } = await lookup((response) => response.writeHead(status).end(body));
    expect(requests).toBe(1);
    expect(attempts).toHaveLength(1);
    if (code === null) {
      expect(result.kind).toBe("available");
      expect(reports).toEqual([]);
    } else {
      expect(result).toMatchObject({ kind: "error", failure: { phase: "check", code } });
      expect(reports).toEqual([expect.objectContaining({ phase: "check", code })]);
    }
  });
});

describe("performUpdate", () => {
  it("returns a manual command instead of trying to overwrite Bun-managed installs", async () => {
    const progress: UpdateProgress[] = [];
    const release: ReleaseInfo = {
      version: "9.9.9",
      tagName: "v9.9.9",
      downloadUrl: "https://example.com/gloomberb-darwin-arm64",
      publishedAt: "2026-04-01T00:00:00Z",
      updateAction: { kind: "manual", command: "bun install -g gloomberb@latest" },
    };

    await performUpdate(release, (entry) => {
      progress.push(entry);
    });

    expect(progress).toEqual([
      {
        phase: "error",
        error: "Run bun install -g gloomberb@latest",
      },
    ]);
  });

  it("only says how a Windows package install moves to the standalone build", async () => {
    const progress: UpdateProgress[] = [];
    const spawn = spyOn(Bun, "spawn");
    let fetched = false;
    globalThis.fetch = (async () => { fetched = true; throw new Error("should not download"); }) as unknown as typeof fetch;
    try {
      await performUpdate({
        version: "9.9.9",
        tagName: "v9.9.9",
        downloadUrl: "https://example.com/gloom-windows-x64.exe.gz",
        publishedAt: "2026-04-01T00:00:00Z",
        updateAction: { kind: "manual", command: "irm https://gloom.sh/install.ps1 | iex", remove: "bun remove -g gloomberb" },
      }, (entry) => { progress.push(entry); });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
    expect(fetched).toBe(false);
    expect(progress).toEqual([{
      phase: "error",
      error: "In PowerShell run irm https://gloom.sh/install.ps1 | iex, then quit Gloom and run bun remove -g gloomberb",
    }]);
  });

  it("names the package manager instead of downloading into a read-only install", async () => {
    const progress: UpdateProgress[] = [];
    let fetched = false;
    globalThis.fetch = (async () => { fetched = true; throw new Error("should not download"); }) as typeof fetch;
    try {
      await performUpdate({
        version: "9.9.9",
        tagName: "v9.9.9",
        downloadUrl: "https://example.com/gloomberb.gz",
        publishedAt: "2026-04-01T00:00:00Z",
        updateAction: { kind: "managed", reason: "the install is on a read-only file system" },
      }, (entry) => { progress.push(entry); });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(fetched).toBe(false);
    expect(progress).toEqual([{
      phase: "error",
      error: "Update through the package manager that installed Gloom: the install is on a read-only file system.",
    }]);
  });

  it("returns an explicit error instead of overwriting Bun when execution context changes", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const progress: UpdateProgress[] = [];
    const release: ReleaseInfo = {
      version: "9.9.9",
      tagName: "v9.9.9",
      downloadUrl: "https://example.com/gloomberb-darwin-arm64",
      publishedAt: "2026-04-01T00:00:00Z",
      updateAction: { kind: "self" },
    };

    try {
      Object.defineProperty(process, "execPath", { value: "/Users/ada/.bun/bin/bun", configurable: true });
      Object.defineProperty(process, "argv", {
        value: ["/Users/ada/.bun/bin/bun", "src/cli/entry.ts"],
        configurable: true,
      });

      await performUpdate(release, (entry) => {
        progress.push(entry);
      });

      expect(progress).toEqual([
        {
          phase: "error",
          error: "Self-update is unavailable when running from source or via Bun/Node. Relaunch the packaged gloom binary to update.",
        },
      ]);
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  });

  test.each([
    ["missing", undefined],
    ["malformed", "not-a-checksum"],
  ])("leaves the installed binary untouched when the checksum is %s", async (_label, checksum) => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const tempDir = mkdtempSync(join(tmpdir(), "gloomberb-update-"));
    const execPath = join(tempDir, "gloomberb");
    const oldBinary = Buffer.from("old-binary");
    const progress: UpdateProgress[] = [];

    writeFileSync(execPath, oldBinary);
    chmodSync(execPath, 0o755);
    globalThis.fetch = (async () => new Response(gzipSync("new-binary"), { status: 200 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
      Object.defineProperty(process, "argv", { value: [execPath], configurable: true });

      await performUpdate({
        version: "9.9.9",
        tagName: "v9.9.9",
        downloadUrl: "https://example.com/gloomberb.gz",
        publishedAt: "2026-04-03T00:00:00Z",
        updateAction: { kind: "self" },
        compressed: true,
        ...(checksum ? { checksum } : {}),
      }, (entry) => { progress.push(entry); });

      expect(readFileSync(execPath)).toEqual(oldBinary);
      expect(progress.at(-1)).toEqual({
        phase: "error",
        error: "Self-update requires a valid SHA-256 checksum.",
        failure: { phase: "verify", code: "no_build" },
      });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("stable terminal download fallback", () => {
    const name = `${getAssetBaseNameForRuntime()}.gz`;
    const github = `https://github.com/gloom-sh/gloomberb/releases/download/v9.9.9/${name}`;
    const mirror = `https://downloads.gloom.sh/v9.9.9/${name}`;
    const archive = gzipSync("new binary");
    const release: ReleaseInfo = {
      version: "9.9.9", tagName: "v9.9.9", publishedAt: "", downloadUrl: github,
      checksum: createHash("sha256").update(archive).digest("hex"),
      updateAction: { kind: "self" }, compressed: true,
    };

    async function run(
      respond: (attempt: number, signal: AbortSignal) => Response | Promise<Response>,
      target = release,
      progress?: (event: UpdateProgress) => void,
    ) {
      const dir = mkdtempSync(join(tmpdir(), "gloom-update-"));
      const path = join(dir, "gloom");
      const { execPath, argv } = process;
      const urls: string[] = [];
      const events: UpdateProgress[] = [];
      try {
        writeFileSync(path, "old binary");
        chmodSync(path, 0o755);
        Object.defineProperty(process, "execPath", { value: path, configurable: true });
        Object.defineProperty(process, "argv", { value: [path], configurable: true });
        globalThis.fetch = (async (url, init) => respond(urls.push(String(url)), init!.signal!)) as typeof fetch;
        await performUpdate(target, event => { events.push(event); progress?.(event); });
        return { urls, events, installed: readFileSync(path, "utf8") };
      } finally {
        Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
        Object.defineProperty(process, "argv", { value: argv, configurable: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test("discards partial bytes and resets progress before downloading the same tag", async () => {
      const result = await run(attempt => attempt === 1
        ? new Response("half", { headers: { "Content-Length": "8" } })
        : new Response(archive));
      expect(result.urls).toEqual([github, mirror]);
      expect(result.events.slice(0, 3).map(e => e.percent)).toEqual([0, 50, 0]);
      expect(result.installed).toBe("new binary");
    });

    test("a corrupt mirror response stops before replacement or a third attempt", async () => {
      const result = await run(attempt => attempt === 1 ? new Response(null, { status: 503 }) : new Response("bad"));
      expect(result.urls).toEqual([github, mirror]);
      expect(result.installed).toBe("old binary");
      expect(result.events.at(-1)?.failure).toEqual({ phase: "verify", code: "corrupt" });
    });

    test("a stalled connection and a missing mirror retry GitHub only once", async () => {
      jest.useFakeTimers();
      try {
        const pending = run((attempt, signal) => attempt === 1
          ? new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
          : new Response(null, { status: 404 }));
        jest.advanceTimersByTime(10_000);
        const result = await pending;
        expect(result.urls).toEqual([github, mirror, github]);
        expect(result.installed).toBe("old binary");
        expect(result.events.at(-1)?.failure).toEqual({ phase: "download", code: "not_found" });
      } finally {
        jest.useRealTimers();
      }
    });

    test.each([60_000, 300_000])("checks a ten-second window at %i B/s", async speed => {
      jest.useFakeTimers();
      try {
        const bytes = new Uint8Array(speed * 10);
        const target = { ...release, compressed: false, checksum: createHash("sha256").update(bytes).digest("hex") };
        const first = Promise.withResolvers<void>();
        const retry = Promise.withResolvers<void>();
        let current = first;
        let finish!: () => void;
        const pending = run((attempt, signal) => {
          if (attempt === 2) return new Response(null, { status: 404 });
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              finish = () => controller.close();
              signal.addEventListener("abort", () => controller.error(signal.reason));
            },
          }), { headers: { "Content-Length": String(bytes.length) } });
        }, target, event => {
          if (event.percent === 100) {
            current.resolve();
            current = retry;
          }
        });
        await first.promise;
        jest.advanceTimersByTime(10_000);
        if (speed < 300_000) {
          await retry.promise;
          jest.advanceTimersByTime(10_000);
        }
        finish();
        const result = await pending;
        expect(result.urls).toEqual(speed < 300_000 ? [github, mirror, github] : [github]);
        expect(result.events.at(-1)?.phase).toBe("ready");
      } finally {
        jest.useRealTimers();
      }
    });

    test("nightly and unrelated URLs keep their single source", async () => {
      for (const target of [{ ...release, channel: "nightly" as const }, { ...release, downloadUrl: github + "?other" }]) {
        const result = await run(() => new Response(null, { status: 503 }), target);
        expect(result.urls).toEqual([target.downloadUrl]);
      }
    });
  });

  // Release assets are gzipped; the checksum covers the downloaded bytes.
  test.each([
    ["an uncompressed", false],
    ["a gzipped", true],
  ])("replaces the binary when %s asset's checksum matches", async (_label, compressed) => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const tempDir = mkdtempSync(join(tmpdir(), "gloomberb-update-"));
    const execPath = join(tempDir, "gloomberb");
    const nextBinary = Buffer.from("verified-binary");
    const asset = compressed ? gzipSync(nextBinary) : nextBinary;
    const checksum = createHash("sha256").update(asset).digest("hex");
    const progress: UpdateProgress[] = [];

    writeFileSync(execPath, Buffer.from("old-binary"));
    chmodSync(execPath, 0o755);
    globalThis.fetch = (async () => new Response(asset, { status: 200 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
      Object.defineProperty(process, "argv", { value: [execPath], configurable: true });

      await performUpdate({
        version: "9.9.9",
        tagName: "v9.9.9",
        downloadUrl: "https://example.com/gloomberb",
        publishedAt: "2026-04-03T00:00:00Z",
        updateAction: { kind: "self" },
        compressed,
        checksum,
      }, (entry) => { progress.push(entry); });

      expect(readFileSync(execPath)).toEqual(nextBinary);
      // Swapped in and waiting: the running process is never restarted for the user.
      expect(progress.at(-1)).toEqual({ phase: "ready" });
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Switching back to stable before the restart must not leave the nightly
  // build to start next time; a stable update keeps no copy, as before.
  test("a nightly build swapped in is put back for the binary this run started from", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const tempDir = mkdtempSync(join(tmpdir(), "gloomberb-update-"));
    const execPath = join(tempDir, "gloomberb");
    const runningBinary = Buffer.from("running-binary");
    const update = (version: string, bytes: Buffer): ReleaseInfo => ({
      version,
      tagName: `v${version}`,
      downloadUrl: "https://example.com/gloomberb",
      publishedAt: "2026-10-16T05:00:00Z",
      updateAction: { kind: "self" },
      checksum: createHash("sha256").update(bytes).digest("hex"),
    });
    const install = async (release: ReleaseInfo, bytes: Buffer) => {
      globalThis.fetch = (async () => new Response(bytes, { status: 200 })) as typeof fetch;
      const progress: UpdateProgress[] = [];
      await performUpdate(release, (entry) => { progress.push(entry); });
      expect(progress.at(-1)).toEqual({ phase: "ready" });
    };

    writeFileSync(execPath, runningBinary);
    chmodSync(execPath, 0o755);
    try {
      Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
      Object.defineProperty(process, "argv", { value: [execPath], configurable: true });

      const nightlyBinary = Buffer.from("nightly-binary");
      await install(update("9.9.10-nightly.20261016.5.gabcdef0", nightlyBinary), nightlyBinary);
      expect(readFileSync(execPath)).toEqual(nightlyBinary);

      await expect(discardStagedUpdate()).resolves.toBeNull();
      expect(readFileSync(execPath)).toEqual(runningBinary);
      expect(readdirSync(tempDir)).toEqual(["gloomberb"]);
      // Nothing is left to take back twice.
      await expect(discardStagedUpdate()).resolves.toBe("the previous version was not kept");

      const stableBinary = Buffer.from("stable-binary");
      await install(update("9.9.10", stableBinary), stableBinary);
      expect(readdirSync(tempDir)).toEqual(["gloomberb"]);
      await expect(discardStagedUpdate()).resolves.toBe("the previous version was not kept");
      expect(readFileSync(execPath)).toEqual(stableBinary);
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("leaves the installed binary untouched when the checksum mismatches", async () => {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const tempDir = mkdtempSync(join(tmpdir(), "gloomberb-update-"));
    const execPath = join(tempDir, "gloomberb");
    const oldBinary = Buffer.from("old-binary");
    const progress: UpdateProgress[] = [];

    writeFileSync(execPath, oldBinary);
    chmodSync(execPath, 0o755);
    globalThis.fetch = (async () => new Response("tampered", { status: 200 })) as typeof fetch;

    try {
      Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
      Object.defineProperty(process, "argv", { value: [execPath], configurable: true });

      await performUpdate({
        version: "9.9.9",
        tagName: "v9.9.9",
        downloadUrl: "https://example.com/gloomberb",
        publishedAt: "2026-04-03T00:00:00Z",
        updateAction: { kind: "self" },
        checksum: "00".repeat(32),
      }, (entry) => { progress.push(entry); });

      expect(readFileSync(execPath)).toEqual(oldBinary);
      expect(progress.at(-1)).toEqual(expect.objectContaining({
        phase: "error",
        error: expect.stringContaining("Checksum mismatch"),
        failure: { phase: "verify", code: "corrupt" },
      }));
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("update channels", () => {
  const digest = `sha256:${"ab".repeat(32)}`;
  function release(tag: string, options: { prerelease?: boolean; draft?: boolean; withAsset?: boolean } = {}) {
    return {
      tag_name: tag,
      published_at: "2026-10-15T03:00:00Z",
      prerelease: options.prerelease ?? tag.includes("-"),
      draft: options.draft ?? false,
      assets: options.withAsset === false ? [] : [{
        name: expectedAssetName(true),
        browser_download_url: `https://example.com/${tag}/gloomberb.gz`,
        digest,
      }],
    };
  }

  /** Runs `body` as the standalone binary, with GitHub answering `latest` and `list`. */
  async function asStandaloneBinary(
    github: { latest?: ReturnType<typeof release>; list?: ReturnType<typeof release>[] },
    body: (requests: string[]) => Promise<void>,
    binary = "/Applications/gloomberb",
    argv = [binary],
  ) {
    const originalExecPath = process.execPath;
    const originalArgv = process.argv;
    const requests: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return new Response(JSON.stringify(url.endsWith("/releases/latest") ? github.latest : github.list), { status: 200 });
    }) as typeof fetch;
    try {
      Object.defineProperty(process, "execPath", { value: binary, configurable: true });
      Object.defineProperty(process, "argv", { value: argv, configurable: true });
      await body(requests);
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
      Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    }
  }

  const NIGHTLY_OLD = "v0.3.3-nightly.20261015.4.gfff0000";
  const NIGHTLY_NEW = "v0.3.3-nightly.20261016.5.g0000fff";

  test("stable reads releases/latest only, which never holds a prerelease", async () => {
    await asStandaloneBinary({ latest: release("v0.3.2"), list: [release(NIGHTLY_NEW)] }, async (requests) => {
      const result = await checkForUpdateDetailed("0.3.1", "stable");
      expect(result).toMatchObject({ kind: "available", release: { version: "0.3.2", tagName: "v0.3.2" } });
      expect(result.kind === "available" && result.release.channel).toBeFalsy();
      expect(requests).toEqual(["https://api.github.com/repos/gloom-sh/gloomberb/releases/latest"]);
    });
  });

  test("nightly takes the highest version, prereleases included, that has this platform's binary", async () => {
    const list = [
      release("v0.3.4-nightly.20261017.6.gaaaaaaa", { draft: true }),
      release("v0.3.4-nightly.20261017.7.gbbbbbbb", { withAsset: false }),
      release(NIGHTLY_OLD),
      release(NIGHTLY_NEW),
      release("v0.3.2"),
    ];
    await asStandaloneBinary({ list }, async (requests) => {
      await expect(checkForUpdateDetailed("0.3.2", "nightly")).resolves.toMatchObject({
        kind: "available",
        release: { version: NIGHTLY_NEW.slice(1), tagName: NIGHTLY_NEW, channel: "nightly", updateAction: { kind: "self" } },
      });
      expect(requests).toEqual(["https://api.github.com/repos/gloom-sh/gloomberb/releases?per_page=30"]);
      // Already on the newest nightly build: nothing to do.
      await expect(checkForUpdateDetailed(NIGHTLY_NEW.slice(1), "nightly")).resolves.toEqual({ kind: "current" });
    });
  });

  test("a nightly build is offered the stable release once it passes the nightly's version", async () => {
    await asStandaloneBinary({ list: [release("v0.3.3"), release(NIGHTLY_NEW), release(NIGHTLY_OLD)] }, async () => {
      await expect(checkForUpdateDetailed(NIGHTLY_NEW.slice(1), "nightly")).resolves.toMatchObject({
        kind: "available",
        release: { version: "0.3.3", tagName: "v0.3.3" },
      });
    });
  });

  test("back on stable, a nightly build stays until a newer stable release, and says so", async () => {
    await asStandaloneBinary({ latest: release("v0.3.2") }, async () => {
      await expect(checkForUpdateDetailed(NIGHTLY_NEW.slice(1), "stable")).resolves.toEqual({
        kind: "current",
        notice: `Staying on ${NIGHTLY_NEW} until a newer stable release`,
      });
    });
    await asStandaloneBinary({ latest: release("v0.3.3") }, async () => {
      await expect(checkForUpdateDetailed(NIGHTLY_NEW.slice(1), "stable")).resolves.toMatchObject({
        kind: "available",
        release: { version: "0.3.3" },
      });
    });
  });

  test("npm and Bun installs follow stable on either channel", async () => {
    const bun = "/opt/homebrew/bin/bun";
    const argv = [bun, "/Users/ada/.bun/install/global/node_modules/gloomberb/bin/gloomberb"];
    await asStandaloneBinary({ latest: release("v0.3.2"), list: [release(NIGHTLY_NEW)] }, async (requests) => {
      await expect(checkForUpdateDetailed("0.3.1", "nightly")).resolves.toMatchObject({
        kind: "available",
        release: { version: "0.3.2", updateAction: { kind: "manual" } },
      });
      expect(requests).toEqual(["https://api.github.com/repos/gloom-sh/gloomberb/releases/latest"]);
    }, bun, argv);
  });
});
