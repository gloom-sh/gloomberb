/**
 * The files a stable release has to carry, and the check the Release workflow
 * runs on them before it uploads anything:
 *
 *   bun scripts/release-assets.ts check <folder>
 *
 * The upload publishes the release, and a release with one platform missing
 * leaves that platform's installs, self-updates and desktop updates on a 404.
 * So a missing file fails the release job here, by name, and the draft stays
 * a draft. The run's next attempt builds what is missing, runs the release job
 * once more, and that publishes it. rerun-release.yml starts that attempt when
 * GitHub only had no machine for a build; after any other failure a person
 * does, with `gh run rerun <run> --failed`.
 *
 * The terminal binaries are read from the build matrices in
 * build-release-assets.yml (`build`, and `build-windows`, which signs), so a
 * platform added there is expected here too.
 */
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { legacyDesktopFiles } from "./write-legacy-desktop-files";

const BUILD_WORKFLOW = join(import.meta.dir, "../.github/workflows/build-release-assets.yml");

/**
 * What the desktop jobs make under the app's name: the update manifest and
 * archive installed apps update from, the installers the download page links,
 * and the zip Homebrew and install.sh put on a Mac.
 */
const WINDOWS_PREFIX = "stable-win-x64-";
const WINDOWS_INSTALLER = `${WINDOWS_PREFIX}GloomSetup.exe`;
const DESKTOP_DOWNLOADS = [
  "stable-macos-arm64-Gloom.app.tar.zst",
  "stable-macos-arm64-Gloom.dmg",
  "stable-macos-arm64-Gloom.app.zip",
  `${WINDOWS_PREFIX}Gloom.tar.zst`,
  WINDOWS_INSTALLER,
];
const DESKTOP_FILES = [...DESKTOP_DOWNLOADS, "stable-macos-arm64-update.json", `${WINDOWS_PREFIX}update.json`];

/**
 * build-windows-installer.ps1 makes the installer without the prefix and
 * copies it under it; links to the unprefixed name still reach that one.
 */
const UNPREFIXED_WINDOWS_INSTALLER = WINDOWS_INSTALLER.slice(WINDOWS_PREFIX.length);

/** The macOS job packs this one itself, for a Homebrew cask that still installs Gloomberb.app. */
const LEGACY_HOMEBREW_ZIP = "stable-macos-arm64-Gloomberb.app.zip";

interface BuildWorkflow {
  jobs?: Record<string, { strategy?: { matrix?: { include?: unknown } } } | null>;
}

/** The terminal builds: the build matrix, and the Windows build apart from it so that only it takes a signing environment. */
const TERMINAL_BUILD_JOBS = ["build", "build-windows"];

/** The gzipped binary each entry of the build matrices uploads: `gloomberb-linux-x64.gz`, `gloomberb-windows-x64.exe.gz`. */
export function terminalAssets(workflowYaml: string): string[] {
  const jobs = (Bun.YAML.parse(workflowYaml) as BuildWorkflow | null)?.jobs;
  const include = TERMINAL_BUILD_JOBS.flatMap((job) => {
    const entries = jobs?.[job]?.strategy?.matrix?.include;
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error(`build-release-assets.yml has no ${job} matrix to read the terminal binaries from`);
    }
    return entries;
  });
  return include.map((entry: { asset?: unknown } | null) => {
    const asset = entry?.asset;
    if (typeof asset !== "string" || !asset.startsWith("gloomberb-")) {
      throw new Error(`A build matrix entry names no gloomberb-* asset: ${JSON.stringify(entry)}`);
    }
    // scripts/build.ts names the Windows binary .exe before it gzips it.
    return `${asset}${asset.startsWith("gloomberb-windows-") ? ".exe" : ""}.gz`;
  });
}

/** Both the release and a later mirror repair use the current names. Checksums stay on GitHub. */
export function mirrorAssets(): string[] {
  const binaries = terminalAssets(readFileSync(BUILD_WORKFLOW, "utf8"));
  return [...binaries.map((name) => name.replace(/^gloomberb-/, "gloom-")), ...DESKTOP_DOWNLOADS];
}

export function expectedReleaseAssets(workflowYaml: string): string[] {
  return [
    ...terminalAssets(workflowYaml),
    ...DESKTOP_FILES,
    UNPREFIXED_WINDOWS_INSTALLER,
    // Installs from before the rename update from these names.
    ...legacyDesktopFiles(DESKTOP_FILES).map((file) => file.legacy),
    LEGACY_HOMEBREW_ZIP,
  ];
}

if (import.meta.main) {
  const [command, dir] = process.argv.slice(2);
  if (command !== "check" || !dir) {
    console.error("Usage: bun scripts/release-assets.ts check <folder>");
    process.exit(2);
  }
  const expected = expectedReleaseAssets(await Bun.file(BUILD_WORKFLOW).text());
  const present = new Set(existsSync(dir) ? readdirSync(dir) : []);
  const missing = expected.filter((name) => !present.has(name));
  if (missing.length > 0) {
    const rerun = process.env.GITHUB_RUN_ID ? `gh run rerun ${process.env.GITHUB_RUN_ID} --failed` : "gh run rerun <run> --failed";
    console.error(`::error title=Release held back::${missing.length} of ${expected.length} release files were not built: ${missing.join(", ")}`);
    console.error("Nothing was uploaded and the draft stays a draft. If a build only got no machine from GitHub, the next attempt starts by itself and publishes the release.");
    console.error(`If a build failed, fix the cause first; \`${rerun}\` then builds the files again and publishes the release.`);
    process.exit(1);
  }
  console.log(`All ${expected.length} release files are here:`);
  for (const name of expected) console.log(`  ${name}`);
}
