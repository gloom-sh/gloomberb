import type { PaneTemplateContext, PaneTemplateCreateOptions } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { DEFAULT_FLOATING_SIZE, KELLY_PANE_ID } from "./constants";
import { kellyHeadless } from "./headless";

function resolveTemplateSymbol(context: PaneTemplateContext, options?: PaneTemplateCreateOptions): string | null {
  return options?.symbol
    ?? options?.ticker?.metadata.ticker
    ?? options?.arg?.trim().toUpperCase()
    ?? context.activeTicker
    ?? null;
}

export const positionSizerModule: PluginModule = {
  panes: [
    {
      id: KELLY_PANE_ID,
      reportFreshness: { source: "Your inputs and Gloom Cloud", status: "not-a-feed", basis: "position sizing" },
      name: "Position Sizer",
      icon: "K",
      // The bankroll is the account's value.
      personalData: "holdings",
      get component(): typeof import("./pane").KellySizerPane { const { KellySizerPane } = require("./pane"); return KellySizerPane; },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: DEFAULT_FLOATING_SIZE,
      portableShare: {
        private: { state: true },
      },
    },
  ],
  paneTemplates: [
    {
      id: "kelly-sizer-pane",
      paneId: KELLY_PANE_ID,
      label: "Position Sizer",
      description: "Open Kelly-based position sizing for a ticker.",
      keywords: ["kelly", "position", "sizing", "risk", "bet", "portfolio"],
      shortcut: { prefix: "KELLY", argPlaceholder: "ticker", argKind: "ticker" },
      canCreate: (context, options) => !!resolveTemplateSymbol(context, options),
      createInstance: (context, options) => {
        const symbol = resolveTemplateSymbol(context, options);
        return symbol ? { params: { symbol }, placement: "floating" } : null;
      },
      headless: kellyHeadless,
    },
  ],
};
