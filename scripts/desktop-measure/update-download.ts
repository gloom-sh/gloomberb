/**
 * bun scripts/desktop-measure/update-download.ts after desktop:sync.
 * Run the patched SDK's full download against loopback, without an installed app.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { downloadStableArchive } from "../../src/renderers/electrobun/bun/desktop/update-download";

const file = "stable-win-x64-Gloom.tar.zst";
const baseUrl = "https://github.com/gloom-sh/gloomberb/releases/latest/download";
const github = `https://github.com/gloom-sh/gloomberb/releases/download/v1.2.3/${file}`;
const mirror = `https://downloads.gloom.sh/v1.2.3/${file}`;
const manifest = { identifier: "test.app", channel: "stable", version: "1.2.3", hash: "new", platform: "win", arch: "x64", artifact: { file } };

interface Status { status: string; details?: { progress?: number } }
type RunDownload = (
  target: typeof manifest,
  baseUrl: string,
  download: (info: typeof manifest, url: string, save: Parameters<typeof downloadStableArchive>[2]) => Promise<boolean>,
  onStatus: (entry: Status) => void,
) => Promise<{ updateReady: boolean; error: string }>;

/** Keep the SDK writer, retry handoff, decompression boundary and prepared record
 * together. Supply only the installed state and replace native tools in a private
 * copy. Importing the SDK in place would load the desktop runtime through Utils. */
async function isolatedUpdater(root: string) {
  const kit = join(import.meta.dir, "../../.hutch/devkit");
  assert.equal(JSON.parse(readFileSync(join(kit, "projection.json"), "utf8")).product.version, "2.0.5");
  const core = "api/sdks/main/core";
  const dir = join(root, core);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "api/shared"));
  for (const path of ["api/shared/platform.ts", "api/shared/naming.ts", `${core}/WindowsUpdateTask.ts`]) {
    copyFileSync(join(kit, path), join(root, path));
  }
  writeFileSync(join(dir, "Utils.ts"), `
    function unexpected() { throw new Error("Unexpected quit request"); }
    export { unexpected as cancelQuitApproval, unexpected as quitAfterApproval, unexpected as requestQuitApproval };
  `);
  const source = readFileSync(join(kit, core, "Updater.ts"), "utf8");
  assert(source.includes("await downloadFull("), "Run bun run desktop:sync to patch the SDK");
  writeFileSync(join(dir, "Updater.ts"), source + `
    const process = { execPath: join(import.meta.dir, "bun") };
    appDataFolderFor = () => import.meta.dir;
    runUpdateTool = async (_, [command, , input, , output]) => {
      if (command !== "decompress") throw new Error("Unexpected tool");
      await Bun.write(output, Bun.zstdDecompressSync(readFileSync(input)));
    };
    export async function run(manifest, baseUrl, download, onStatus) {
      checkedManifest = manifest;
      Updater.getLocalInfo = async () => ({ ...manifest, hash: "old", baseUrl });
      onStatusChangeCallback = onStatus;
      await Updater.downloadUpdate(download);
      return Updater.updateInfo();
    }
  `);
  // The SDK requires a regular file before invoking the decompressor above.
  writeFileSync(join(dir, process.platform === "win32" ? "zig-zstd.exe" : "zig-zstd"), "");
  const { run }: { run: RunDownload } = await import(pathToFileURL(join(dir, "Updater.ts")).href);
  return { run, folder: join(dir, "self-extraction") };
}

export async function checkUpdateDownload(): Promise<void> {
  const tar = await new Bun.Archive({ "test.bin": randomBytes(32_000) }).bytes();
  const good = Bun.zstdCompressSync(tar);
  const digest = new Bun.CryptoHasher("sha256").update(good).digest("hex");
  const cut = Buffer.alloc(8123, 42);
  const corrupt = Buffer.from(good);
  corrupt[corrupt.length - 1] = corrupt.at(-1)! ^ 1;
  let pending: ServerResponse | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/digest") return res.end(`${digest}  ${file}\n`);
    res.writeHead(200, { "Content-Length": good.length });
    if (req.url === "/cut") {
      pending = res;
      res.write(cut);
    } else {
      res.end(req.url === "/good" ? good : corrupt);
    }
  });
  const original = globalThis.fetch;
  const root = mkdtempSync(join(tmpdir(), "desktop-download-"));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert(address && typeof address === "object");
    const { run, folder } = await isolatedUpdater(root);
    for (const outcome of ["good", "corrupt"]) {
      const requests: string[] = [];
      const statuses: Status[] = [];
      let partial: string | undefined;
      let removed = false;
      let retried = false;
      let failedBytes = 0;
      globalThis.fetch = (async (url, options) => {
        requests.push(String(url));
        const route = ["digest", "cut", outcome][requests.length - 1];
        assert(route, "Unexpected retry");
        return original(`http://127.0.0.1:${address.port}/${route}`, options);
      }) as typeof fetch;

      const result = await run(manifest, baseUrl,
        (info, url, save) => downloadStableArchive(info, url, save, () => {
          assert(partial && !existsSync(partial), "The failed partial must disappear before retry");
          removed = true;
        }),
        entry => {
          statuses.push(entry);
          if (entry.status !== "download-progress") return;
          const name = readdirSync(folder).find(name => name.endsWith(".zst.partial"));
          assert(name);
          const path = join(folder, name);
          if (removed) {
            assert.equal(path, partial, "Retry must reuse the partial path");
            retried = true;
            if (entry.details?.progress === 100) assert(readFileSync(path).equals(good));
            return;
          }
          if (!pending) return;
          // Cut the connection only once the first write is visible on disk.
          const bytes = readFileSync(path);
          assert(bytes.equals(cut.subarray(0, bytes.length)));
          failedBytes = bytes.length;
          partial = path;
          pending.destroy();
          pending = undefined;
        });

      assert.deepEqual(requests, [github + ".sha256", github, mirror]);
      const success = outcome === "good";
      assert.equal(result.updateReady, success, result.error);
      assert(failedBytes > 0 && retried && partial && !existsSync(partial), "Expected two writes and no remaining partial");
      assert.equal(statuses.some(s => s.details?.progress === 100), success);
      assert.equal(statuses.some(s => s.status === "decompressing"), success);
      assert.equal(statuses.some(s => s.status === "download-complete"), success);
      if (success) {
        assert(readFileSync(join(folder, "new.tar")).equals(tar));
        assert(existsSync(join(folder, ".electrobun-prepared-update.json")));
        rmSync(folder, { recursive: true });
      } else {
        assert.match(result.error, /checksum mismatch/);
        assert.deepEqual(readdirSync(folder), []);
      }
      console.log(`Desktop archive: removed ${failedBytes} failed bytes, same-path retry, ${success ? "verified and staged" : "corrupt EOF rejected before decompression"}`);
    }
  } finally {
    globalThis.fetch = original;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await checkUpdateDownload();
