import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mirrorAssets } from "./release-assets";

const STABLE = /^v\d+\.\d+\.\d+$/;

async function sha256(stream: ReadableStream<Uint8Array>): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  const reader = stream.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) return hash.digest("hex");
    hash.update(value);
  }
}

// A repair runs the workflow of a recent stable tag, even when the release
// being repaired predates this script. Never check out or execute that release.
async function prepareRepair(tag: string, dir: string): Promise<void> {
  const release = await Bun.$`gh release view ${tag} --json tagName,isDraft,isPrerelease`.json();
  if (release.tagName !== tag || release.isDraft !== false || release.isPrerelease !== false) {
    throw new Error("Expected a published stable GitHub release");
  }
  mkdirSync(dir);
  const names = mirrorAssets();
  const patterns = names.flatMap((name) => ["--pattern", name, "--pattern", `${name}.sha256`]);
  await Bun.$`gh release download ${tag} --dir ${dir} ${patterns}`;

  // Match the complete sha256sum line, including the file it belongs to.
  // Verify the entire set before the workflow takes any mirror credentials.
  const invalid: string[] = [];
  for (const name of names) {
    const file = Bun.file(join(dir, name));
    const sum = Bun.file(join(dir, `${name}.sha256`));
    if (!file.size || !await sum.exists() || (await sum.text()).trimEnd() !== `${await sha256(file.stream())}  ${name}`) {
      invalid.push(name);
    }
  }
  if (invalid.length) throw new Error(`Missing asset or invalid GitHub SHA-256 for ${invalid.join(", ")}`);
}

function warning(message: string): void {
  console.warn(`::warning title=Release mirror::${message}`);
}

export async function uploadMirror(
  tag: string,
  dir: string,
  env: NodeJS.ProcessEnv,
  publicOrigin = "https://downloads.gloom.sh",
  warn = warning,
): Promise<string[]> {
  const names = mirrorAssets();
  if (!STABLE.test(tag)) return names;
  // A timeout or SIGKILL can prevent the final warning from running.
  const unresolved = new Set(names);
  function logUnresolved(): void {
    console.log(`Unresolved files for ${tag}: ${[...unresolved].join(", ") || "none"}`);
  }
  logUnresolved();

  const {
    RELEASE_MIRROR_ACCESS_KEY_ID: accessKeyId, RELEASE_MIRROR_SECRET_ACCESS_KEY: secretAccessKey,
    RELEASE_MIRROR_ENDPOINT: endpoint, RELEASE_MIRROR_BUCKET: bucket,
  } = env;
  if (!accessKeyId || !secretAccessKey || !endpoint || !bucket) {
    warn("Missing RELEASE_MIRROR credentials, endpoint or bucket. Skipping upload.");
    return names;
  }
  const s3 = new Bun.S3Client({ accessKeyId, secretAccessKey, endpoint, bucket, region: "auto" });

  async function mirror(name: string): Promise<void> {
    const file = Bun.file(join(dir, name));
    if (!file.size) return warn(`${name}: missing or empty release file`);
    const key = `${tag}/${name}`;
    let operation = "S3 GET";
    try {
      // A locked key rejects even an identical PUT. Multipart ETags cannot
      // identify the bytes, so hash the object itself on a rerun.
      const current = await fetch(s3.presign(key, { method: "GET", expiresIn: 120 }), {
        redirect: "error", decompress: false, signal: AbortSignal.timeout(45_000),
      });
      if (current.status === 200 && current.body) {
        if (await sha256(current.body) !== await sha256(file.stream())) {
          return warn(`${name}: SHA-256 differs from the locked object. Leaving it unchanged.`);
        }
      } else {
        await current.body?.cancel();
        if (current.status !== 404) return warn(`${name}: S3 GET returned ${current.status}. Skipping upload.`);
        operation = "S3 PUT";
        const put = await fetch(s3.presign(key, { method: "PUT", expiresIn: 120 }), {
          method: "PUT", body: file, redirect: "error", signal: AbortSignal.timeout(60_000),
          headers: {
            "If-None-Match": "*",
            "Content-Type": "application/octet-stream",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        });
        await put.body?.cancel();
        if (!put.ok) return warn(`${name}: S3 PUT failed (HTTP ${put.status})`);
      }

      operation = "public size check";
      const head = await fetch(`${publicOrigin}/${key}`, {
        method: "HEAD", headers: { "Accept-Encoding": "identity" }, redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      const size = head.headers.get("content-length");
      if (!head.ok || size !== String(file.size)) {
        return warn(`${name}: public size check failed (HTTP ${head.status}, expected ${file.size} bytes, got ${size ?? "no length"})`);
      }
      unresolved.delete(name);
      console.log(`${name}: ${current.status === 200 ? "already mirrored (same SHA-256)" : "uploaded"}, verified ${size} bytes`);
      logUnresolved();
    } catch {
      // Fetch errors can contain the entire signed URL.
      warn(`${name}: ${operation} failed or timed out`);
    }
  }

  async function worker(): Promise<void> {
    while (names.length) await mirror(names.shift()!);
  }
  await Promise.all([worker(), worker(), worker()]);
  return [...unresolved];
}

if (import.meta.main) {
  const { GITHUB_REF = "", RELEASE_TAG = "" } = process.env;
  const refTag = GITHUB_REF.match(/^refs\/tags\/(.+)$/)?.[1];
  if (!refTag || !STABLE.test(refTag) || !STABLE.test(RELEASE_TAG)) {
    throw new Error("Select a stable workflow tag and a stable release tag like v0.19.0");
  }
  switch (process.argv[2]) {
    case "prepare":
      await prepareRepair(RELEASE_TAG, "dist");
      break;
    case "upload": {
      const unresolved = await uploadMirror(RELEASE_TAG, "dist", process.env);
      if (unresolved.length) {
        warning(`Unresolved files for ${RELEASE_TAG}: ${unresolved.join(", ")}`);
        process.exitCode = 1;
      }
      break;
    }
    default:
      throw new Error("Expected prepare or upload");
  }
}
