export type FuturesSector =
  | "equity-index"
  | "volatility"
  | "equity-sectors"
  | "rates"
  | "energy"
  | "metals"
  | "agriculture"
  | "livestock"
  | "currencies";

export interface FuturesContract {
  /** Continuous front-month symbol. */
  symbol: string;
  /** Exchange code traders quote, e.g. ES. */
  code: string;
  name: string;
  sector: FuturesSector;
  /**
   * Minimum price increment of the outright contract. It is the display
   * precision: silver ticks at $0.005, so rendering it with two decimals
   * collapses every tick. Rates contracts leave this unset because their
   * 32nd-based ticks (down to 1/256) do not map to a readable decimal count.
   */
  tick?: number;
  /** Exchange suffix of the root's listed contracts: CLZ26.NYM. */
  venue: "CME" | "CBT" | "NYM" | "CMX" | "NYB" | "CFE";
  /** Lists a contract for every calendar month. */
  everyMonth?: true;
  /**
   * What a price counts when the server's contract terms are not at hand: a
   * terms read that failed, or a root the server sends none for. Dutch TTF gas
   * quotes in euros per MWh, which a bare "EUR" does not say, live cattle in US
   * cents per pound, where the server's "USX" does not, and copper in USD / lb,
   * not a bare USD. Worded as the server's terms word it (checked 2026-11-17),
   * which win when they come.
   */
  unit?: string;
  /**
   * No listed security answers to the code typed alone, so a bare TTF, ZN or 6E
   * is this future wherever a symbol is typed. Codes a security also uses (NG
   * is NovaGold, CL Colgate, ZM Zoom, GC several venues' listings) leave it
   * unset: the security keeps the code and the future is its `=F` symbol.
   * Checked with `gloom quote <code>` signed out on 2026-10-11: each of
   * these was "Not a ticker", or for ZT and ZF a quote last updated in 2023 and
   * 2021 that search no longer lists. The sector, index and energy rows were
   * checked the same way on 2026-10-14: XAR is an ETF, XAU Goldmoney, SXI
   * Standex, SXT Sensient, RX BioSyent, EMD a closed-end fund, SOX the PHLX
   * index, and RS1, MES, MYM, M2K, MCL, MNG and HH are listed abroad.
   */
  bareCode?: true;
  /** Everyday names the board's own does not hold: oil is WTI crude, not heating or soybean oil. */
  aliases?: readonly string[];
  /**
   * A generic's row (VX1, VX2): it shows its symbol where the others show
   * their code, two rows of one root told apart, and its place on the curve
   * names it ("VIX Futures front month") until its quote or terms name the
   * month it prices.
   */
  generic?: { place: string };
}

/** 0.005 -> 3, 0.25 -> 2, 1 -> 0. Written for ticks, not general numbers. */
export function tickDecimals(tick: number): number {
  return tick.toFixed(10).replace(/0+$/, "").split(".")[1]?.length ?? 0;
}

const TREASURY_TICKS: Readonly<Record<string, number>> = { ZT: 1 / 256, ZF: 1 / 128, ZN: 1 / 64, ZB: 1 / 32, UB: 1 / 32 };

export function treasuryFuturesTick(root: string): number | undefined {
  return TREASURY_TICKS[root];
}

/**
 * Front-month continuous contracts, every one confirmed to resolve through the
 * market backend. `DX=F` is unavailable, and the dollar
 * index is already on the world indices board as `DX-Y.NYB`.
 */
export const FUTURES_CONTRACTS: FuturesContract[] = [
  { symbol: "ES=F", code: "ES", name: "E-Mini S&P 500", sector: "equity-index", venue: "CME", tick: 0.25 },
  { symbol: "NQ=F", code: "NQ", name: "E-Mini Nasdaq 100", sector: "equity-index", venue: "CME", tick: 0.25, bareCode: true },
  { symbol: "YM=F", code: "YM", name: "E-Mini Dow", sector: "equity-index", venue: "CBT", tick: 1, bareCode: true },
  { symbol: "RTY=F", code: "RTY", name: "E-Mini Russell 2000", sector: "equity-index", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "EMD=F", code: "EMD", name: "E-Mini S&P MidCap 400", sector: "equity-index", venue: "CME", tick: 0.1 },
  { symbol: "RS1=F", code: "RS1", name: "E-Mini Russell 1000", sector: "equity-index", venue: "CME", tick: 0.1 },
  { symbol: "NKD=F", code: "NKD", name: "Nikkei 225 (USD)", sector: "equity-index", venue: "CME", tick: 5, bareCode: true },
  // Quoted in yen: the same index points, each worth 500 yen, so the server has no dollar terms for it.
  { symbol: "NIY=F", code: "NIY", name: "Nikkei 225 (Yen)", sector: "equity-index", venue: "CME", tick: 5, unit: "index points", bareCode: true },
  { symbol: "MES=F", code: "MES", name: "Micro E-Mini S&P 500", sector: "equity-index", venue: "CME", tick: 0.25 },
  { symbol: "MNQ=F", code: "MNQ", name: "Micro E-Mini Nasdaq 100", sector: "equity-index", venue: "CME", tick: 0.25, bareCode: true },
  { symbol: "MYM=F", code: "MYM", name: "Micro E-Mini Dow", sector: "equity-index", venue: "CBT", tick: 1 },
  { symbol: "M2K=F", code: "M2K", name: "Micro E-Mini Russell 2000", sector: "equity-index", venue: "CME", tick: 0.1 },

  // CME's E-mini S&P Select Sector futures (XA*) and Select Industry futures
  // (SX*), named by their S&P index: each sector followed by its industries in
  // GICS order, then the Dow Jones U.S. Real Estate future on CBOT.
  { symbol: "XAE=F", code: "XAE", name: "S&P Energy", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "SXO=F", code: "SXO", name: "S&P Oil & Gas E&P", sector: "equity-sectors", venue: "CME", tick: 0.5, bareCode: true },
  { symbol: "XAB=F", code: "XAB", name: "S&P Materials", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "XAI=F", code: "XAI", name: "S&P Industrial", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "XAY=F", code: "XAY", name: "S&P Consumer Discretionary", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "SXR=F", code: "SXR", name: "S&P Retail", sector: "equity-sectors", venue: "CME", tick: 1, bareCode: true },
  { symbol: "XAP=F", code: "XAP", name: "S&P Consumer Staples", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "XAV=F", code: "XAV", name: "S&P Health Care", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "SXT=F", code: "SXT", name: "S&P Biotechnology", sector: "equity-sectors", venue: "CME", tick: 1 },
  { symbol: "XAF=F", code: "XAF", name: "S&P Financial", sector: "equity-sectors", venue: "CME", tick: 0.05, bareCode: true },
  { symbol: "SXB=F", code: "SXB", name: "S&P Regional Banks", sector: "equity-sectors", venue: "CME", tick: 0.25, bareCode: true },
  { symbol: "SXI=F", code: "SXI", name: "S&P Insurance", sector: "equity-sectors", venue: "CME", tick: 0.5 },
  { symbol: "XAK=F", code: "XAK", name: "S&P Technology", sector: "equity-sectors", venue: "CME", tick: 0.1, bareCode: true },
  { symbol: "SOX=F", code: "SOX", name: "PHLX Semiconductor", sector: "equity-sectors", venue: "CME", tick: 0.5 },
  { symbol: "XAZ=F", code: "XAZ", name: "S&P Communication Services", sector: "equity-sectors", venue: "CME", tick: 0.05, bareCode: true },
  { symbol: "XAU=F", code: "XAU", name: "S&P Utilities", sector: "equity-sectors", venue: "CME", tick: 0.1 },
  { symbol: "XAR=F", code: "XAR", name: "S&P Real Estate", sector: "equity-sectors", venue: "CME", tick: 0.05 },
  { symbol: "RX=F", code: "RX", name: "Dow Jones U.S. Real Estate", sector: "equity-sectors", venue: "CBT", tick: 0.1 },

  { symbol: "ZT=F", code: "ZT", name: "2-Year T-Note", sector: "rates", venue: "CBT", unit: "% of par", bareCode: true },
  { symbol: "ZF=F", code: "ZF", name: "5-Year T-Note", sector: "rates", venue: "CBT", unit: "% of par", bareCode: true },
  { symbol: "ZN=F", code: "ZN", name: "10-Year T-Note", sector: "rates", venue: "CBT", unit: "% of par", bareCode: true },
  { symbol: "ZB=F", code: "ZB", name: "30-Year T-Bond", sector: "rates", venue: "CBT", unit: "% of par", bareCode: true },
  { symbol: "UB=F", code: "UB", name: "Ultra T-Bond", sector: "rates", venue: "CBT", unit: "% of par", bareCode: true },

  { symbol: "CL=F", code: "CL", name: "WTI Crude Oil", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.01, unit: "USD / barrel", aliases: ["oil"] },
  // NYMEX's Brent, cash-settled to the ICE Brent futures settlement; ICE's own contract (B) is not carried.
  { symbol: "BZ=F", code: "BZ", name: "Brent Crude Oil Last Day Financial", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.01, unit: "USD / barrel" },
  { symbol: "NG=F", code: "NG", name: "Natural Gas", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.001, unit: "USD / MMBtu", aliases: ["natgas", "nat gas"] },
  // Quoted in euros per MWh.
  { symbol: "TTF=F", code: "TTF", name: "Dutch TTF Gas", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.001, unit: "EUR / MWh", bareCode: true },
  { symbol: "RB=F", code: "RB", name: "RBOB Gasoline", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.0001, unit: "USD / gallon" },
  { symbol: "HO=F", code: "HO", name: "Heating Oil", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.0001, unit: "USD / gallon" },
  // Cash settled on the CL and NG final settlements.
  { symbol: "QM=F", code: "QM", name: "E-Mini Crude Oil", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.025, unit: "USD / barrel", bareCode: true },
  { symbol: "MCL=F", code: "MCL", name: "Micro WTI Crude Oil", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.01, unit: "USD / barrel" },
  { symbol: "QG=F", code: "QG", name: "E-Mini Natural Gas", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.005, unit: "USD / MMBtu", bareCode: true },
  { symbol: "MNG=F", code: "MNG", name: "Micro Henry Hub Natural Gas", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.001, unit: "USD / MMBtu" },
  { symbol: "HH=F", code: "HH", name: "Henry Hub Last Day Financial", sector: "energy", venue: "NYM", everyMonth: true, tick: 0.001, unit: "USD / MMBtu" },

  { symbol: "GC=F", code: "GC", name: "Gold", sector: "metals", venue: "CMX", tick: 0.1, unit: "USD / troy oz" },
  { symbol: "SI=F", code: "SI", name: "Silver", sector: "metals", venue: "CMX", tick: 0.005, unit: "USD / troy oz" },
  { symbol: "HG=F", code: "HG", name: "Copper", sector: "metals", venue: "CMX", tick: 0.0005, unit: "USD / lb" },
  // COMEX's micro metals, each settled daily at its full-size contract's settlement for the month.
  { symbol: "MGC=F", code: "MGC", name: "Micro Gold", sector: "metals", venue: "CMX", tick: 0.1, unit: "USD / troy oz" },
  { symbol: "SIL=F", code: "SIL", name: "Micro Silver", sector: "metals", venue: "CMX", tick: 0.005, unit: "USD / troy oz" },
  { symbol: "MHG=F", code: "MHG", name: "Micro Copper", sector: "metals", venue: "CMX", tick: 0.0005, unit: "USD / lb" },
  { symbol: "ALI=F", code: "ALI", name: "Aluminum", sector: "metals", venue: "CMX", tick: 0.25, unit: "USD / metric ton" },
  { symbol: "PL=F", code: "PL", name: "Platinum", sector: "metals", venue: "NYM", tick: 0.1, unit: "USD / troy oz" },
  { symbol: "PA=F", code: "PA", name: "Palladium", sector: "metals", venue: "NYM", tick: 0.1, unit: "USD / troy oz" },

  // Most grains and softs quote in US cents (cocoa, soybean meal and lumber in
  // dollars); a tick is in the quote's own units.
  { symbol: "ZC=F", code: "ZC", name: "Corn", sector: "agriculture", venue: "CBT", tick: 0.25, unit: "US cents / bushel" },
  { symbol: "ZS=F", code: "ZS", name: "Soybeans", sector: "agriculture", venue: "CBT", tick: 0.25, unit: "US cents / bushel" },
  { symbol: "ZM=F", code: "ZM", name: "Soybean Meal", sector: "agriculture", venue: "CBT", tick: 0.1, unit: "USD / short ton" },
  { symbol: "ZL=F", code: "ZL", name: "Soybean Oil", sector: "agriculture", venue: "CBT", tick: 0.01, unit: "US cents / lb", bareCode: true },
  { symbol: "ZW=F", code: "ZW", name: "Chicago SRW Wheat", sector: "agriculture", venue: "CBT", tick: 0.25, unit: "US cents / bushel", bareCode: true },
  { symbol: "KE=F", code: "KE", name: "KC HRW Wheat", sector: "agriculture", venue: "CBT", tick: 0.25, unit: "US cents / bushel" },
  { symbol: "KC=F", code: "KC", name: "Coffee", sector: "agriculture", venue: "NYB", tick: 0.05, unit: "US cents / lb" },
  { symbol: "SB=F", code: "SB", name: "Sugar #11", sector: "agriculture", venue: "NYB", tick: 0.01, unit: "US cents / lb" },
  { symbol: "CC=F", code: "CC", name: "Cocoa", sector: "agriculture", venue: "NYB", tick: 1, unit: "USD / metric ton" },
  { symbol: "CT=F", code: "CT", name: "Cotton #2", sector: "agriculture", venue: "NYB", tick: 0.01, unit: "US cents / lb", bareCode: true },
  { symbol: "OJ=F", code: "OJ", name: "Orange Juice", sector: "agriculture", venue: "NYB", tick: 0.05, unit: "US cents / lb", bareCode: true },
  { symbol: "LBR=F", code: "LBR", name: "Lumber", sector: "agriculture", venue: "CME", tick: 0.5, unit: "USD / 1,000 board ft", bareCode: true },

  // Quoted in US cents per pound.
  { symbol: "LE=F", code: "LE", name: "Live Cattle", sector: "livestock", venue: "CME", tick: 0.025, unit: "US cents / lb" },
  { symbol: "HE=F", code: "HE", name: "Lean Hogs", sector: "livestock", venue: "CME", tick: 0.025, unit: "US cents / lb" },

  // Quoted in US dollars per unit of the foreign currency, as the server's terms state for most of them.
  { symbol: "6E=F", code: "6E", name: "Euro FX", sector: "currencies", venue: "CME", tick: 0.00005, unit: "USD / EUR", bareCode: true },
  { symbol: "6J=F", code: "6J", name: "Japanese Yen", sector: "currencies", venue: "CME", tick: 0.0000005, unit: "USD / JPY", bareCode: true },
  { symbol: "6B=F", code: "6B", name: "British Pound", sector: "currencies", venue: "CME", tick: 0.0001, unit: "USD / GBP", bareCode: true },
  { symbol: "6A=F", code: "6A", name: "Australian Dollar", sector: "currencies", venue: "CME", tick: 0.00005, unit: "USD / AUD", bareCode: true },
  { symbol: "6C=F", code: "6C", name: "Canadian Dollar", sector: "currencies", venue: "CME", tick: 0.00005, unit: "USD / CAD", bareCode: true },
  { symbol: "6S=F", code: "6S", name: "Swiss Franc", sector: "currencies", venue: "CME", tick: 0.00005, unit: "USD / CHF", bareCode: true },
];

/**
 * The board's Volatility group: Cboe's VIX futures, the first two months, as
 * their generics VX1 and VX2, which Gloom Cloud quotes at Cboe's daily
 * settlement, the prices `CTM VX` draws. Kept out of FUTURES_CONTRACTS: VX has
 * no continuous `=F` symbol and lists its contracts as VX/X6, which the
 * catalogue's code and listed-contract lookups do not read. A settlement
 * carries four decimals (23.6945), so the display tick does too; the contract
 * trades in 0.05.
 */
const VOLATILITY_FUTURES: readonly FuturesContract[] = [
  { symbol: "VX1", code: "VX", name: "VIX Futures", sector: "volatility", venue: "CFE", tick: 0.0001, generic: { place: "front month" } },
  { symbol: "VX2", code: "VX", name: "VIX Futures", sector: "volatility", venue: "CFE", tick: 0.0001, generic: { place: "2nd month" } },
];

/** What a board row is called in its symbol column: its code (ES), or a generic's own symbol (VX1). */
export function futuresBoardCode(contract: FuturesContract): string {
  return contract.generic ? contract.symbol : contract.code;
}

/** Every row the FUT board lists: each root's front contract, and the VIX futures' first two months. */
export const FUTURES_BOARD_ROWS: readonly FuturesContract[] = [...FUTURES_CONTRACTS, ...VOLATILITY_FUTURES];

export const FUTURES_SECTOR_LABELS: Record<FuturesSector, string> = {
  "equity-index": "Equity Index",
  volatility: "Volatility",
  "equity-sectors": "Equity Sectors",
  rates: "Rates",
  energy: "Energy",
  metals: "Metals",
  agriculture: "Agriculture",
  livestock: "Livestock",
  currencies: "Currencies",
};

export const FUTURES_SECTOR_ORDER: FuturesSector[] = [
  "equity-index",
  "volatility",
  "equity-sectors",
  "rates",
  "energy",
  "metals",
  "agriculture",
  "livestock",
  "currencies",
];

/**
 * The board's groups a reader names by a word: its sectors in any of their
 * forms, and the two the Agriculture sector holds that traders name apart,
 * the softs (grown, not mined, and traded in New York) and the grains with
 * their soybean products.
 */
const FUTURES_GROUP_WORDS: ReadonlyArray<{ words: readonly string[]; label: string; matches: (contract: FuturesContract) => boolean }> = [
  { words: ["softs", "soft", "soft commodities"], label: "softs", matches: (contract) => ["KC", "SB", "CC", "CT", "OJ"].includes(contract.code) },
  { words: ["grains", "grain", "grains and oilseeds"], label: "grains", matches: (contract) => ["ZC", "ZS", "ZM", "ZL", "ZW", "KE"].includes(contract.code) },
  { words: ["agriculture", "agricultural", "ags", "ag", "agri"], label: "agriculture", matches: (contract) => contract.sector === "agriculture" },
  { words: ["metals", "metal"], label: "metals", matches: (contract) => contract.sector === "metals" },
  { words: ["energy", "energies"], label: "energy", matches: (contract) => contract.sector === "energy" },
  { words: ["livestock", "meats"], label: "livestock", matches: (contract) => contract.sector === "livestock" },
  { words: ["currencies", "currency", "fx"], label: "currencies", matches: (contract) => contract.sector === "currencies" },
  { words: ["rates", "interest rates", "treasuries"], label: "rates", matches: (contract) => contract.sector === "rates" },
  { words: ["equity index", "equity indices", "indices", "stock index", "stock indices"], label: "equity index",
    matches: (contract) => contract.sector === "equity-index" },
  { words: ["equity sectors", "sector futures"], label: "equity sectors", matches: (contract) => contract.sector === "equity-sectors" },
  { words: ["volatility", "vol", "vix futures"], label: "volatility", matches: (contract) => contract.sector === "volatility" },
];

/**
 * The rows a group word stands for (`FUT softs`, `FUT agriculture`), or null
 * for any other search. A sector's word lists that sector alone: "energy"
 * is the energy futures, not the S&P Energy sector future beside them.
 */
export function futuresGroupFilter(query: string): ((contract: FuturesContract) => boolean) | null {
  const typed = query.trim().toLowerCase().replace(/\s+/g, " ");
  return FUTURES_GROUP_WORDS.find((group) => group.words.includes(typed))?.matches ?? null;
}

/** The group words a contract is found by, as a catalog search reads them: KC is softs and agriculture. */
export function futuresGroupTags(contract: FuturesContract): string[] {
  return FUTURES_GROUP_WORDS.filter((group) => group.matches(contract)).map((group) => group.label);
}

export function getContractsBySector(): Map<FuturesSector, FuturesContract[]> {
  const map = new Map<FuturesSector, FuturesContract[]>();
  for (const sector of FUTURES_SECTOR_ORDER) {
    map.set(sector, FUTURES_BOARD_ROWS.filter((contract) => contract.sector === sector));
  }
  return map;
}

const BY_CODE: ReadonlyMap<string, FuturesContract> = new Map(FUTURES_CONTRACTS.map((contract) => [contract.code, contract]));
const BY_SYMBOL: ReadonlyMap<string, FuturesContract> = new Map(FUTURES_CONTRACTS.map((contract) => [contract.symbol, contract]));

const typed = (value: unknown) => typeof value === "string" ? value.trim().toUpperCase() : "";

/**
 * CME's crypto futures, which have a curve (CTM) but no board row, so their
 * name and tick live here. Outright ticks: BTC $5, ETH $0.50, SOL $0.05, XRP
 * $0.0005 (each $25 a contract). Their contracts are listed as ETHX26.CME.
 */
export const CME_CRYPTO_FUTURES: readonly { code: string; name: string; tick: number }[] = [
  { code: "BTC", name: "Bitcoin", tick: 5 }, { code: "ETH", name: "Ether", tick: 0.5 },
  { code: "SOL", name: "Solana", tick: 0.05 }, { code: "XRP", name: "XRP", tick: 0.0005 },
];

/**
 * CME's micro crypto futures (Micro Bitcoin, Micro Ether, Micro SOL, Micro
 * XRP): listed as MBTX26.CME, with no curve or board row, so only their codes
 * live here.
 */
const CME_MICRO_CRYPTO_ROOTS: ReadonlySet<string> = new Set(["MBT", "MET", "MSL", "MXP"]);

/** A root, a month letter and a two-digit year: CLZ26, ETHX26, 6EH27. */
const LISTED_CONTRACT_CODE = /^([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{2})$/;

/** The venue a root's contracts list on (CME, NYM): the board's, or CME for its crypto roots, micros included. Null for another root. */
export function futuresRootVenue(root: string): string | null {
  return BY_CODE.get(root)?.venue
    ?? (CME_CRYPTO_FUTURES.some((row) => row.code === root) || CME_MICRO_CRYPTO_ROOTS.has(root) ? "CME" : null);
}

/**
 * A listed contract's code as CTM prints it (ETHX26, CLZ26), as the symbol
 * its quote has (ETHX26.CME, CLZ26.NYM): the code with its root's venue.
 * Null for any other text, and for a root neither the board nor CME crypto,
 * micros included, has.
 */
export function listedFuturesSymbol(code: unknown): string | null {
  const match = LISTED_CONTRACT_CODE.exec(typed(code));
  if (!match) return null;
  const venue = futuresRootVenue(match[1]!);
  return venue ? `${match[0]}.${venue}` : null;
}

/** The board row a bare code names, in any case: NG is Natural Gas whether or not a security also uses NG. */
export function futuresContractByCode(code: unknown): FuturesContract | null {
  return BY_CODE.get(typed(code)) ?? null;
}

/**
 * The board row a futures function's typed argument names, by code or
 * continuous symbol: ttf, TTF and TTF=F are Dutch TTF Gas. A typed argument
 * always means the future, so NG here is natural gas, never NovaGold.
 */
export function futuresBoardContract(value: unknown): FuturesContract | null {
  return BY_SYMBOL.get(typed(value)) ?? futuresContractByCode(value);
}

/**
 * A contract's name as a reader may type it, with its number marked any way:
 * "SUGAR NO. 11", the CFTC's name, and "Sugar #11", the board's, are both
 * "sugar 11". Lower case, "No."/"Nr." before a number and "#" dropped,
 * spaces collapsed.
 */
export function futuresNameKey(text: string): string {
  return text.toLowerCase().replace(/\b(?:no|nr)\.?\s*(?=\d)/g, " ").replace(/#/g, " ").replace(/\s+/g, " ").trim();
}

const nameWords = (text: string) => futuresNameKey(text).split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The item a typed name means: every word of it starts a word of the item's
 * name ("orange juice", "sugar" for Sugar #11, "soybean" for Soybeans). Among
 * those that match, the name with the fewest other words wins, then the
 * list's order: "crude" is WTI before Brent and the micro, "yen" the Japanese
 * yen before the Nikkei quoted in yen. A name of fewer than three letters
 * matches nothing, so a slip of a code does not land on a random row.
 */
export function bestNameMatch<T>(items: readonly T[], names: (item: T) => readonly string[], value: unknown): T | null {
  const wanted = typeof value === "string" ? nameWords(value) : [];
  if (wanted.join("").length < 3) return null;
  let best: T | null = null;
  let fewest = Number.POSITIVE_INFINITY;
  for (const item of items) {
    for (const name of names(item)) {
      const have = nameWords(name);
      if (have.length >= fewest || !wanted.every((word) => have.some((part) => part.startsWith(word)))) continue;
      best = item;
      fewest = have.length;
    }
  }
  return best;
}

/**
 * The board row a commodity's name stands for, as a reader types it into a
 * futures function: cocoa, coffee, sugar, cotton, orange juice, gold, copper,
 * crude, natural gas. Codes and symbols are `futuresBoardContract`'s.
 */
export function futuresContractByName(value: unknown): FuturesContract | null {
  return bestNameMatch(FUTURES_CONTRACTS, (contract) => [contract.name, ...contract.aliases ?? []], value);
}

/**
 * The commodity words that name a board row when typed as a symbol, and the
 * future each stands for: energy, metals, grains and softs, livestock. A list,
 * not the words of every row's name, so DOW, NOTE, BOND, DOLLAR, NAT and LIVE,
 * words of index, rate, currency and livestock rows, name none.
 */
const COMMODITY_WORDS: Readonly<Record<string, string>> = {
  BRENT: "BZ=F",
  WTI: "CL=F",
  OIL: "CL=F",
  CRUDE: "CL=F",
  NATGAS: "NG=F",
  GASOLINE: "RB=F",
  RBOB: "RB=F",
  GOLD: "GC=F",
  SILVER: "SI=F",
  COPPER: "HG=F",
  ALUMINUM: "ALI=F",
  ALUMINIUM: "ALI=F",
  PLATINUM: "PL=F",
  PALLADIUM: "PA=F",
  CORN: "ZC=F",
  WHEAT: "ZW=F",
  SOYBEANS: "ZS=F",
  SOYBEAN: "ZS=F",
  SOY: "ZS=F",
  COFFEE: "KC=F",
  SUGAR: "SB=F",
  COCOA: "CC=F",
  COTTON: "CT=F",
  LUMBER: "LBR=F",
  CATTLE: "LE=F",
  HOGS: "HE=F",
};

/**
 * The board row a commodity's word names when typed as a symbol (BRENT is
 * Brent Crude Oil Last Day Financial, BZ=F; WTI, OIL and CRUDE are WTI Crude Oil, CL=F; GOLD is
 * GC=F), from COMMODITY_WORDS alone. Null for any other word.
 */
export function futuresContractByWord(symbol: unknown): FuturesContract | null {
  const future = COMMODITY_WORDS[typed(symbol).toUpperCase()];
  return future ? FUTURES_CONTRACTS.find((contract) => contract.symbol === future) ?? null : null;
}

/**
 * The future a bare symbol typed for a security stands for: a code no listed
 * security answers to (TTF is TTF=F). Null for every other symbol, and for a
 * code a security keeps (NG), whose future is NG=F.
 */
export function bareFuturesCode(symbol: unknown): FuturesContract | null {
  const contract = futuresContractByCode(symbol);
  return contract?.bareCode ? contract : null;
}

/**
 * The board row the ticker under the cursor names, for a futures function
 * opened without an argument: its continuous symbol (NG=F) or a code no
 * security answers to (TTF). A bare code a security keeps (NG, ZM, PL) is that
 * security's, never the future's.
 */
export function futuresBoardContractForTicker(ticker: unknown): FuturesContract | null {
  return BY_SYMBOL.get(typed(ticker)) ?? bareFuturesCode(ticker);
}
