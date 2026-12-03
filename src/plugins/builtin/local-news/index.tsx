import type { PluginModule } from "../plugin-module";
import { localNewsCache } from "./client";
import { localNewsHeadless } from "./headless";

export const localNewsModule: PluginModule = {
  panes: [
    {
      id: "local-news",
      name: "Local Financial Press",
      icon: "N",
      get component(): typeof import("./pane").LocalNewsPane {
        const { LocalNewsPane } = require("./pane");
        return LocalNewsPane;
      },
      defaultPosition: "right",
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 116, height: 32 },
      tableExport: true,
      headless: localNewsHeadless,
    },
  ],
  paneTemplates: [
    {
      id: "local-news-pane",
      paneId: "local-news",
      label: "Local Financial Press",
      description: "Pan-Asia local-language financial press across 13 markets with English headlines and summaries.",
      keywords: ["local", "news", "lnews", "press", "asia", "japan", "korea", "china", "hk", "taiwan", "india", "asean"],
      shortcut: {
        prefix: "LNEWS",
        argKind: "text",
        argPlaceholder: "Keyword or ticker",
        argOptional: true,
      },
      headless: localNewsHeadless,
      createInstance: (_context, options) => ({
        placement: "floating",
        params: { query: options?.arg?.trim() ?? "" },
      }),
    },
  ],
  caches: [localNewsCache],
};
