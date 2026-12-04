import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { quoteRecapHeadless, timeSalesHeadless } from "./headless";
export const timeSalesModule: PluginModule = {
  panes: [{ id: "time-sales", name: "Time and Sales", icon: "T", get component(): typeof import("./pane").TimeSalesPane { const { TimeSalesPane } = require("./pane"); return TimeSalesPane; },
    defaultPosition: "right", shareItem: { ticker: true }, tickerFollower: true, defaultMode: "floating", defaultFloatingSize: { width: 104, height: 28 },
    tableExport: true, headless: timeSalesHeadless, settings: { title: "Time and Sales", fields: [{ key: "tab", label: "View", type: "select", options: [{ value: "trades", label: "Trades" }, { value: "quotes", label: "NBBO" }] }] } }],
  paneTemplates: [
    { ...createTickerSurfacePaneTemplate({ id: "time-sales-tas", paneId: "time-sales", label: "Time and Sales",
      description: "Trade prints, observed VWAP and large prints.",
      // The one view of trades finer than a minute: the words that find GIP's 1-minute bars and QR's quotes find it.
      keywords: ["tape", "trades", "sales", "prints", "tas", "tick", "ticks", "tick data", "second", "seconds", "intraday", "milliseconds"],
      shortcut: "TAS", viewKey: "TAS", settings: () => ({ tab: "trades" }) }), headless: timeSalesHeadless },
    { ...createTickerSurfacePaneTemplate({ id: "time-sales-qr", paneId: "time-sales", label: "Quote Recap",
      description: "NBBO history: bid and ask with sizes, venues and spread.",
      keywords: ["nbbo", "quotes", "bid", "ask", "recap", "qr", "trades", "tick", "ticks", "tick data", "second", "seconds", "intraday", "milliseconds"],
      shortcut: "QR", viewKey: "QR", settings: () => ({ tab: "quotes" }) }), headless: quoteRecapHeadless },
  ],
};
