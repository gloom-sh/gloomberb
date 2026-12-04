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
] as const;

export type ExtractedPlugin = (typeof EXTRACTED_PLUGINS)[number];
