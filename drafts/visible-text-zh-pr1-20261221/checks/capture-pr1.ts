import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = "/private/tmp/gloomberb-visible-text-audit-ed50";
const out = resolve(import.meta.dir, "..", "web-evidence");
const screens = resolve(out, "screens");
mkdirSync(screens, { recursive: true });
const { launchBrowser, evaluate, waitFor, sleep } = await import(resolve(root, "scripts/pane-chrome/browser.ts"));
const { createReplay, serveWebApp, loadLayout, routeDirectReads, shot, key, settle } = await import(resolve(root, "scripts/pane-chrome/web-app.ts"));

const CONFIG_KEY = "gloomberb.web.config.v1";
const TICKERS_KEY = "gloomberb.web.tickers.v1";
const EMPTY_LAYOUT = { dockRoot: null, instances: [], floating: [], detached: [] };
const replayDir = "/Users/lbm7/Workspace/studios/investment/projects/gloomberb/drafts/pr3514-main-ed50-20261220/readonly-current/replay";
const replay = createReplay(replayDir, { offline: true });
const app = serveWebApp(resolve("/Users/lbm7/Workspace/studios/investment/projects/gloomberb/dist/web"), replay);
const browser = await launchBrowser("visible-text-zh-audit", 1280, 720);
const { cdp } = browser;

type Row = { text: string; selected: boolean; rect: { x: number; y: number; width: number; height: number } };
async function readRows(): Promise<Row[]> {
  return evaluate(cdp, `(() => {
    const panel = document.querySelector("[data-gloom-role=command-bar-panel]");
    if (!panel) return [];
    return [...panel.querySelectorAll('div[style*="border-radius: var(--gloom-radius-md)"]')].map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: String(el.innerText || "").replace(/\\s*\\n+\\s*/g, " | ").replace(/[ \\t]+/g, " ").trim(),
        selected: el.getAttribute("data-command-bar-row-selected") === "true",
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    });
  })()`);
}
async function waitRows(predicate: (rows: Row[]) => boolean, label: string, timeout = 12_000): Promise<Row[]> {
  const deadline = Date.now() + timeout;
  let rows: Row[] = [];
  while (Date.now() < deadline) {
    rows = await readRows();
    if (predicate(rows)) return rows;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for rows: ${label}; last rows: ${JSON.stringify(rows)}`);
}
async function bodyText() { return evaluate<string>(cdp, `document.body.innerText`); }
async function capture(name: string) {
  await settle(cdp, "body", 900, 8_000).catch(() => {});
  const text = await bodyText();
  await Bun.write(resolve(out, `${name}.txt`), text + "\n");
  await shot(cdp, null, resolve(screens, `${name}.png`), "png");
  console.log(name, text.length, text.slice(0, 80).replace(/\n/g, " | "));
}
async function openBar() {
  const already = await evaluate<boolean>(cdp, `(() => { const p=document.querySelector("[data-gloom-role=command-bar-panel]"); const a=document.activeElement; return !!p && !!a && (a.tagName==="INPUT"||a.tagName==="TEXTAREA"); })()`);
  if (already) return;
  await key(cdp, "p", "KeyP", 80, 2);
  await waitFor<boolean>(cdp, `(() => { const p=document.querySelector("[data-gloom-role=command-bar-panel]"); const a=document.activeElement; return !!p && !!a && (a.tagName==="INPUT"||a.tagName==="TEXTAREA"); })()`, 4_000);
}
async function typeQuery(query: string) {
  await openBar();
  await cdp.send("Input.insertText", { text: query });
  await waitFor<boolean>(cdp, `(() => { const a=document.activeElement; return !!a && "value" in a && a.value === ${JSON.stringify(query)}; })()`, 2_000);
}
async function pressEnter() { await key(cdp, "Enter", "Enter", 13); await sleep(400); }
async function pressDown() { await key(cdp, "ArrowDown", "ArrowDown", 40); await sleep(180); }
async function pressEscape() { await key(cdp, "Escape", "Escape", 27); await sleep(300); }
async function clickText(text: string) {
  const pos = await evaluate<{x:number;y:number}|null>(cdp, `(() => {
    const els=[...document.querySelectorAll("button, [role=tab], [role=button], div, span")].filter(el=>String(el.innerText||"").replace(/\\s+/g," ").trim()===${JSON.stringify(text)});
    els.sort((a,b)=>a.children.length-b.children.length);
    const el=els[0]; if(!el) return null; const r=el.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2};
  })()`);
  if (!pos) throw new Error(`No element with text ${text}`);
  await cdp.send("Input.dispatchMouseEvent", { type:"mouseMoved", x:pos.x, y:pos.y });
  await cdp.send("Input.dispatchMouseEvent", { type:"mousePressed", x:pos.x, y:pos.y, button:"left", clickCount:1 });
  await cdp.send("Input.dispatchMouseEvent", { type:"mouseReleased", x:pos.x, y:pos.y, button:"left", clickCount:1 });
  await sleep(400);
}

const richTickers = {
  "600519": {
    ticker: "600519", name: "贵州茅台", exchange: "SSE", currency: "CNY", assetCategory: "EQUITY",
    portfolios: ["main"], positions: [{ portfolio: "main", shares: 100, avgCost: 1000, currency: "CNY", broker: "manual" }],
    watchlists: [], broker_contracts: [], custom: {}, tags: [],
  },
};
async function loadScenario({ language = "zh-CN", layout = EMPTY_LAYOUT as object, focused, extraConfig = {} as Record<string, unknown>, onboardingComplete = true, tickers = richTickers as Record<string, unknown> | null } = {}) {
  const patch = await cdp.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      Object.defineProperty(navigator, "language", { get: () => ${JSON.stringify(language)} });
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === ${JSON.stringify(CONFIG_KEY)}) {
          const config = JSON.parse(value);
          Object.assign(config, ${JSON.stringify({ language, ...extraConfig })});
          value = JSON.stringify(config);
        }
        if (key === ${JSON.stringify(TICKERS_KEY)} && ${tickers ? "true" : "false"}) {
          value = ${JSON.stringify(JSON.stringify(tickers ?? {}))};
        }
        const result = save.call(this, key, value);
        if (key === ${JSON.stringify(CONFIG_KEY)} && ${tickers ? "true" : "false"} && !localStorage.getItem(${JSON.stringify(TICKERS_KEY)})) {
          save.call(this, ${JSON.stringify(TICKERS_KEY)}, ${JSON.stringify(JSON.stringify(tickers ?? {}))});
        }
        return result;
      };
    })();`,
  });
  await loadLayout(cdp, app.url, replay, layout, focused, { theme: "white", freshResources: true, onboardingComplete });
  await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: patch.identifier });
  await sleep(1_500);
}
function researchLayout(symbol: string) {
  return {
    dockRoot: { kind: "pane", instanceId: "research:audit" },
    instances: [{ instanceId: "research:audit", paneId: "ticker-research", binding: { kind: "fixed", symbol }, params: {}, settings: {} }],
    floating: [], detached: [],
  };
}
function financialLayout(symbol: string) {
  return {
    dockRoot: { kind: "pane", instanceId: "financial:audit" },
    instances: [{ instanceId: "financial:audit", paneId: "financial-analysis", binding: { kind: "fixed", symbol }, params: {}, settings: {} }],
    floating: [], detached: [],
  };
}
function dividendLayout(symbol: string) {
  return {
    dockRoot: { kind: "pane", instanceId: "dividend:audit" },
    instances: [{ instanceId: "dividend:audit", paneId: "dividend-yield", binding: { kind: "fixed", symbol }, params: {}, settings: {} }],
    floating: [], detached: [],
  };
}
function disclosuresLayout(arg: string) {
  return {
    dockRoot: { kind: "pane", instanceId: "disclosures:audit" },
    instances: [{ instanceId: "disclosures:audit", paneId: "disclosures", binding: { kind: "none" }, params: {}, settings: { arg } }],
    floating: [], detached: [],
  };
}
function portfolioLayout() {
  return {
    dockRoot: { kind: "pane", instanceId: "portfolio:audit" },
    instances: [{ instanceId: "portfolio:audit", paneId: "portfolio-list", binding: { kind: "none" }, params: { collectionId: "main" }, settings: {} }],
    floating: [], detached: [],
  };
}
const twoPortfolios = {
  baseCurrency: "CNY",
  watchlists: [{ id: "w1", name: "我的自选" }],
  portfolios: [{ id: "main", name: "人民币组合", currency: "CNY" }, { id: "second", name: "第二个组合", currency: "CNY" }],
};

try {
  await routeDirectReads(cdp, replay);

  await loadScenario({ language: "zh-CN", layout: researchLayout("600519:SSE"), focused: "research:audit", extraConfig: twoPortfolios });
  await capture("overview-zh-CN");

  await loadScenario({ language: "zh-TW", layout: researchLayout("600519:SSE"), focused: "research:audit", extraConfig: twoPortfolios });
  await capture("overview-zh-TW");

  await loadScenario({ language: "zh-CN", layout: portfolioLayout(), focused: "portfolio:audit", extraConfig: twoPortfolios });
  await capture("portfolio-zh-CN");
  await typeQuery("PS");
  await sleep(700);
  await capture("settings-search-zh-CN");
  await pressEnter();
  await sleep(700);
  await capture("settings-dialog-zh-CN");
  await pressEscape();

  await loadScenario({ language: "zh-TW", layout: portfolioLayout(), focused: "portfolio:audit", extraConfig: twoPortfolios });
  await capture("portfolio-zh-TW");

  await loadScenario({ language: "zh-CN", extraConfig: twoPortfolios, tickers: null });
  await typeQuery("");
  await sleep(600);
  await capture("commandbar-empty-zh-CN");
  await pressEscape();

  await loadScenario({ language: "zh-CN", extraConfig: twoPortfolios, tickers: null });
  await typeQuery("腾讯控股");
  const searchRows = await waitRows((rows) => rows.some((r) => r.text.includes("0700")), "search 腾讯控股");
  await Bun.write(resolve(out, "search-tencent-zh-CN.rows.json"), JSON.stringify(searchRows, null, 2));
  await capture("search-tencent-zh-CN");
  await pressEscape();

  await loadScenario({ language: "zh-CN", layout: financialLayout("600519:SSE"), focused: "financial:audit", extraConfig: twoPortfolios });
  await sleep(3_500);
  await capture("fa-zh-CN");

  await loadScenario({ language: "zh-TW", layout: financialLayout("600519:SSE"), focused: "financial:audit", extraConfig: twoPortfolios });
  await sleep(3_500);
  await capture("fa-zh-TW");

  await loadScenario({ language: "zh-CN", layout: dividendLayout("80700:HKEX"), focused: "dividend:audit", extraConfig: twoPortfolios });
  await sleep(3_500);
  await capture("dvd-zh-CN");

  await loadScenario({ language: "zh-TW", layout: dividendLayout("80700:HKEX"), focused: "dividend:audit", extraConfig: twoPortfolios });
  await sleep(3_500);
  await capture("dvd-zh-TW");

  await loadScenario({ language: "zh-CN", layout: disclosuresLayout("3988:HKEX"), focused: "disclosures:audit", extraConfig: twoPortfolios, tickers: null });
  await sleep(3_500);
  await capture("disclosures-zh-CN");
  await pressEnter();
  await sleep(1_800);
  await capture("disclosure-detail-zh-CN");

  await loadScenario({ language: "zh-TW", layout: disclosuresLayout("3988:HKEX"), focused: "disclosures:audit", extraConfig: twoPortfolios, tickers: null });
  await sleep(3_500);
  await capture("disclosures-zh-TW");
  await pressEnter();
  await sleep(1_800);
  await capture("disclosure-detail-zh-TW");

  await loadScenario({ language: "zh-CN", extraConfig: twoPortfolios, tickers: null, onboardingComplete: false });
  await capture("onboarding-zh-CN");
} finally {
  await browser.close();
  app.stop();
}
