import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { testAppEnv } from "../test-app-env";
import { needsAuditRegistry } from "./audit-scope";
import { researchTabOwner } from "./research-tab-owner";
import { terminalFallbackInstance, terminalRenderFailure } from "./terminal-reach-policy";
import { checkTokens, type ResultLine, viewKey } from "./ui-tokens";
import { resolveUiTokensScope, sweepJobs, type BuiltinScopeIndex } from "./ui-tokens-scope";
import { shardOf } from "./web-app";

const emptyIndex: BuiltinScopeIndex = {
  sourceFiles: new Set(), reverseImports: new Map(), dirTokens: new Map(), fullSweepDirs: new Set(),
};

test("terminal renderer and harness changes cannot skip the UI workflow", () => {
  for (const file of ["src/renderers/opentui/host.tsx", "scripts/tui-benchmark-harness.ts"]) {
    expect(resolveUiTokensScope([file], emptyIndex).mode).toBe("full");
  }
  expect(resolveUiTokensScope(["docs/pane-conventions.md"], emptyIndex).mode).toBe("skip");
});

test("the full sweep opens every function once a surface, from the snapshot's half that holds it", () => {
  for (const token of ["TOP", "CAT", "OMON", "GEX", "PORT", "JOBS", "ibkr-trading"]) {
    for (const sweep of ["web", "terminal"] as const) {
      const jobs = sweepJobs("full").filter((job) => job[sweep] && shardOf(token, Number(job.shard.split("/")[1])) === Number(job.shard.split("/")[0]));
      expect(jobs.map((job) => job.replay)).toEqual([String(shardOf(token, 2) + 1)]);
    }
  }
});

test("registry setup is only needed for a full sweep or nonlocal targets", () => {
  const catalog = [{ token: "TOP" }];
  expect(needsAuditRegistry(catalog, ["TOP", "session-cards", "pane-menu"])).toBe(false);
  expect(needsAuditRegistry(catalog, ["TOP", "EXTERNAL"])).toBe(true);
  expect(needsAuditRegistry(catalog, undefined)).toBe(true);
});

test("terminal fallbacks pin ticker-required panes even if their shortcuts take no ticker", () => {
  expect(terminalFallbackInstance({ token: "IBKR", paneId: "ibkr-trading" }).binding).toEqual({ kind: "fixed", symbol: "AAPL" });
  expect(terminalFallbackInstance({ token: "INS", paneId: "insider" }).binding).toEqual({ kind: "none" });
});

test("only the known Context registry render error is a terminal compatibility warning", () => {
  const entry = { paneId: "context-circuit", plugin: "context" };
  const error = { id: 1, timestamp: 0, level: "error" as const, source: "context", message: "Pane context-circuit stopped rendering: window is not defined" };
  const unexpected = { ...error, message: "Pane context-circuit stopped rendering: Unexpected error" };
  expect(terminalRenderFailure(entry, [error])?.warning).toBe(true);
  expect(terminalRenderFailure(entry, [error, unexpected])).toEqual({ message: unexpected.message, warning: false });
  expect(terminalRenderFailure(entry, [{ ...error, source: "other" }])?.warning).toBe(false);
  expect(terminalRenderFailure({ paneId: entry.paneId }, [error])?.warning).toBe(false);
  expect(terminalRenderFailure({ paneId: "top-stories" }, [error])).toBeUndefined();
});

test("terminal reach fails empty and incomplete runs without loading plugins for shell views", async () => {
  const parent = join(homedir(), ".cache", "gloom-smoke");
  await mkdir(parent, { recursive: true });
  const cache = await mkdtemp(join(parent, "terminal-reach-test-"));
  const run = (tokens: string, ...args: string[]) => Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "terminal-reach.tsx"), "--only", tokens, ...args],
    env: testAppEnv({ PANE_CHROME_CACHE: cache, GITHUB_STEP_SUMMARY: "" }),
    timeout: 20_000,
    stderr: "pipe",
  });
  try {
    const empty = run("session-cards", "--registry");
    expect(empty.exitCode).toBe(1);
    expect(empty.stdout.toString()).toContain("No terminal views were measured");
    expect(await Bun.file(join(cache, "ui-tokens-replay", "plugins.lock.json")).exists()).toBe(false);

    const incomplete = run("TOP,NOT-A-FUNCTION", "--jobs", "2");
    expect(incomplete.exitCode).toBe(1);
    expect(incomplete.stdout.toString()).toContain("1 functions at");
    expect(incomplete.stdout.toString()).toContain("Could not open or measure:** NOT-A-FUNCTION (not in the function catalog)");
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}, 45_000);

test("registry research tabs are warn-only without exempting their built-in pane or new findings in registry panes", () => {
  const getOwner = (tabId: string) => tabId === "signals-addon" ? "addon" : undefined;
  expect(researchTabOwner("other-pane", "tab:signals-addon", getOwner)).toBeUndefined();
  expect(researchTabOwner("ticker-research", "financials", getOwner)).toBeUndefined();
  const plugin = researchTabOwner("ticker-research", "tab:signals-addon", getOwner);
  expect(plugin).toBe("addon");

  const root: ResultLine = {
    id: "DES--root", kind: "pane", token: "DES", view: "root", width: 640,
    measure: {
      edge: { width: 640, height: 480 }, inset: null, column: null, palette: {}, scrollbar: 0,
      texts: [], elements: [], rows: [], media: 0, gated: false, detailOpen: false, text: "",
    },
    reach: { height: 480, bodyHeight: 420, unreachable: [{ px: 20, component: "Body", chain: "Body", sample: "A clipped row", path: "body" }] },
  };
  const tab: ResultLine = { ...root, id: "DES--tab-signals-addon", view: "tab", plugin, pluginTab: true };
  const standalone: ResultLine = { ...root, id: "ADDON--root", token: "ADDON", plugin };
  const known = { views: [tab, standalone].map((result) => viewKey(result.id, result.width)), values: [] };
  const checked = checkTokens([root, tab, standalone], {}, { plugins: new Set(["addon"]), known });
  expect(checked.failing.map((violation) => violation.view)).toEqual([root.id, standalone.id]);
  expect(checked.warned.map((violation) => violation.plugin)).toEqual(["addon"]);
  expect(checkTokens([tab], {}, { plugins: new Set(), known }).failing).toHaveLength(1);
});
