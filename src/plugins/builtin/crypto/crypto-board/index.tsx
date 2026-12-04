import type { PluginModule } from "../../plugin-module";
import { LIVE_STREAMING_QUICK_SETTING, withLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { cryptoMarketsCache, DEFI_TVL_CACHES, STABLECOIN_SUPPLY_CACHES } from "./client";
import { BITCOIN_NETWORK_CACHES } from "./bitcoin-network";
import { cryptoBoardHeadless, cryptoListOf } from "./headless";
import { errorMessage } from "../../../../utils/errors";
import { commandTabParams } from "../../shared/command-tab";
import { CRYPTO_SERIES } from "./series";

export const cryptoBoardModule: PluginModule = {
  series: CRYPTO_SERIES,
  panes: [
    {
      id: "crypto-board",
      name: "Crypto",
      icon: "C",
      shareItem: { argument: true },
      get component(): typeof import("./pane").CryptoBoardPane { const { CryptoBoardPane } = require("./pane"); return CryptoBoardPane; },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 120, height: 32 },
      tableExport: true,
      headless: cryptoBoardHeadless,
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      settings: (context) => withLiveStreamingSetting({ title: "Crypto Settings", values: {}, fields: [] }, context.settings),
    },
  ],
  paneTemplates: [
    {
      id: "crypto-board-pane",
      paneId: "crypto-board",
      label: "Crypto",
      description: "Top crypto assets by market cap with live prices, 7D, 30D and 1Y returns, volume and market cap, stablecoin supply, DeFi TVL by protocol and chain, and each protocol's fees and revenue.",
      keywords: [
        "crypto", "cryp", "bitcoin", "ethereum", "coins", "stablecoins", "stablecoin supply", "digital", "currency",
        "defi", "tvl", "total value locked", "defi tvl", "on-chain", "onchain", "aave", "lido", "protocols", "chains",
        "fees", "revenue", "protocol fees", "protocol revenue", "defi fees", "defi revenue",
      ],
      // `CRYP stablecoin` and `CRYP tvl` open those lists; CRYP alone opens on the list the pane was last on.
      shortcut: {
        prefix: "CRYP", argKind: "text", argOnlySelects: true, argPlaceholder: "list", argOptional: true, openWithoutArg: true,
        argOptions: () => [
          { value: "coin", label: "Coins" },
          { value: "stablecoin", label: "Stablecoins" },
          { value: "defi", label: "DeFi TVL" },
        ],
        argError: (arg) => {
          try {
            cryptoListOf(arg);
            return null;
          } catch (error) {
            return { message: errorMessage(error), detail: "Type CRYP coin, CRYP stablecoin or CRYP tvl." };
          }
        },
      },
      headless: cryptoBoardHeadless,
      createInstance: (_context, options) => {
        const list = cryptoListOf(options?.arg);
        return { placement: "floating", ...(list ? { params: commandTabParams(list) } : {}) };
      },
    },
  ],
  caches: [cryptoMarketsCache, ...STABLECOIN_SUPPLY_CACHES, ...DEFI_TVL_CACHES, ...BITCOIN_NETWORK_CACHES],
};
