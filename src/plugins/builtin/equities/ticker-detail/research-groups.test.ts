import { expect, test } from "bun:test";
import { tcInLanguage } from "../../../../i18n";
import { groupTickerResearchTabs, isCreditTab, researchTabChoices, researchTabNames, researchViewLabel, tickerResearchGroupView } from "./research-groups";
import { TICKER_RESEARCH_BUILTIN_TABS } from "./research-tabs";
import { buildVisibleTickerResearchTabs } from "./settings";
import { cdsModule } from "../../credit/cds";
import { creditDocumentsModule } from "../../credit/credit-documents";
import { debtMaturitiesModule } from "../../credit/debt-maturities";
import type { TickerResearchTabDef } from "../../../../types/plugin";
import { rangeEndpointWidth } from "./overview/components";
import { matchOptionChoice } from "../../../../utils/option-choice";

const tab = (id: string, name: string, order: number) => ({ id, name, order });

test("price history and returns share Chart and keep independent destinations", () => {
  const groups = groupTickerResearchTabs([tab("returns", "Returns", 18), tab("chart", "Chart", 10), tab("historical-prices", "Price history", 17)]);
  expect(groups.map((group) => group.id)).toEqual(["chart"]);
  expect(tickerResearchGroupView(groups[0]!, undefined)).toBe("chart");
  expect(tickerResearchGroupView(groups[0]!, "returns")).toBe("returns");
  const market = [...groups[0]!.views, tab("equity-diagnostic", "Diagnostic", 33)];
  expect(groupTickerResearchTabs(market).map((group) => group.id)).toEqual(["chart"]);
  const equity = groupTickerResearchTabs([...market, tab("financials", "Statements", 20)]);
  expect(equity[1]!.views.map((view) => view.id)).toEqual(["financials", "equity-diagnostic"]);
});

// A signed-out DES opened Notes on Thesis, a sign-in wall where Enter opens the sign-up form, with the free
// Notebook one choice away.
test("a group opens on its remembered view, Chart never on Trade, and Notes on its Notebook without an account", () => {
  const groups = groupTickerResearchTabs([
    tab("overview", "Overview", 0), tab("chart", "Chart", 1), tab("broker-trade", "Trade", 2),
    tab("notes", "Notebook", 90), tab("thesis", "Thesis", 89), tab("plugin-tab", "Plugin", 95),
  ]);
  expect(groups.map((group) => [group.id, group.views.map((view) => view.id)])).toEqual([
    ["overview", ["overview"]], ["chart", ["chart", "broker-trade"]], ["notes", ["thesis", "notes"]], ["tab:plugin-tab", ["plugin-tab"]],
  ]);
  const [, chart, notes] = groups;
  expect(tickerResearchGroupView(chart!, "broker-trade")).toBe("chart");
  expect(tickerResearchGroupView(notes!, undefined)).toBe("thesis");
  expect(tickerResearchGroupView(notes!, undefined, false)).toBe("notes");
  // Thesis picked without an account is still where the group goes back to.
  expect(tickerResearchGroupView(notes!, "thesis", false)).toBe("thesis");
});

// `fn DES D05:SGX --tab zz` opened a browser for 5 s before saying no tab had that name; the check then refused
// `--tab Resumen`, the Overview a Spanish app labels and opens.
test("--tab is checked against every view, group and former name, in any language the pane takes, before a pane opens", () => {
  const choices = researchTabChoices([tab("overview", "Overview", 0), tab("analyst-research", "Coverage", 20), tab("risk-factors", "Risks", 50)]);
  for (const typed of ["overview", "Coverage", "analyst", "risk factors", "Risks", "Ownership", "dividends"]) {
    expect(matchOptionChoice(choices, typed)).toBeDefined();
  }
  // Each translated label the pane shows (t(name)) opens the same view: Spanish, Japanese, Chinese.
  for (const [typed, value] of [["Resumen", "overview"], ["概要", "overview"], ["Cobertura", "analyst-research"], ["持股", "ownership"]]) {
    expect(matchOptionChoice(choices, typed!)?.value, typed).toBe(value!);
  }
  expect(researchTabNames("analyst-research", "Coverage")).toEqual(expect.arrayContaining(["Coverage", "Cobertura", "カバレッジ", "机构评级", "Analyst"]));
  expect(matchOptionChoice(choices, "__list__")).toBeUndefined();
  // A fund's Events view is named Corporate Actions; the name it has for a company still opens it.
  const fund = researchTabChoices([{ id: "corporate-actions", name: "Corporate Actions", otherNames: ["Earnings"] }]);
  expect(["Corporate Actions", "earnings"].map((typed) => matchOptionChoice(fund, typed)?.value)).toEqual(["corporate-actions", "corporate-actions"]);
});

test("Credit follows Options with CDS first, for a covered equity only, and opens by group, view and function name", () => {
  const registered: TickerResearchTabDef[] = [];
  for (const module of [cdsModule, creditDocumentsModule, debtMaturitiesModule]) {
    module.setup!({ registerTickerResearchTab: (entry: TickerResearchTabDef) => registered.push(entry) } as never);
  }
  const visible = (hasCdsCoverage: boolean | undefined, assetCategory = "STK") => buildVisibleTickerResearchTabs(registered,
    { metadata: { ticker: "F", exchange: "NYSE", assetCategory } } as never, null, { config: {} as never, hasOptionsChain: true, hasCdsCoverage });
  const groups = groupTickerResearchTabs([tab("corporate-actions", "Earnings", 40), tab("options", "Options", 35), ...visible(true)]);
  expect(groups.map((group) => group.id)).toEqual(["options", "credit", "events"]);
  expect(groups[1]!.views.map((view) => view.name)).toEqual(["CDS", "Debt Maturities", "Credit Documents"]);
  expect(tickerResearchGroupView(groups[1]!, undefined, false)).toBe("cds");
  expect([visible(false), visible(undefined), visible(true, "ETF"), visible(true, "IND")]).toEqual([[], [], [], []]);

  const choices = researchTabChoices(registered);
  for (const [typed, value] of [["credit", "credit"], ["cds", "cds"], ["ddis", "debt-maturities"], ["debt maturities", "debt-maturities"],
    ["crdoc", "credit-documents"], ["Credit Documents", "credit-documents"], ["信用", "credit"], ["Crédito", "credit"]]) {
    expect(matchOptionChoice(choices, typed!)?.value, typed).toBe(value!);
    expect(isCreditTab(value)).toBe(true);
  }
  expect([undefined, "options", "overview"].some(isCreditTab)).toBe(false);
});

test("equities without statements keep Statements visible instead of falling to Diagnostic sign-in, and 5-digit range highs keep commas", () => {
  const statementsTab = TICKER_RESEARCH_BUILTIN_TABS.find((entry) => entry.id === "financials")!;
  const emptyEquity = { symbol: "GGALD", exchange: "BYMA", annualStatements: [], quarterlyStatements: [], priceHistory: [] };
  expect(statementsTab.isVisible?.({ ticker: { metadata: { ticker: "GGALD:BYMA" } }, financials: emptyEquity, instrumentKind: "equity", config: {}, hasOptionsChain: false } as never)).toBe(true);
  expect(statementsTab.isVisible?.({ ticker: { metadata: { ticker: "USDARS=X" } }, financials: emptyEquity, instrumentKind: "currency", config: {}, hasOptionsChain: false } as never)).toBe(false);

  const finGroup = groupTickerResearchTabs([
    tab("equity-diagnostic", "Diagnostic", 22),
    tab("dividend-yield", "Dividends", 24),
  ])[0]!;
  expect(tickerResearchGroupView(finGroup, undefined, false)).toBe("dividend-yield");

  // 5-digit ARS 52W range (ARS8,280.00 to ARS16,240.00 = 12 cells) fits within RANGE_ENDPOINT_WIDTH without dropping commas.
  expect(rangeEndpointWidth([[8280, 16240]], "ARS", { minimumFractionDigits: 2 })).toBe(12);
});

test("research view labels keep English aliases and stay scoped to their view", () => {
  const views = [
    ["revenue", "Revenue", "营收构成"],
    ["equity-diagnostic", "Diagnostic", "个股诊断"],
    ["earnings-calls", "Calls", "业绩电话会"],
    ["sec", "All Filings", "全部披露文件"],
    ["thesis", "Thesis", "投资观点"],
  ] as const;
  const choices = researchTabChoices(views.map(([id, name]) => ({ id, name })));
  for (const [id, name, label] of views) {
    expect(researchViewLabel(id, name, "zh-CN")).toBe(label);
    expect(researchViewLabel("plugin-view", name, "zh-CN")).toBe(name);
    for (const language of ["en", "zh-TW", "ko", "ja", "es"] as const) {
      expect(researchViewLabel(id, name, language)).toBe(tcInLanguage(language, "", name));
    }
    for (const alias of [id, name, label]) expect(matchOptionChoice(choices, alias)?.value).toBe(id);
  }
  expect(matchOptionChoice(choices, "SEC")?.value).toBe("sec");
  expect(researchViewLabel("revenue", "Settings Inc.", "zh-CN")).toBe("Settings Inc.");
});

test("company views have one destination, including saved Buzz links and function names", () => {
  const tabs = ["financials", "chart", "revenue", "company-kpis", "supply-chain", "contracts", "app-activity", "jobs",
    "executives", "hiring-trend", "company-guidance", "pe-band", "estimate-revisions", "social-mentions", "news"]
    .map((id, i) => tab(id, id, i));
  const groups = groupTickerResearchTabs(tabs);
  expect(groups.map(group => [group.name, group.views.map(view => view.id)])).toEqual([
    ["Chart", ["chart", "pe-band"]],
    ["Financials", ["financials"]],
    ["Business", ["supply-chain", "revenue", "company-kpis", "contracts", "app-activity"]],
    ["Analysts", ["estimate-revisions", "company-guidance"]],
    ["People", ["executives", "jobs", "hiring-trend"]],
    ["News", ["news", "social-mentions"]],
  ]);
  const choices = researchTabChoices(tabs);
  for (const [alias, expected] of Object.entries({ buzz: "buzz", SPLC: "supply-chain", PEB: "pe-band", SEG: "revenue",
    KPIS: "company-kpis", AWARDS: "contracts", GUIDE: "company-guidance", EM: "estimate-revisions",
    "ticker-tweets": "social-mentions", "hiring-momentum": "hiring-trend", "app-attention": "app-activity" })) {
    expect(matchOptionChoice(choices, alias)?.value, alias).toBe(expected);
  }
});

test("Business follows real coverage without hiding a direct request or forgetting a deliberate choice", async () => {
  const { businessOpeningView, coveredResearchViews } = await import("./business-coverage");
  const tabs = ["supply-chain", "revenue", "company-kpis", "contracts", "app-activity"].map((id, i) => tab(id, id, i));
  const coverage = { supply: true, revenue: true, kpis: true, contracts: false, apps: false };
  const visible = coveredResearchViews(tabs, coverage, "business");
  expect(visible.map(view => view.id)).toEqual(["supply-chain", "revenue", "company-kpis"]);
  expect(businessOpeningView(visible, coverage, [])).toBe("supply-chain");
  expect(businessOpeningView(visible, coverage, ["supply-chain"])).toBe("revenue");
  expect(businessOpeningView(visible, coverage, ["supply-chain", "revenue"])).toBe("company-kpis");
  expect(businessOpeningView(visible, { supply: false, revenue: false, kpis: true }, [])).toBe("company-kpis");
  expect(coveredResearchViews(tabs, coverage, "app-activity").at(-1)?.id).toBe("app-activity");
  expect(tickerResearchGroupView(groupTickerResearchTabs(visible)[0]!, "company-kpis")).toBe("company-kpis");
});
