import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Every use of a theme's `positive` and `negative`, which say good or bad news about a state and never
 * turn around. A market figure takes `marketUp` and `marketDown` instead (docs/pane-conventions.md,
 * "Colour"): a reader who has gains in red would otherwise see one view against all the others.
 *
 * This counts, per file, the reads of the two colours, the tones and words of the same names and the CSS
 * variables. `src/architecture/status-colors.test.ts` holds each file to its count in
 * `src/architecture/status-colors-allowlist.json`, which lists the files under what the colour means there.
 *
 *   bun scripts/update-status-colors-allowlist.ts
 *
 * It updates the counts and puts a file it does not know under "", for you to move.
 */

const ROOT = join(import.meta.dir, "..");
const ALLOWLIST = join(ROOT, "src/architecture/status-colors-allowlist.json");

/** Where the two colours are defined, and the dictionaries, whose keys are English words. */
const SKIPPED = /^src\/(?:theme|i18n)\//;

const PATTERN = new RegExp([
  // A read of the colour, or a call that prints in it (`cliStyles.positive`), and not a spread (`...positive(x)`).
  /(?<!\.\.)\.(?:positive|negative)\b/.source,
  /["'`](?:positive|negative)["'`]/.source,
  /--gloom-(?:positive|negative)\b/.source,
  // const { positive } = useThemeColors()
  /\{[^{}=;]*\b(?:positive|negative)\b[^{}=;]*\}\s*=(?!=)/.source,
].join("|"), "g");

/** What the colour means -> the files that use it so, with how often. */
export type StatusColorsAllowlist = Record<string, Record<string, number>>;

function sourceFiles(dir: string, result: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, result);
    else if (/\.(tsx?|css)$/.test(entry.name) && !entry.name.includes(".test.")) result.push(path);
  }
  return result;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** How often one file's source uses them, outside its comments. */
export function countStatusColors(source: string): number {
  return stripComments(source).match(PATTERN)?.length ?? 0;
}

/** Uses per file, by path from the repository root. */
export function collectStatusColors(root = ROOT): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of sourceFiles(join(root, "src")).sort()) {
    const path = relative(root, file).split(sep).join("/");
    if (SKIPPED.test(path)) continue;
    const count = countStatusColors(readFileSync(file, "utf8"));
    if (count > 0) counts[path] = count;
  }
  return counts;
}

export function formatStatusColorsAllowlist(groups: StatusColorsAllowlist): string {
  const byName = <T>(record: Record<string, T>) => Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  return `${JSON.stringify(Object.fromEntries(byName(groups).map(([meaning, files]) => [meaning, Object.fromEntries(byName(files))])), null, 2)}\n`;
}

if (import.meta.main) {
  const previous: StatusColorsAllowlist = await Bun.file(ALLOWLIST).exists() ? await Bun.file(ALLOWLIST).json() : {};
  const meaningOf = new Map(Object.entries(previous).flatMap(([meaning, files]) => Object.keys(files).map((file) => [file, meaning])));
  const next: StatusColorsAllowlist = {};
  for (const [file, count] of Object.entries(collectStatusColors())) (next[meaningOf.get(file) ?? ""] ??= {})[file] = count;
  await Bun.write(ALLOWLIST, formatStatusColorsAllowlist(next));
  const unknown = Object.keys(next[""] ?? {});
  console.log(`${Object.values(next).flatMap(Object.keys).length} files in ${relative(ROOT, ALLOWLIST)}`);
  if (unknown.length) console.log(`Move these to marketUp and marketDown, or under what the colour means there:\n${unknown.join("\n")}`);
}
