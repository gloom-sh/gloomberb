import type { PluginModule } from "../../plugin-module";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { dvolCache } from "../../macro/volatility/dvol";
import { volSurfaceHeadless } from "./headless";

export const volSurfaceModule: PluginModule = {
  // A coin's last DVOL is kept on the device, for when the service cannot be reached.
  setup(ctx) { dvolCache.attach(ctx.persistence); },
  dispose() { dvolCache.reset(); },
  panes: [{
    id: "vol-surface", name: "Volatility Surface", icon: "V", get component(): typeof import("./pane").VolSurfacePane { const { VolSurfacePane } = require("./pane"); return VolSurfacePane; },
    defaultPosition: "right", shareItem: { ticker: true }, tickerFollower: true, defaultMode: "floating", defaultFloatingSize: { width: 126, height: 36 },
    tableExport: true, headless: volSurfaceHeadless,
    settings: {
      title: "Volatility Surface Settings",
      fields: [
        { key: "surfaceAxis", label: "3D surface axis", type: "select", options: [
          { value: "delta", label: "Delta (10P to 10C)" }, { value: "moneyness", label: "Forward moneyness" }] },
        { key: "axis", label: "Table / smile axis", type: "select", options: [
          { value: "spot", label: "Spot %" }, { value: "forward", label: "Forward %" },
          { value: "delta", label: "Delta" }, { value: "strike", label: "Strike" },
        ] },
        { key: "tenors", label: "Table tenors", type: "select", options: [
          { value: "listed", label: "Listed expiries" }, { value: "fixed", label: "Fixed tenors (interpolated)" },
        ] },
        { key: "ivSource", label: "Implied volatility", type: "select", options: [
          { value: "recomputed", label: "Recomputed from quote" }, { value: "provider", label: "Provider comparison" },
        ] },
        { key: "priceSide", label: "Quote price", type: "select", options: [
          { value: "mid", label: "Mid" }, { value: "bid", label: "Bid" }, { value: "ask", label: "Ask" },
        ] },
        { key: "maxRelativeSpread", label: "Maximum spread / mid", type: "select", options: [
          { value: "0.25", label: "25%" }, { value: "0.5", label: "50%" }, { value: "1", label: "100%" },
        ] },
        { key: "maxStaleSessions", label: "Stale trade threshold", type: "select", options: [
          { value: "2", label: "2 sessions" }, { value: "5", label: "5 sessions" }, { value: "10", label: "10 sessions" },
        ] },
        { key: "overlaySmiles", label: "Overlay nearby expiries", type: "toggle" },
      ],
    },
  }],
  paneTemplates: [createTickerSurfacePaneTemplate({
    id: "vol-surface-pane", paneId: "vol-surface", label: "Volatility Surface",
    description: "Implied volatility surface, smiles, term structure, skew (25-delta risk reversal and butterfly) and forwards; DVOL beside BTC-USD and ETH-USD.",
    keywords: ["ovdv", "volatility", "vol", "surface", "smile", "skew", "options", "fx vol", "fx volatility", "risk reversal", "put skew", "25d put", "25 delta put", "butterfly", "25 delta", "dvol", "deribit", "implied volatility index"],
    shortcut: "OVDV", publicShare: true,
    settings: (_symbol, _context, options) => options?.values?.expiration
      ? { expiration: Number(options.values.expiration) } : {},
  })],
};
