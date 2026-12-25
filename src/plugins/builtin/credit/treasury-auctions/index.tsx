import type { PaneSettingsDef } from "../../../../types/plugin";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import { fixedIncomeText } from "../fixed-income/display";
import type { PluginModule } from "../../plugin-module";
import { fixedIncomeShortcut } from "../fixed-income/shortcut";
import {
  attachTreasuryAuctionsPersistence,
  resetTreasuryAuctionsPersistence,
  TREASURY_DIRECT_CONNECTION_ID,
  TREASURY_FISCAL_DATA_CONNECTION_ID,
} from "./cache";
import { AUCTION_HISTORY_WINDOWS, auctionCommandRequest, auctionHistoryLabel } from "./model";
import { AUCTION_HISTORY_DAYS } from "./client";
import { createPublicPaneShare } from "../../shared/public-pane";
import { treasuryAuctionsHeadless } from "./headless";
import { attachHkTendersPersistence, resetHkTendersPersistence } from "./hk";


let disposeConnections: Array<() => void> = [];

export function treasuryAuctionsSettings(language: AppLanguage = getLanguage()): PaneSettingsDef {
  const text = (value: string) => fixedIncomeText(value, language);
  return {
    title: text("Treasury Auctions Settings"),
    fields: [
      {
        key: "historyDays",
        label: text("History window"),
        description: text("How far back auction results are requested."),
        type: "select",
        options: AUCTION_HISTORY_WINDOWS.map((days) => ({
          value: String(days),
          label: text(auctionHistoryLabel(days)),
        })),
        defaultValue: String(AUCTION_HISTORY_DAYS),
      },
    ],
  };
}

export const treasuryAuctionsModule: PluginModule = {
  setup(ctx) {
    attachTreasuryAuctionsPersistence(ctx.persistence, ctx.connectionHealth);
    attachHkTendersPersistence(ctx.persistence);
    disposeConnections = [
      ctx.connectionHealth.registerSource({
        id: TREASURY_FISCAL_DATA_CONNECTION_ID,
        name: "Treasury Fiscal Data",
        kind: "api",
        ownerId: "credit",
        priority: 300,
        detail: "fiscaldata.treasury.gov",
      }),
      ctx.connectionHealth.registerSource({
        id: TREASURY_DIRECT_CONNECTION_ID,
        name: "TreasuryDirect",
        kind: "api",
        ownerId: "credit",
        priority: 301,
        detail: "treasurydirect.gov",
      }),
    ];
  },

  dispose() {
    for (const dispose of disposeConnections) dispose();
    disposeConnections = [];
    resetTreasuryAuctionsPersistence();
    resetHkTendersPersistence();
  },

  paneTemplates: [
    {
      ...fixedIncomeShortcut({
        id: "treasury-auctions-pane",
        paneId: "treasury-auctions",
        label: "Treasury Auctions",
        description:
          "Bill, note, bond and TIPS auction results since 1979, from Treasury Fiscal Data and TreasuryDirect: rate, stop-out versus median, bid-to-cover, bidder takedown and size; an after view ranks each auction against its tenor and shows the yield's moves after it. Search by benchmark (10Y) or CUSIP. Hong Kong's EF Bills, EF Notes and Government Bond tenders too.",
        keywords: [
          "treasury",
          "auction",
          "auctions",
          "bills",
          "notes",
          "bonds",
          "tips",
          "frn",
          "bid",
          "cover",
          "indirect",
          "takedown",
          "tail",
          "when issued",
          "when-issued",
          "wi",
          "stop-out",
          "stop out",
          "treasury auction",
          "bond auction",
          "note auction",
          "bill auction",
          "auction results",
          "10 year auction",
          "30 year auction",
          "percentile",
          "cusip",
          "reopening",
          "issuance",
          "hong kong",
          "hk",
          "hkma",
          "exchange fund bills",
          "exchange fund notes",
          "efb",
          "hkgb",
          "hk government bonds",
          "tender",
          "tender results",
        ],
        shortcut: { prefix: "AUCT", argKind: "text", argOnlySelects: true, argOptional: true, argPlaceholder: "search" },
        headless: treasuryAuctionsHeadless,
        createInstance: (_context, options) => {
          const { params, settings } = auctionCommandRequest(options?.arg);
          return { placement: "floating", params, ...(settings ? { settings } : {}) };
        },
        publicShare: createPublicPaneShare("Treasury Auctions"),
      }, "treasury", "auctions"),
    },
  ],
};
