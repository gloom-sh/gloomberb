import { everyTranslation, getLanguage, tcInLanguage } from "../../../../i18n";
import { ADR_PAIR_TAB_ID } from "./adr-pair/model";
import { PHARMA_SIGNALS_TAB_ID } from "./pharma-signals/eligibility";

/** Older layouts and installed extensions can name the same view. */
const replacements: Record<string, string> = {
  "hiring-momentum": "hiring-trend", "app-attention": "app-activity", "ticker-tweets": "social-mentions",
};

export function researchViewId(id: string, installed: ReadonlySet<string>) {
  const replacement = replacements[id];
  return replacement && installed.has(replacement) ? replacement : id;
}

/** What the grouping reads of a research tab. */
export interface TickerResearchTabSummary {
  id: string;
  name: string;
  order: number;
  /** The tab's names for other kinds of instrument (`instrumentNames`), which open it too. */
  otherNames?: readonly string[];
}

interface TickerResearchGroupDef {
  id: string;
  name: string;
  /** Research tab ids, in the order the group offers them. */
  views: readonly string[];
}

/** Ticker Research's top strip, in order. */
const TICKER_RESEARCH_GROUPS: readonly TickerResearchGroupDef[] = [
  { id: "overview", name: "Overview", views: ["overview"] },
  { id: "chart", name: "Chart", views: ["chart", "pe-band", "returns", "historical-prices", "broker-trade"] },
  { id: "financials", name: "Financials", views: ["financials", "equity-diagnostic", "dividend-yield", ADR_PAIR_TAB_ID] },
  { id: "business", name: "Business", views: ["supply-chain", "revenue", "company-kpis", "contracts", "app-activity", "app-attention"] },
  { id: "analysts", name: "Analysts", views: ["analyst-research", "estimate-revisions", "company-guidance", "earnings-calls"] },
  { id: "options", name: "Options", views: ["options"] },
  { id: "credit", name: "Credit", views: ["cds", "debt-maturities", "credit-documents"] },
  { id: "events", name: "Events", views: ["corporate-actions", "event-dividends", "catalysts", "mna", PHARMA_SIGNALS_TAB_ID] },
  { id: "filings", name: "Filings", views: ["sec", "filing-events", "risk-factors"] },
  { id: "ownership", name: "Ownership", views: ["holders", "insider", "buybacks", "thirteenf", "congress", "short-interest"] },
  { id: "people", name: "People", views: ["executives", "jobs", "hiring-trend", "hiring-momentum"] },
  { id: "buzz", name: "News", views: ["news", "social-mentions", "ticker-tweets"] },
  { id: "notes", name: "Notes", views: ["thesis", "notes"] },
];

/**
 * What a view was called before it was named apart from its group (Financials > Financials, Analysts >
 * Analyst, Notes > Notes): `--tab analyst` and a typed label still open it.
 */
const FORMER_VIEW_NAMES: Readonly<Record<string, readonly string[]>> = {
  buzz: ["Buzz"],
  "social-mentions": ["ticker-tweets", "Tweets"],
  "hiring-trend": ["hiring-momentum"],
  "app-activity": ["app-attention", "Apps"],
  financials: ["Financials"],
  "analyst-research": ["Analyst"],
  notes: ["Notes"],
  sec: ["SEC"],
  [ADR_PAIR_TAB_ID]: ["ADR vs Home"],
};

/** The function that opens a view in a pane of its own, where neither its id nor its name says it: `--tab ddis`. */
const VIEW_FUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  "pe-band": ["PEB"],
  "supply-chain": ["SPLC", "SUPPLY"],
  revenue: ["SEG"],
  "company-kpis": ["KPIS"],
  "company-guidance": ["GUIDE"],
  "estimate-revisions": ["EM", "EEO"],
  contracts: ["AWARDS"],
  "app-activity": ["APPS"],
  "hiring-trend": ["HIRE"],
  "debt-maturities": ["DDIS"],
  "credit-documents": ["CRDOC"],
};

/** A research view can share its English label with a metric or an unrelated plugin tab. */
export function researchViewLabel(id: string, name: string, language = getLanguage()): string {
  return tcInLanguage(language, `research-view:${id}:`, name);
}

/**
 * The names a typed tab (`--tab`, `?tab=`) opens a view, a group or Dividends by besides its id: its
 * name in every language the app ships, as the pane labels it in any of them (`Resumen` is Overview), and the view's former names and function.
 */
export function researchTabNames(id: string, name: string, otherNames: readonly string[] = []): string[] {
  const names = everyTranslation(name);
  const simplified = researchViewLabel(id, name, "zh-CN");
  if (!names.includes(simplified)) names.push(simplified);
  return [...names, ...otherNames.flatMap((other) => everyTranslation(other)), ...FORMER_VIEW_NAMES[id] ?? [], ...VIEW_FUNCTIONS[id] ?? []];
}

/**
 * Every name `--tab` opens on some ticker: a registered view by id, name or former name, a group
 * (Ownership), and Dividends, each in any language (`researchTabNames`).
 */
export function researchTabChoices(tabs: readonly { id: string; name: string; otherNames?: readonly string[] }[]): Array<{ value: string; label: string; aliases?: readonly string[] }> {
  return [
    ...tabs.map((tab) => ({ value: tab.id, label: tab.name, aliases: researchTabNames(tab.id, tab.name, tab.otherNames) })),
    ...TICKER_RESEARCH_GROUPS.filter((group) => !tabs.some((tab) => tab.id === group.id))
      .map((group) => ({ value: group.id, label: group.name, aliases: researchTabNames(group.id, group.name) })),
    ...(tabs.some((tab) => tab.name === "Dividends") ? [] : [{ value: "Dividends", label: "Dividends", aliases: researchTabNames("Dividends", "Dividends") }]),
  ];
}

/** Whether a tab is the Credit group or one of its views, which only show once the covered issuers are read. */
export function isCreditTab(id: string | undefined): boolean {
  const credit = TICKER_RESEARCH_GROUPS.find((group) => group.id === "credit")!;
  return !!id && (id === credit.id || credit.views.includes(id));
}

/** One top tab: a group with the views this ticker has, or a view of its own. */
export interface TickerResearchTabGroup {
  id: string;
  name: string;
  /** At least one; with more, the group shows them as choices. */
  views: TickerResearchTabSummary[];
}

/** A plugin's tab id, kept apart from the group ids. */
const OWN_GROUP_PREFIX = "tab:";

/**
 * The top tabs for the views a ticker has (`buildVisibleTickerResearchTabs`): a group with none of
 * them is left out, and a plugin's tab that belongs to no group is a top tab of its own after the built-in ones, by its `order`.
 */
export function groupTickerResearchTabs(tabs: readonly TickerResearchTabSummary[]): TickerResearchTabGroup[] {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const installed = new Set(byId.keys());
  for (const id of installed) if (id !== researchViewId(id, installed)) byId.delete(id);
  const grouped = new Set<string>();
  const groups: TickerResearchTabGroup[] = [];
  // Without statements the diagnostic reads prices. Keep it beside Returns,
  // so a currency or coin does not gain a Financials group of its own.
  const marketOnly = byId.has("chart") && !byId.has("financials");
  for (const group of TICKER_RESEARCH_GROUPS) {
    const ids = marketOnly && group.id === "chart" ? [...group.views, "equity-diagnostic"]
      : marketOnly && group.id === "financials" ? group.views.filter((id) => id !== "equity-diagnostic")
      : group.views;
    const views = ids.flatMap((id) => byId.get(id) ?? []);
    for (const view of views) grouped.add(view.id);
    if (views.length > 0) groups.push({ id: group.id, name: group.name, views });
  }
  const own = tabs.filter((tab) => byId.has(tab.id) && !grouped.has(tab.id)).sort((left, right) => left.order - right.order);
  for (const tab of own) groups.push({ id: `${OWN_GROUP_PREFIX}${tab.id}`, name: tab.name, views: [tab] });
  return groups;
}

/** The group a view is shown in. */
export function findTickerResearchGroup(groups: readonly TickerResearchTabGroup[], viewId: string): TickerResearchTabGroup | undefined {
  return groups.find((group) => group.views.some((view) => view.id === viewId));
}

/**
 * Views a group never reopens on. Trade is the order ticket, opened on
 * purpose (`b`/`s`, Overview's order links, choosing it), so coming back to
 * Chart shows the chart.
 */
const NOT_REOPENED = new Set(["broker-trade"]);

/**
 * Views only a verified account opens: Thesis keeps its theses in the
 * account, so without one it is a sign-in wall, and Notes opens on its
 * Notebook, kept on this device, instead.
 */
const SIGN_IN_VIEWS = new Set(["thesis", "equity-diagnostic"]);

/**
 * The view a group opens on: the one last chosen in it while it is there,
 * else its first, or without a verified account (`signedIn` false) its first
 * that needs none.
 */
export function tickerResearchGroupView(group: TickerResearchTabGroup, remembered: string | undefined, signedIn = true): string {
  if (remembered && !NOT_REOPENED.has(remembered) && group.views.some((view) => view.id === remembered)) return remembered;
  return (group.views.find((view) => signedIn || !SIGN_IN_VIEWS.has(view.id)) ?? group.views[0]!).id;
}
