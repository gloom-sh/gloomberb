import type { GloomPlugin, PaneTemplateCreateOptions } from "../../../../types/plugin";
import { createDocumentSearchProvider, createNewsSearchProvider } from "./command-bar-search";
import { attachResearchSearchPersistence, resetResearchSearchPersistence } from "./data";
import { resetDocumentFocusRequests } from "./focus-handoff";
import {
  researchSearchInstanceId,
  PRIVATE_RESEARCH_SEARCH_PANE_ID,
  RESEARCH_SEARCH_PANE_ID,
  RESEARCH_SEARCH_TEMPLATE_ID,
} from "./model";

const description =
  "Full-text search across earnings call transcripts, news wires, and SEC filings, with saved searches; free with a Gloom account, alerts on new hits are Pro.";

function queryFromOptions(options?: PaneTemplateCreateOptions): string {
  return (options?.arg ?? options?.values?.query ?? "").trim();
}

export const researchSearchPlugin: GloomPlugin = {
  id: "research-search",
  name: "Research Search",
  version: "1.0.0",
  description,
  toggleable: true,

  setup(ctx) {
    attachResearchSearchPersistence(ctx.persistence);
    ctx.registerCommandBarSearchProvider(createNewsSearchProvider(ctx));
    ctx.registerCommandBarSearchProvider(createDocumentSearchProvider(ctx));
  },

  dispose() {
    resetResearchSearchPersistence();
    resetDocumentFocusRequests();
  },

  panes: [
    {
      id: RESEARCH_SEARCH_PANE_ID,
      reportFreshness: { status: "not-a-feed", basis: "search results" },
      // Searching needs an account, not a plan: the catalog marks it Sign-in, not Pro.
      reportRequirements: ["Free Gloom sign-in"],
      name: "Research Search",
      icon: "RS",
      shareItem: { open: true },
      identitySettings: ["teamSearch"],
      personalData: ({ settings }) => settings.teamSearch === true ? "personal" : null,
      get component(): typeof import("./pane").ResearchSearchPane { const { ResearchSearchPane } = require("./pane"); return ResearchSearchPane; },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 118, height: 32 },
      tableExport: true,
    },
  ],

  paneTemplates: [
    {
      id: RESEARCH_SEARCH_TEMPLATE_ID,
      paneId: RESEARCH_SEARCH_PANE_ID,
      label: "Research Search",
      description,
      keywords: [
        "search",
        "documents",
        "full text",
        "transcripts",
        "calls",
        "news",
        "filings",
        "sec",
        "alerts",
        "saved search",
      ],
      shortcut: {
        prefix: "SRCH",
        aliases: ["NSE"],
        argPlaceholder: "query",
        argKind: "text", argOnlySelects: true,
        argOptional: true,
      },
      createInstance(_context, options) {
        if (options?.values?.teamSearch === "true") {
          return { instanceId: PRIVATE_RESEARCH_SEARCH_PANE_ID, title: "Research Search", placement: "floating", settings: { teamSearch: true } };
        }
        const query = queryFromOptions(options);
        return {
          instanceId: researchSearchInstanceId(query),
          title: query ? `Search ${query}` : "Research Search",
          placement: "floating",
          settings: { query },
        };
      },
    },
  ],
};
