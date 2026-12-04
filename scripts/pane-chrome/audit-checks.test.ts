import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizePaneLayout } from "../../src/types/config";
import { testAppEnv } from "../test-app-env";
import { needsAuditRegistry } from "./audit-scope";
import type { PaneCatalogEntry } from "../../src/cli/pane-functions/catalog";
import type { RegistryPlugin } from "../../src/plugins/marketplace/model";
import { assessCapture, functionCards, planSignedIn, planSweep } from "./data-sweep";
import { planPlugins } from "./data-sweep-plugins";
import { researchTabOwner } from "./research-tab-owner";
import { terminalFallbackInstance, terminalRenderFailure } from "./terminal-reach-policy";
import { checkTokens, type ResultLine, viewKey } from "./ui-tokens";
import { resolveUiTokensScope, type BuiltinScopeIndex } from "./ui-tokens-scope";

const emptyIndex: BuiltinScopeIndex = {
  sourceFiles: new Set(), reverseImports: new Map(), dirTokens: new Map(), fullSweepDirs: new Set(),
};

test("terminal renderer and harness changes cannot skip the UI workflow", () => {
  for (const file of ["src/renderers/opentui/host.tsx", "scripts/tui-benchmark-harness.ts"]) {
    expect(resolveUiTokensScope([file], emptyIndex).mode).toBe("full");
  }
  expect(resolveUiTokensScope(["docs/pane-conventions.md"], emptyIndex).mode).toBe("skip");
});

test("registry setup is only needed for a full sweep or nonlocal targets", () => {
  const catalog = [{ token: "TOP" }];
  expect(needsAuditRegistry(catalog, ["TOP", "session-cards", "pane-menu"])).toBe(false);
  expect(needsAuditRegistry(catalog, ["TOP", "EXTERNAL"])).toBe(true);
  expect(needsAuditRegistry(catalog, undefined)).toBe(true);
});

test("terminal fallbacks pin ticker-required panes even if their shortcuts take no ticker", () => {
  const instance = terminalFallbackInstance({ token: "IBKR", paneId: "ibkr-trading" });
  const dockRoot = { kind: "pane" as const, instanceId: instance.instanceId };
  expect(instance.binding).toEqual({ kind: "fixed", symbol: "AAPL" });
  expect(normalizePaneLayout({ dockRoot, instances: [instance], floating: [], detached: [] }).dockRoot).toEqual(dockRoot);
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

test("pane data sweep passes a lock on a partner's own plan only where reviewed and where every lock names that plan", () => {
  // A Gloom Pro session's TheBuildout board: themes drawn, companies behind TheBuildout's own plan.
  const capture = (lock: string, plan?: string) => ({
    stdout: JSON.stringify({ ok: true, data: {
      kind: "pane-screenshot", usable: true, complete: true, empty: false, rowCount: 5, symbols: [],
      render: {
        visibleText: `TheBuildout Themes Companies Sites Intel Companies 97 TICKER COMPANY ROLE TIER MKT CAP ${lock}`,
        errorStateDetected: false, emptyStateDetected: false, loadingStateDetected: false,
        truncationReasons: [], errorStateMarkers: [], emptyStateMarkers: [],
        accessGate: "pro", ...(plan ? { partnerLock: { plan, text: [lock] } } : {}),
      },
    } }),
    stderr: "", exitCode: 0, timedOut: false,
  });
  const named = "Unlock companies with TheBuildout Pro";
  const partner = assessCapture(capture(named, "TheBuildout Pro"), "TBO");
  expect(partner.status).toBe("partner-lock");
  expect(partner.states).toEqual(["partner-lock:TheBuildout"]);
  expect(partner.reason).toBe("TheBuildout Pro locks part of TBO: TheBuildout's own plan, which the Gloom Pro session does not include");
  // A lock that reads as Gloom's own Pro, an unmarked lock and a pane nobody reviewed stay failures.
  expect(assessCapture(capture("Unlock companies with Pro", "TheBuildout Pro"), "TBO").status).toBe("failure");
  const gloom = assessCapture(capture(named), "TBO");
  expect([gloom.status, gloom.states]).toEqual(["failure", ["access:pro"]]);
  expect(assessCapture(capture(named, "TheBuildout Pro"), "GPU").status).toBe("failure");
});

const catalogEntry = (token: string, paneId: string, argKind?: string) => ({
  token, paneId, label: token, description: "", paneName: token, aliases: [], keywords: [], defaultSettings: {},
  ...(argKind ? { argKind } : {}), capability: { screenshotReadiness: "live-dom", options: [] },
}) as unknown as PaneCatalogEntry;

test("pane data sweep measures the plugins that left the app in the signed-in lane as before, and reviews STORES and AKPI", () => {
  const builtIn = [catalogEntry("STORES", "store-footprints", "free-text"), catalogEntry("AKPI", "alt-kpis", "free-text")];
  const moved = [
    catalogEntry("TBO", "buildout"),
    catalogEntry("TBOC", "buildout-company", "ticker"),
    catalogEntry("x-feed", "twitter-feed", "free-text"),
    catalogEntry("MAP", "world-venue-map"),
  ];
  // The docs snapshot still lists TBO, TBOC, TWIT and MAP under no plugin: they are the plugins' cards, not card-only functions.
  const cards = functionCards().filter((card) => ["TBO", "TBOC", "TWIT", "MAP"].includes(card.code));
  expect(planSweep(builtIn, cards).map((item) => [item.id, item.args, item.status])).toEqual([["AKPI/default", [], undefined], ["STORES/default", [], undefined]]);
  const signedIn = planSignedIn([...builtIn, ...moved], new Set(builtIn.map((entry) => entry.token)), new Set());
  expect(signedIn.map((item) => [item.id, item.token, item.args, item.plugin, item.signedIn, item.status])).toEqual([
    ["MAP/default", "MAP", [], "world-map", true, undefined],
    ["TBO/default", "TBO", [], "buildout", true, undefined],
    ["TBOC/us-large", "TBOC", ["AAPL"], "buildout", true, undefined],
    ["TBOC/us-small", "TBOC", ["PLPC"], "buildout", true, undefined],
    ["TBOC/us-micro", "TBOC", ["DWSN"], "buildout", true, undefined],
    ["TBOC/non-us", "TBOC", ["7203:JPX"], "buildout", true, undefined],
    ["TWIT/reviewed-input", "x-feed", ["$NVDA"], "twitter", true, undefined],
  ]);
  // A plugin that did not load reports on each code; a function no reviewed plugin provides, or a code a loaded one lost, is missing.
  const partial = planSignedIn([moved[0]!, catalogEntry("TBOX", "buildout-x")], new Set(), new Set(["twitter", "world-map"]));
  expect(partial.map((item) => [item.id, item.plugin, item.status])).toEqual([
    ["TBO/default", "buildout", undefined], ["TBOX/default", undefined, "missing"], ["TBOC/plugin", "buildout", "missing"], ["TWIT/plugin", "twitter", undefined], ["MAP/plugin", "world-map", undefined],
  ]);
  // The registry lists all three with no codes: no sessionless plugin-lane case, unless it names another repository.
  const listed = (id: string, repo: string) => ({ id, repo }) as RegistryPlugin;
  const moves = (feed: RegistryPlugin[]) => planPlugins(feed, cards).filter((item) => item.plugin === "buildout" || item.plugin === "twitter" || item.plugin === "world-map");
  expect(moves([listed("buildout", "gloom-sh/gloom-buildout"), listed("twitter", "gloom-sh/gloom-twitter"), listed("world-map", "gloom-sh/gloom-map")])).toEqual([]);
  expect(moves([listed("buildout", "someone/gloom-buildout")]).map((item) => [item.id, item.status])).toEqual([["TBO/plugin", "missing"], ["TBOC/plugin", "missing"]]);
});

test("pane data sweep reads an attention board that has published nothing as expected-empty, and a feed that is off as a failure", () => {
  const empty = (text: string) => ({
    stdout: JSON.stringify({ ok: true, data: {
      kind: "pane-screenshot", usable: false, complete: true, empty: true, rowCount: 0, symbols: [],
      render: { visibleText: text, errorStateDetected: false, emptyStateDetected: true, loadingStateDetected: false,
        emptyStateText: [text], truncationReasons: [], errorStateMarkers: [], emptyStateMarkers: [] },
    } }),
    stderr: "", exitCode: 2, timedOut: false,
  });
  const forTicker = "No research attention data is published yet for 6758:JPX.";
  expect(assessCapture(empty("No research attention data published yet."), "gloom-trending").status).toBe("expected-empty");
  expect(assessCapture(empty(forTicker), "ATTN").status).toBe("expected-empty");
  expect(assessCapture(empty(forTicker), "gloom-trending").status).toBe("failure");
  expect(assessCapture(empty("Research attention feed is not available yet."), "gloom-trending").status).toBe("failure");
});
