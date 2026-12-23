/** Plugins that used to ship inside Gloomberb and now live in their own repositories. */
export const EXTRACTED_PLUGINS = [
  // TV was a module inside Macro, so a user who turned Macro off was turning it off with it.
  { id: "tv", name: "TV", repo: "gloom-sh/gloom-tv", directory: "gloom-tv", codes: ["TV"], previousOwnerIds: ["macro", "macro-tv"] },
  { id: "substack", name: "Substack", repo: "gloom-sh/gloom-substack", directory: "gloom-substack", codes: ["SUB"] },
  { id: "ibkr", name: "Interactive Brokers", repo: "gloom-sh/gloom-ibkr", directory: "gloom-ibkr", codes: [] },
  { id: "ibkr-gateway", name: "IBKR Gateway", repo: "gloom-sh/gloom-ibkr-gateway", directory: "gloom-ibkr-gateway", codes: ["IBKR"] },
  { id: "public", name: "Public", repo: "gloom-sh/gloom-public", directory: "gloom-public", codes: [] },
  { id: "robinhood", name: "Robinhood", repo: "gloom-sh/gloom-robinhood", directory: "gloom-robinhood", codes: [] },
  { id: "simplefin", name: "SimpleFIN", repo: "gloom-sh/gloom-simplefin", directory: "gloom-simplefin", codes: [] },
  { id: "polls", name: "Polls", repo: "gloom-sh/gloom-polls", directory: "gloom-polls", codes: ["POLL"] },
  { id: "prediction-markets", name: "Prediction Markets", repo: "gloom-sh/gloom-prediction-markets", directory: "gloom-prediction-markets", codes: ["PM"] },
  // Bring-your-own-key AI left under a new id, so the choice to switch the old
  // one off is recorded against `ai` rather than against this entry.
  { id: "byok-ai", name: "BYOK AI", repo: "gloom-sh/gloom-byok-ai", directory: "gloom-byok-ai", codes: ["AGENT", "AI"], previousOwnerIds: ["ai"] },
  { id: "buildout", name: "TheBuildout", repo: "gloom-sh/gloom-buildout", directory: "gloom-buildout", codes: ["TBO", "TBOC"], previousOwnerIds: ["gloomberb-cloud"] },
  { id: "twitter", name: "X Feed", repo: "gloom-sh/gloom-twitter", directory: "gloom-twitter", codes: ["TWIT"], previousOwnerIds: ["gloomberb-cloud"] },
  { id: "world-map", name: "World Map", repo: "gloom-sh/gloom-map", directory: "gloom-map", codes: ["MAP"], previousOwnerIds: ["global-markets", "market-overview"] },
  { id: "bio", name: "Bio & FDA", repo: "gloom-sh/gloom-bio", directory: "gloom-bio", codes: ["TRIAL", "FDA"], previousAllOwnerIds: ["clinical-trials", "openfda"] },
  { id: "gov", name: "Government Awards & Congress", repo: "gloom-sh/gloom-gov", directory: "gloom-gov", codes: ["AWARDS", "CG"], previousAllOwnerIds: ["gloomberb-cloud", "alt-data"] },
  { id: "alt-data-feeds", name: "Alternative Data Feeds", repo: "gloom-sh/gloom-alt-data", directory: "gloom-alt-data", codes: ["HIRE", "APPS", "BUZZ", "STORES", "AKPI"], previousOwnerIds: ["alt-data"] },
  { id: "power", name: "Power & Grid", repo: "gloom-sh/gloom-power", directory: "gloom-power", codes: ["POWER", "EPWR"], previousOwnerIds: ["alt-data", "market-overview"] },
  // Only a saved layout that has the pane gets these back by itself; the command bar offers them to anyone who types the code.
  { id: "backtest", name: "Backtest", repo: "gloom-sh/gloom-backtest", directory: "gloom-backtest", codes: ["BT", "BTST"], previousOwnerIds: ["quant"], whenPaneIds: ["backtest"] },
  { id: "reverse-dcf", name: "Reverse DCF", repo: "gloom-sh/gloom-reverse-dcf", directory: "gloom-reverse-dcf", codes: ["RDCF"], previousOwnerIds: ["ticker-core"], whenPaneIds: ["reverse-dcf"] },
] as const;

export type ExtractedPlugin = (typeof EXTRACTED_PLUGINS)[number];

/** Reviewed defaults for official repositories that do not publish version tags yet. */
export const EXTRACTED_PLUGIN_COMMITS: Readonly<Record<string, string>> = {
  "gloom-sh/gloom-tv": "edfb4cdd2c4ca116c76a10718581cc63b013d755",
  "gloom-sh/gloom-public": "55742681dc429a9edba2c533af840c2f1d0fe768",
  "gloom-sh/gloom-robinhood": "7530862b1281dd5fed45d871a57b06c7964eb058",
  "gloom-sh/gloom-simplefin": "18e46d82d7ca444345b533ee3e05c55bc66caba8",
  "gloom-sh/gloom-polls": "90a780e7576e9794227bfc2322c9299c0aa5ec60",
  "gloom-sh/gloom-prediction-markets": "ec548ee9498303a3fa4ba4fba07dc6be118bf978",
  "gloom-sh/gloom-byok-ai": "cf5882442901ae445b3a2789242532f075fb06dd",
  "gloom-sh/gloom-buildout": "dee7f3062769ca7f1fa2c210313c7b4f890597d6",
  "gloom-sh/gloom-twitter": "ae1d251b404c1eca9ed989d0c24577690cb7866c",
  "gloom-sh/gloom-map": "20fbfda6b01f8286fe01f39daa04ef7ea3dfcb68",
  "gloom-sh/gloom-bio": "b70db4ee6aafecba93167401add3a78459c9502c",
  "gloom-sh/gloom-gov": "977caa4be29152a50cfb85b22cb60c12679bcd6b",
  "gloom-sh/gloom-alt-data": "3c861590544ae3f7012eb88209da1968256199de",
  "gloom-sh/gloom-power": "fde72af2e4936adf2a22510fc4d166fdbecfd9dc",
};
