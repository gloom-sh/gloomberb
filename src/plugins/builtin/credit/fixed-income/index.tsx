import { lazyBuiltinComponent } from "../../lazy-component";
import type { PluginModule } from "../../plugin-module";
import { treasuryAuctionsSettings } from "../treasury-auctions";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import type { PaneSettingsDef } from "../../../../types/plugin";
import { FIXED_INCOME_PANE_ID } from "./model";
import { fixedIncomeText } from "./display";

export function fixedIncomeSettings(language: AppLanguage = getLanguage()): PaneSettingsDef {
  const text = (value: string) => fixedIncomeText(value, language);
  return {
    title: text("Fixed Income Settings"),
    fields: [
      {
        key: "region",
        label: text("Credit spread region"),
        type: "select",
        options: [
          { value: "all", label: text("All") },
          { value: "us", label: text("US") },
          { value: "euro", label: text("Euro") },
          { value: "em", label: text("Emerging markets") },
          { value: "asia", label: text("Asia") },
        ],
      },
      ...treasuryAuctionsSettings(language).fields,
    ],
  };
}

export const fixedIncomeModule: PluginModule = {
  panes: [{
    id: FIXED_INCOME_PANE_ID,
    name: "Fixed Income",
    icon: "B",
    ...lazyBuiltinComponent(() => import("./pane"), "FixedIncomePane"),
    defaultPosition: "right",
    defaultMode: "floating",
    defaultFloatingSize: { width: 116, height: 32 },
    shareItem: { ticker: true },
    tickerFollower: true,
    tableExport: true,
    settings: () => fixedIncomeSettings(),
  }],
  paneTemplates: [{
    id: "fixed-income-pane",
    paneId: FIXED_INCOME_PANE_ID,
    label: "Fixed Income",
    description: "Credit markets, issuer debt, corporate bonds, Treasury auctions and debt, and dealer positions.",
    keywords: ["fixed income", "bonds", "credit", "treasury", "cds", "debt", "rates", "dealer"],
    shortcut: { prefix: "FI" },
    createInstance: (context) => ({
      instanceId: context.layout.instances.find((instance) => instance.paneId === FIXED_INCOME_PANE_ID)?.instanceId ?? FIXED_INCOME_PANE_ID,
      placement: "floating",
    }),
  }],
};
