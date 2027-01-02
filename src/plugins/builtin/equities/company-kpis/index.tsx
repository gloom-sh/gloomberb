import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { companyKpisCache } from "./client";
import { companyHeadless } from "./headless";
import { CompanyGuidancePane, CompanyKpisPane } from "./pane";

const researchView: Pick<Parameters<typeof createTickerSurfacePaneTemplate>[0], "settings" | "viewKey"> = {
  settings: (_symbol, _context, options) => {
    const values = options?.values;
    if (!values?.signalId) return undefined;
    return { tab: values.tab, metric: values.metric ?? "all", row: values.row };
  },
  viewKey: (_symbol, _context, options) => options?.values?.signalId,
};

const kpisHeadless = companyHeadless("kpis");
const guidanceHeadless = companyHeadless("guidance");
export const companyKpisModule: PluginModule = {
  setup(ctx) {
    ctx.registerTickerResearchTab({ id: "company-kpis", name: "KPIs", order: 38, instruments: ["equity"], component: CompanyKpisPane });
    ctx.registerTickerResearchTab({ id: "company-guidance", name: "Guidance", order: 34, instruments: ["equity"], component: CompanyGuidancePane });
  },
  caches: [companyKpisCache],
  panes: [
    { id: "company-kpis", name: "Company KPIs", icon: "K", component: CompanyKpisPane, defaultPosition: "right", defaultMode: "floating",
      defaultFloatingSize: { width: 130, height: 30 }, shareItem: { ticker: true }, tickerFollower: true, instruments: ["equity"], tableExport: true, headless: kpisHeadless },
    { id: "company-guidance", name: "Company Guidance", icon: "G", component: CompanyGuidancePane, defaultPosition: "right", defaultMode: "floating",
      defaultFloatingSize: { width: 130, height: 30 }, shareItem: { ticker: true }, tickerFollower: true, instruments: ["equity"], tableExport: true, headless: guidanceHeadless },
  ],
  paneTemplates: [
    { ...createTickerSurfacePaneTemplate({ ...researchView, id: "company-kpis-pane", paneId: "company-kpis", label: "Company KPIs", shortcut: "KPIS",
      description: "Pro company operating KPIs, comparable history, revisions and cited evidence. Free preview.",
      keywords: ["kpis", "operating metrics", "arr", "subscribers", "backlog", "occupancy"] }), headless: kpisHeadless },
    { ...createTickerSurfacePaneTemplate({ ...researchView, id: "company-guidance-pane", paneId: "company-guidance", label: "Company Guidance", shortcut: "GUIDE",
      description: "Pro management guidance ranges, raises and cuts, actual versus guide and cited evidence. Free preview.",
      keywords: ["guidance", "outlook", "raise", "cut", "beat", "miss"] }), headless: guidanceHeadless },
  ],
};
