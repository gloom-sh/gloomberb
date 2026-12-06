import { expect, test } from "bun:test";

/**
 * Every runtime name a plugin can import, which also proves each subpath in
 * package.json resolves. Removing or renaming a name breaks every installed
 * plugin that imports it the moment it loads, while a type never does, so a
 * change here has to be deliberate: deprecate first, then list the removal
 * in REMOVED_HOST_EXPORTS (src/plugins/compat.ts), as PLUGINS.md describes.
 * Update with `bun test --update-snapshots src/public/public-api.test.ts`.
 */
test("the runtime exports of every public subpath are the reviewed ones", async () => {
  const pkg = JSON.parse(await Bun.file(new URL("../../package.json", import.meta.url)).text());
  const exported: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(pkg.exports as Record<string, string>)) {
    if (subpath === "./package.json") continue;
    const mod = await import(new URL(`../../${target.replace(/^\.\//, "")}`, import.meta.url).href);
    exported[subpath] = Object.keys(mod).sort();
  }
  expect(exported).toMatchSnapshot();
});

test("a public formatter handed to map or to a column's format(value, row) reads its value alone", async () => {
  const { formatPercent } = await import("./utils");
  // map passes the index second, a column format the row: neither may set the decimals (an index of 101 threw).
  const values = Array.from({ length: 120 }, (_, index) => (index % 3 === 0 ? 0.0123 : index % 3 === 1 ? -0.00001 : 0.5));
  expect([...new Set(values.map(formatPercent))]).toEqual(["+1.23%", "0.00%", "+50.00%"]);
  const format: (value: number, row: Record<string, unknown>) => string = formatPercent;
  expect(format(0.0123, { indirectPercent: 0.0123 })).toBe("+1.23%");
});

test("public number formatters and signedColor round before picking sign and tone", async () => {
  const { formatNumber, formatPercentRaw, signedFixed } = await import("./utils");
  const { signedColor } = await import("../components");
  const { number: attentionNumber, signed: attentionSigned } = await import("../plugins/builtin/alt-data/attention/model");
  const colors = { positive: "green", negative: "red", textMuted: "neutral" } as never;

  expect(formatNumber(-0.004, 2)).toBe("0.00");
  expect(formatNumber(-0.005, 2)).toBe("-0.01");
  expect(formatNumber(0.004, 2)).toBe("0.00");
  expect(formatNumber(0.015, 2)).toBe("0.02");
  expect(formatNumber(-0.015, 2)).toBe("-0.02");
  expect(formatNumber(1.15, 1)).toBe("1.2");
  expect(formatNumber(0, 0)).toBe("0");
  expect(formatNumber(-0.004, 0)).toBe("0");
  expect(formatNumber(-0, 2)).toBe("0.00");

  expect(signedFixed(-0.004, 2)).toBe("0.00");
  expect(signedFixed(-0.005, 2)).toBe("-0.01");
  expect(signedFixed(0.004, 2)).toBe("0.00");
  expect(signedFixed(0, 0)).toBe("0");

  expect(formatPercentRaw(-0.004)).toBe("0.00%");
  expect(formatPercentRaw(-0.005)).toBe("-0.01%");
  expect(formatPercentRaw(0.004)).toBe("0.00%");
  expect(formatPercentRaw(0)).toBe("0.00%");

  expect(signedColor(-0.004, colors, 2)).toBe("neutral");
  expect(signedColor(-0.005, colors, 2)).toBe("red");
  expect(signedColor(0.004, colors, 2)).toBe("neutral");
  expect(signedColor(0.005, colors, 2)).toBe("green");
  expect(signedColor(0.015, colors, 2)).toBe("green");
  expect(signedColor(-0.015, colors, 2)).toBe("red");
  expect(signedColor(0, colors, 0)).toBe("neutral");
  expect(signedColor(-0.4, colors, 0)).toBe("neutral");
  expect(signedColor(-0.5, colors, 0)).toBe("red");
  expect(signedColor(Number.NaN, colors, 2)).toBe("neutral");

  expect(attentionNumber(-0.004, 2)).toBe("0.00");
  expect(attentionNumber(0, 0)).toBe("0");
  expect(attentionSigned(-0.004)).toBe("0.00");
  expect(attentionSigned(-0.005)).toBe("-0.01");
  expect(attentionSigned(0.004)).toBe("0.00");
  expect(attentionSigned(0.015)).toBe("+0.02");
  expect(attentionSigned(-0.015)).toBe("-0.02");
  expect(attentionSigned(0, "", 0)).toBe("0");
});

test("a bundled external plugin uses the host's React and public hooks", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { useAssetData } = await import("./react");
  const { bundleExternalPlugin } = await import("../plugins/bundle");
  const { installPluginHostModules } = await import("../plugins/host-modules");
  const dir = await mkdtemp(join(tmpdir(), "gloom-public-plugin-"));
  try {
    await Bun.write(join(dir, "package.json"), JSON.stringify({ name: "smoke-plugin", main: "index.tsx" }));
    await Bun.write(join(dir, "index.tsx"), `
      import { createElement, useState } from "react";
      import { useAssetData } from "gloomberb/react";
      export default {
        id: "smoke-plugin", name: "Smoke", version: "1.0.0", useAssetData,
        component() { return createElement("div", null, useState("ready")[0]); },
      };
    `);
    await installPluginHostModules();
    const bundle = await bundleExternalPlugin(dir, join(dir, "out"));
    const plugin = (await import(bundle.outputPath)).default;
    expect(plugin.useAssetData).toBe(useAssetData);
    expect(renderToStaticMarkup(createElement(plugin.component))).toBe("<div>ready</div>");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
