import { createHash } from "node:crypto";
import { githubReleaseDownloadBaseUrl } from "../../../../updater/github-releases";

const latest = "https://github.com/gloom-sh/gloomberb/releases/latest/download";
const archives = new Set(["stable-macos-arm64-Gloom.app.tar.zst", "stable-win-x64-Gloom.tar.zst"]);
const windowMs = 10_000;
// At 300 kB/s a 500 MB Windows archive takes 28 minutes. Leave the last
// GitHub attempt enough time for the same file at just 25 kB/s.
const transferLimitMs = { primary: 30 * 60_000, mirror: 30 * 60_000, final: 6 * 60 * 60_000 };

type Save = (response: Response) => Promise<void>;
type Manifest = { version: string; channel: string; artifact: { file: string } };

/** A failed transfer can change source. Local write failures and corrupt files cannot. */
class TransferError extends Error {}

async function githubChecksum(url: string, file: string): Promise<string | null> {
  try {
    const response = await fetch(url + ".sha256", { signal: AbortSignal.timeout(windowMs) });
    if (!response.ok) return null;
    const [digest, name, extra] = (await response.text()).trim().split(/\s+/);
    return digest && /^[a-f0-9]{64}$/i.test(digest) && name === file && !extra ? digest.toLowerCase() : null;
  } catch {
    // The caller reports an unavailable digest and stops before the archive request.
    return null;
  }
}

// Electrobun owns the exclusive partial file, progress reporting and cleanup.
// Supply a fresh stream per attempt so failed bytes never reach decompression.
async function transfer(url: string, save: Save, attempt: keyof typeof transferLimitMs, expected: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), windowMs);
  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal });
  } catch (error) {
    throw new TransferError(controller.signal.aborted ? "Update connection timed out" : String(error));
  } finally {
    clearTimeout(timeout);
  }
  if (response.status !== 200 || !response.body) {
    controller.abort();
    throw new TransferError(`Update artifact request failed with HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const length = Number(response.headers.get("content-length"));
  const hash = createHash("sha256");
  let received = 0;
  let previous = 0;
  // Progress never extends this deadline, even without a Content-Length.
  const deadline = setTimeout(() => controller.abort(), transferLimitMs[attempt]);
  const monitor = setInterval(() => {
    if (received - previous < (attempt === "primary" ? 300_000 * windowMs / 1000 : 1)) controller.abort();
    previous = received;
  }, windowMs);
  try {
    const stream = new ReadableStream<Uint8Array>({
      async pull(output) {
        let chunk;
        try {
          chunk = await reader.read();
          controller.signal.throwIfAborted();
        } catch (error) {
          throw new TransferError(controller.signal.aborted ? "Update download timed out" : String(error));
        }
        if (chunk.done) {
          if (length > 0 && received !== length) throw new TransferError("Update download interrupted");
          if (hash.digest("hex") !== expected) throw new Error("Update archive checksum mismatch");
          output.close();
          return;
        }
        received += chunk.value.byteLength;
        hash.update(chunk.value);
        output.enqueue(chunk.value);
      },
      cancel: () => controller.abort(),
    });
    await save(new Response(stream, { headers: response.headers }));
  } finally {
    clearInterval(monitor);
    clearTimeout(deadline);
    controller.abort();
  }
}

/** Return false to keep the SDK's own download for any other source or channel. */
export async function downloadStableArchive(
  manifest: Manifest,
  requestUrl: string,
  save: Save,
  resetProgress: () => void,
): Promise<boolean> {
  const file = manifest.artifact.file;
  if (manifest.channel !== "stable" || !/^\d+\.\d+\.\d+$/.test(manifest.version) || !archives.has(file)
    || requestUrl.split("?")[0] !== `${latest}/${file}`) return false;

  const tag = `v${manifest.version}`;
  const github = `${githubReleaseDownloadBaseUrl(tag)}/${file}`;
  const checksum = await githubChecksum(github, file);
  if (!checksum) throw new Error("Could not verify the GitHub checksum for the update archive");
  try {
    await transfer(github, save, "primary", checksum);
    return true;
  } catch (error) {
    if (!(error instanceof TransferError)) throw error;
  }
  resetProgress();
  try {
    await transfer(`https://downloads.gloom.sh/${tag}/${file}`, save, "mirror", checksum);
    return true;
  } catch (error) {
    if (!(error instanceof TransferError)) throw error;
  }
  resetProgress();
  await transfer(github, save, "final", checksum);
  return true;
}
