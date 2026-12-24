import { builtinPolyfillScript, POLYFILLED_BUILTINS } from "../src/renderers/dom/build-assets";

/**
 * Built-ins that an engine our pages run on lacks and no polyfill installs:
 * the oldest web view is Safari 17.0's, on macOS 14.0 (the app's minimum).
 * Such a call throws "is not a function" there and works wherever we develop,
 * so the web audit (audit-web-bundle.ts) and every desktop view build
 * (build-electrobun-view.ts) refuse it. A method whose name does not say what
 * it is called on (`set.union()`) cannot be told apart here.
 */
const NOT_POLYFILLED = [
  "Object.groupBy", "Array.fromAsync", "Promise.try", "Iterator.from", "Iterator.concat", "RegExp.escape", "URL.parse",
  "Error.isError", "Math.sumPrecise", "Temporal.Now", "new Intl.Segmenter", "new Intl.DurationFormat",
];
/** `map.values().some()`: an iterator helper. `flatMap` is left out, for classes of ours whose `entries()` is an array. */
const ITERATOR_HELPER = /\.(?:values|keys|entries)\(\)\??\.(?:map|filter|take|drop|reduce|toArray|forEach|some|every|find)\b/g;

const calls = (code: string, names: readonly string[]) => names
  .filter((name) => new RegExp(`${name.startsWith(".") ? "" : "\\b"}${name.replaceAll(".", "\\.")}\\b`).test(code));

/** Failures for code that runs once the page's bundle has installed the polyfills: the bundle itself, a lazy chunk, a plugin. */
export function builtinFailures(name: string, code: string): string[] {
  return [...calls(code, NOT_POLYFILLED), ...new Set(code.match(ITERATOR_HELPER))]
    .map((call) => `${name}: calls ${call}, which some browsers or macOS versions Gloom runs on lack. Write it another way, or add it to src/renderers/dom/builtin-polyfills.ts`);
}

/** Failures for a page's own bundle, which has to start with the polyfills. */
export async function pageBundleFailures(name: string, code: string): Promise<string[]> {
  return [
    ...(code.startsWith(await builtinPolyfillScript()) ? [] : [`${name}: does not start with the polyfills (src/renderers/dom/builtin-polyfills.ts)`]),
    ...builtinFailures(name, code),
  ];
}

/** Failures for a script that runs before the page's bundle, so before any polyfill. */
export function earlyScriptFailures(name: string, code: string): string[] {
  return [
    ...calls(code, POLYFILLED_BUILTINS).map((call) => `${name}: calls ${call} before any polyfill has run`),
    ...builtinFailures(name, code),
  ];
}
