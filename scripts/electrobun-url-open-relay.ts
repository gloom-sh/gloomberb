/**
 * Builds the macOS URL and menu click relay (src/renderers/electrobun/native/
 * url-open-relay.c) into a desktop bundle, beside Electrobun's native wrapper,
 * where the patched SDK registers it as the app's URL and menu handlers.
 * Without it a link that starts the app arrives unreadable, and so can a click
 * in a menu: the SDK logs that and falls back to the handlers it had. A build
 * for users fails without it; a dev build only warns.
 */
import { existsSync } from "fs";
import { join, resolve } from "path";

const URL_OPEN_RELAY_LIBRARY = "liburl-open-relay.dylib";

const SOURCE = resolve(import.meta.dir, "..", "src", "renderers", "electrobun", "native", "url-open-relay.c");
/** The oldest macOS Electrobun's own native libraries run on. */
const MACOS_MIN_VERSION = "14.0";

/** The relay in `runtimePath`, or null when a dev build could not make it. */
export function buildUrlOpenRelay(runtimePath: string, arch: "arm64" | "x64"): string | null {
  const output = join(runtimePath, URL_OPEN_RELAY_LIBRARY);
  let failure: string;
  try {
    const built = Bun.spawnSync({
      cmd: [
        "clang",
        "-dynamiclib",
        "-O2",
        "-Wall",
        "-Werror",
        "-arch", arch === "x64" ? "x86_64" : "arm64",
        `-mmacosx-version-min=${MACOS_MIN_VERSION}`,
        "-install_name", `@loader_path/${URL_OPEN_RELAY_LIBRARY}`,
        "-o", output,
        SOURCE,
      ],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (built.exitCode === 0 && existsSync(output)) {
      console.log(`Built the URL relay: ${output}`);
      return output;
    }
    failure = `clang exited with ${built.exitCode}`;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const message = `Could not build ${URL_OPEN_RELAY_LIBRARY} (${failure}): a link that starts the app or a click in a menu would arrive unreadable`;
  if ((process.env.ELECTROBUN_BUILD_ENV ?? "dev") !== "dev") throw new Error(message);
  console.warn(message);
  return null;
}
