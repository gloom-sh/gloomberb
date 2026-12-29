import type { PluginModule } from "../../plugin-module";
import { disclosuresHeadless } from "./headless";
import { DISCLOSURES_PANE_ID, DisclosuresPane } from "./pane";

export const disclosuresModule: PluginModule = {
  panes: [
    {
      id: DISCLOSURES_PANE_ID,
      name: "Disclosures",
      icon: "D",
      component: DisclosuresPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 120, height: 34 },
      tableExport: true,
    },
  ],
  paneTemplates: [
    {
      id: "disclosures-pane",
      paneId: DISCLOSURES_PANE_ID,
      label: "Disclosures",
      description:
        "Live multi-ticker exchange disclosures across Pan-Asia (HKEX, TDnet, CNINFO, SGX, IDX, HOSE/HNX, PSE, KRX, MOPS, SET, Bursa) and US SEC with English translation and AI summaries.",
      keywords: [
        "disclosures",
        "filings",
        "announcements",
        "asia",
        "tdnet",
        "hkex",
        "cninfo",
        "sgx",
        "idx",
        "hose",
        "hnx",
        "pse",
        "dart",
        "mops",
        "set",
        "bursa",
        "vietnam",
        "japan",
        "china",
        "indonesia",
        "philippines",
        "korea",
        "taiwan",
        "公告",
        "公司公告",
      ],
      shortcut: {
        prefix: "DISC",
        aliases: ["FIL"],
        argKind: "text",
        argOptional: true,
        openWithoutArg: true,
        argPlaceholder: "market, watchlist or tickers",
      },
      createInstance: (_context, options) => ({
        settings: options?.arg ? { arg: options.arg } : undefined,
      }),
      headless: disclosuresHeadless,
    },
  ],
};
