import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { collectStatusColors, countStatusColors, formatStatusColorsAllowlist, type StatusColorsAllowlist } from "../../scripts/update-status-colors-allowlist";

const ALLOWLIST = new URL("./status-colors-allowlist.json", import.meta.url);
const UPDATE = "bun scripts/update-status-colors-allowlist.ts";

test("market views take marketUp and marketDown, not the positive and negative of a state", async () => {
  const text = await Bun.file(ALLOWLIST).text();
  const allowlist: StatusColorsAllowlist = JSON.parse(text);
  const allowed = Object.assign({}, ...Object.values(allowlist)) as Record<string, number>;
  const current = collectStatusColors(resolve(import.meta.dir, "../.."));
  const changed = [...new Set([...Object.keys(current), ...Object.keys(allowed)])].sort()
    .filter((file) => current[file] !== allowed[file])
    .map((file) => `${file}: ${current[file] ?? 0} (allowlist says ${allowed[file] ?? 0})`);
  expect(changed, "The uses of `positive` and `negative` changed. They say good or bad news about a state and stay as they are for a"
    + " reader who has gains in red. A gain or a loss, a buy or a sell, a call or a put, a beat or a miss takes `priceColor`, `colors.marketUp`"
    + ` and \`colors.marketDown\`, or the tones of the same names. For a state, or a line that is only green, run \`${UPDATE}\`.`).toEqual([]);
  expect(Object.keys(allowlist[""] ?? {}), "Say what the colour means in these files: move them under a heading of the allowlist.").toEqual([]);
  expect(text, `Run \`${UPDATE}\` to sort the allowlist.`).toBe(formatStatusColorsAllowlist(allowlist));
});

test("the count sees every way a file takes the two colours, and nothing else", () => {
  const uses = [
    "const tone = up ? colors.positive : colors.negative;",
    "const { positive, negative: down } = useThemeColors();",
    "console.log(cliStyles.positive(text), cliStyles.negative(text));",
    `<Text tone="positive" /><Notice tone='negative' />`,
    `<Badge tone={up ? "positive" : "negative"} />`,
    "color: var(--gloom-positive); background: var(--gloom-negative);",
  ];
  expect(uses.map(countStatusColors)).toEqual([2, 1, 2, 2, 2, 2]);
  const others = [
    "// colors.positive is good news",
    "return { ...positive(value) ? { value } : {} };",
    "const tone = colors.marketUp; const positiveGaps = [];",
    `<Notice tone="marketUp" />`,
  ];
  expect(others.map(countStatusColors)).toEqual([0, 0, 0, 0]);
});
