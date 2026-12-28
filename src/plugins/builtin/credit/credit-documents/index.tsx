import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { fixedIncomeShortcut } from "../fixed-income/shortcut";
import { SEC_FILINGS_VIEW } from "../../shared/report-freshness";
import { creditCache } from "./client";
import { creditHeadless, covenantsHeadless } from "./headless";

export const creditDocumentsModule: PluginModule = {
  caches: [creditCache],
  setup(ctx) {
    ctx.registerTickerResearchTab({
      id: "credit-documents",
      name: "Credit Documents",
      order: 36,
      ...lazyBuiltinComponent(() => import("./pane"), "CreditDocumentsPane"),
      instruments: ["equity"],
      isVisible: ({ hasCdsCoverage }) => !!hasCdsCoverage,
    });
  },
  paneTemplates: [
    fixedIncomeShortcut({
      ...createTickerSurfacePaneTemplate({
        id: "credit-documents-pane",
        paneId: "credit-documents",
        label: "Credit Documents",
        description: "Pro credit documents: capital structure, covenant headroom, maturities and amendment evidence. Free preview available.",
        keywords: ["credit", "covenants", "capital structure", "headroom", "bonds", "indentures", "maturities", "cast"],
        shortcut: "CRDOC",
      }),
      headless: creditHeadless,
      reportFreshness: SEC_FILINGS_VIEW,
    }, "issuer-debt", "documents"),
    fixedIncomeShortcut({
      ...createTickerSurfacePaneTemplate({
        id: "credit-covenants-pane",
        paneId: "credit-documents",
        label: "Covenants",
        description: "Pro covenant thresholds, supported headroom and credit-document evidence. Free preview available.",
        keywords: ["covenants", "headroom", "credit tests", "maintenance"],
        shortcut: "COVN",
        viewKey: "covenants",
        settings: () => ({ tab: "covenants" }),
      }),
      headless: covenantsHeadless,
      reportFreshness: SEC_FILINGS_VIEW,
    }, "issuer-debt", "documents"),
  ],
};
