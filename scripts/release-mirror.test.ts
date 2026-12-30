import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorAssets } from "./release-assets";
import { uploadMirror } from "./release-mirror";

const mac = "stable-macos-arm64-Gloom.app.tar.zst";
const win = "stable-win-x64-Gloom.tar.zst";
const tag = "v1.2.3";

test("only absent keys get immutable uploads, and public checks and failures are per file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const objects = new Map<string, string>();
  const requests: string[] = [];
  const headers: Headers[] = [];
  const warnings: string[] = [];
  const failed = "gloom-linux-x64.gz";
  const unreadable = "gloom-linux-arm64.gz";
  const wrongSize = "gloom-windows-x64.exe.gz";
  const conflict = "stable-macos-arm64-Gloom.dmg";
  let simulateFailures = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const name = url.pathname.split("/").at(-1)!;
      requests.push(`${request.method} ${url.pathname}`);
      if (request.method === "HEAD") {
        const size = simulateFailures && name === wrongSize ? 1 : objects.get(name)?.length;
        return new Response(null, { headers: { "Content-Length": String(size) } });
      }
      if (!url.searchParams.has("X-Amz-Signature")) return new Response(null, { status: 403 });
      if (request.method === "GET") {
        if (simulateFailures && name === unreadable) return new Response(null, { status: 403 });
        return objects.has(name)
          ? new Response(objects.get(name), { headers: { ETag: '"multipart-9"' } })
          : new Response(null, { status: 404 });
      }
      if (request.method !== "PUT") return new Response(null, { status: 405 });
      headers.push(request.headers);
      if (objects.has(name) || (simulateFailures && name === conflict)) return new Response(null, { status: 409 });
      if (simulateFailures && name === failed) return new Response(null, { status: 503 });
      objects.set(name, await request.text());
      return new Response(null);
    },
  });
  try {
    const names = mirrorAssets();
    for (const name of [...names, "extra.patch.zst", "gloomberb-linux-x64.gz", win + ".sha256"]) {
      writeFileSync(join(dir, name), name);
    }
    const credentials = {
      RELEASE_MIRROR_ACCESS_KEY_ID: "example", RELEASE_MIRROR_SECRET_ACCESS_KEY: "example",
      RELEASE_MIRROR_ENDPOINT: server.url.origin, RELEASE_MIRROR_BUCKET: "bucket",
    };
    const run = (version = tag, env: NodeJS.ProcessEnv = credentials) =>
      uploadMirror(version, dir, env, server.url.origin + "/public", (message) => warnings.push(message));
    expect(await run(tag, {})).toEqual(names);
    expect(warnings.pop()).toContain("credentials");
    await run(tag + "-nightly.12");
    expect(requests).toEqual([]);

    expect(await run()).toEqual([]);
    expect(warnings).toEqual([]);
    expect(objects).toEqual(new Map(names.map((name) => [name, name])));
    expect(objects.has(mac) && objects.has(win)).toBe(true);
    expect(requests.sort()).toEqual(names.flatMap((name) => [
      `GET /bucket/${tag}/${name}`, `PUT /bucket/${tag}/${name}`, `HEAD /public/${tag}/${name}`,
    ]).sort());
    for (const entry of headers) {
      expect(entry.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(entry.get("if-none-match")).toBe("*");
      expect(entry.has("content-encoding")).toBe(false);
    }

    requests.length = 0;
    simulateFailures = true;
    objects.set(mac, mac.toUpperCase()); // Same size, different SHA-256.
    for (const name of [win, failed, conflict]) objects.delete(name);
    const unresolved = await run();
    expect(unresolved.sort()).toEqual([mac, unreadable, failed, conflict, wrongSize].sort());
    expect(requests.filter((request) => request.startsWith("GET"))).toHaveLength(names.length);
    expect(requests.filter((request) => request.startsWith("PUT")).sort()).toEqual(
      [win, failed, conflict].map((name) => `PUT /bucket/${tag}/${name}`).sort(),
    );
    expect(objects.get(win)).toBe(win);
    expect(objects.get(mac)).toBe(mac.toUpperCase());
    expect(warnings).toHaveLength(5);
    for (const [name, reason] of [
      [mac, "SHA-256"], [unreadable, "403"], [failed, "503"], [conflict, "409"], [wrongSize, "public size"],
    ] as const) {
      expect(warnings.find((message) => message.includes(name))).toContain(reason);
    }
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL during upload leaves the exact remaining filenames in the last progress line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-kill-"));
  const names = mirrorAssets();
  const fourthRequest = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.split("/").at(-1)!;
      if (name === names[0]) return new Response(name, { headers: { "Content-Length": String(name.length) } });
      // All other requests hang. With three workers, the fourth can only
      // start after the first file has passed its public HEAD check.
      if (name === names[3]) fourthRequest.resolve();
      await release.promise;
      return new Response(null, { status: 503 });
    },
  });
  try {
    mkdirSync(join(dir, "dist"));
    for (const name of names) writeFileSync(join(dir, "dist", name), name);
    // Route the command's public HEAD to the same loopback fixture.
    const preload = join(dir, "local.js");
    writeFileSync(preload, `
      const request = globalThis.fetch;
      globalThis.fetch = (url, options) => request(url.replace("https://downloads.gloom.sh", "${server.url.origin}"), options);
    `);
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, join(import.meta.dir, "release-mirror.ts"), "upload"], {
      cwd: dir, stdout: "pipe", timeout: 3_000,
      env: {
        GITHUB_REF: `refs/tags/${tag}`, RELEASE_TAG: tag,
        RELEASE_MIRROR_ACCESS_KEY_ID: "example", RELEASE_MIRROR_SECRET_ACCESS_KEY: "example",
        RELEASE_MIRROR_ENDPOINT: server.url.origin, RELEASE_MIRROR_BUCKET: "bucket",
      },
    });
    await Promise.race([fourthRequest.promise, child.exited]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    const lines = (await new Response(child.stdout).text()).trim().split("\n");
    expect(lines[0]).toBe(`Unresolved files for ${tag}: ${names.join(", ")}`);
    expect(lines[1]).toContain(`${names[0]}: already mirrored (same SHA-256), verified`);
    expect(lines.at(-1)).toBe(`Unresolved files for ${tag}: ${names.slice(1).join(", ")}`);
  } finally {
    release.resolve();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the upload command fails and names every unresolved file without credentials", () => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "release-mirror.ts"), "upload"], {
    env: { GITHUB_REF: "refs/tags/v2.0.0", RELEASE_TAG: tag },
    timeout: 5_000,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(`Unresolved files for ${tag}: ${mirrorAssets().join(", ")}`);
});

test("repair uses the requested release and rejects a bad sidecar before upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-repair-"));
  const dist = join(dir, "dist");
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
[[ $1 = release && $3 = ${tag} ]]
if [[ $2 = view ]]; then
  echo '{"tagName":"${tag}","isDraft":false,"isPrerelease":false}'
  exit
fi
[[ $2 = download && $4 = --dir && $5 = dist ]]
shift 5
while (( $# )); do
  [[ $1 = --pattern ]]
  /bin/cp "$2" dist/
  shift 2
done
`, { mode: 0o755 });
    const names = mirrorAssets();
    for (const name of names) {
      writeFileSync(join(dir, name), name);
      const digest = createHash("sha256").update(name).digest("hex");
      writeFileSync(join(dir, name + ".sha256"), `${digest}  ${name}\n`);
    }
    const prepare = (ref = "refs/tags/v2.0.0", target = tag) => Bun.spawnSync([
      process.execPath, join(import.meta.dir, "release-mirror.ts"), "prepare",
    ], {
      cwd: dir, env: { PATH: dir, GITHUB_REF: ref, RELEASE_TAG: target }, timeout: 5_000,
    });
    expect(prepare("refs/heads/main").exitCode).not.toBe(0);
    expect(prepare("refs/tags/v2.0.0-nightly.1").exitCode).not.toBe(0);
    expect(prepare(undefined, tag + "-nightly.1").exitCode).not.toBe(0);
    const valid = prepare();
    expect(valid.stderr.toString()).toBe("");
    expect(valid.exitCode).toBe(0);
    expect(readdirSync(dist).sort()).toEqual(names.flatMap((name) => [name, name + ".sha256"]).sort());
    rmSync(dist, { recursive: true });
    for (const name of [mac, win]) writeFileSync(join(dir, name + ".sha256"), `${"0".repeat(64)}  ${name}\n`);
    const rejected = prepare();
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr.toString()).toContain(`invalid GitHub SHA-256 for ${mac}, ${win}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
