import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import {
  attachExecutivesPersistence,
  resetExecutivesPersistence,
} from "./data";
import { EXECUTIVES_PANE_ID, ExecutivesPane, ExecutivesResearchTab } from "./pane";
import { isKnownNonUsListing } from "../../../../utils/sec";

const description =
  "Named executive officers and what they were paid, read from the company's proxy statement and checked against the filing.";

export const executivesModule: PluginModule = {
  setup(ctx) {
    attachExecutivesPersistence(ctx.persistence);
    ctx.registerTickerResearchTab({
      id: "executives",
      name: "Exec",
      order: 35,
      component: ExecutivesResearchTab,
      instruments: ["equity"],
      isVisible: ({ ticker }) => !isKnownNonUsListing(ticker),
    });
  },

  dispose() {
    resetExecutivesPersistence();
  },

  panes: [
    {
      id: EXECUTIVES_PANE_ID,
      reportFreshness: { source: "SEC EDGAR", status: "not-a-feed", basis: "proxy statements" },
      // Open on every plan: without Pro each executive's total pay from the
      // latest proxy, with the breakdown and earlier years locked (pane.tsx).
      name: "Executives",
      icon: "X",
      component: ExecutivesPane,
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      instruments: ["equity"],
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 30 },
    },
  ],

  paneTemplates: [
    createTickerSurfacePaneTemplate({
      id: "executives-pane",
      paneId: EXECUTIVES_PANE_ID,
      label: "Executives",
      description,
      keywords: [
        "executive",
        "executives",
        "exec",
        "ceo",
        "compensation",
        "pay",
        "proxy",
        "def 14a",
        "salary",
      ],
      shortcut: "EXEC",
      publicShare: false,
    }),
  ],
};
