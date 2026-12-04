import type { PluginModule } from "../../plugin-module";
import { equityScreenerHeadless } from "./headless";

export const equityScreenerModule: PluginModule = {
  panes: [
    {
      id: "equity-screener",
      name: "Equity Screener",
      icon: "S",
      get component(): typeof import("./pane").EquityScreenerPane { const { EquityScreenerPane } = require("./pane"); return EquityScreenerPane; },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 108, height: 30 },
      tableExport: true,
      headless: equityScreenerHeadless,
    },
  ],
  paneTemplates: [
    {
      id: "equity-screener-pane",
      paneId: "equity-screener",
      label: "Equity Screener",
      description:
        "Screen stored equities by valuation, growth, liquidity and reported activity; save criteria to your Cloud account.",
      keywords: [
        "eqs",
        "criteria",
        "screen",
        "stock screen",
        "screener",
        "stock screener",
        "valuation",
        "discovery",
        "filter",
      ],
      shortcut: {
        prefix: "EQS",
        argKind: "text",
        argPlaceholder: "exchange (e.g. HKEX, JPX)",
        argOptional: true,
        openWithoutArg: true,
      },
      createInstance: (_context, options) => ({
        settings: options?.arg ? { arg: options.arg } : undefined,
      }),
      headless: equityScreenerHeadless,
    },
  ],
};
