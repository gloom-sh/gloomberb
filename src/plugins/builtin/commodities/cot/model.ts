import { MISSING_VALUE } from "../../../../utils/format";
import type { CotClass, CotContractPayload, CotFamily, CotHistoryPoint, CotPositions } from "../../../../api-client/cot";
import { staticSeries } from "../../../../components/chart/static/series";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { PricePoint } from "../../../../types/financials";
import { formatMarketPriceWithCurrency, formatPriceObservation } from "../../../../market-data/market/format";
import { futuresPricePer } from "../../../../market-data/futures-contract";
import { unitCurrencyToken } from "../../../../time-series/price-units";
import { cleanFloat32Price } from "../../../../cli/history-rows";
import { zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";
import { cryptoPairCoin, isFuturesSymbol } from "../../shared/crypto-pair";
import {
  bestNameMatch, FUTURES_CONTRACTS, futuresBoardContract, futuresBoardContractForTicker, futuresContractByCode, futuresContractByName, type FuturesContract,
} from "../../../../market-data/futures-board";

export const COT_CLASSES: Record<CotFamily, Array<{ value: CotClass; label: string }>> = {
  legacy: [{ value: "noncommercial", label: "Noncommercial" }, { value: "commercial", label: "Commercial" }, { value: "nonreportable", label: "Nonreportable" }],
  disaggregated: [{ value: "managed-money", label: "Managed Money" }, { value: "producer", label: "Producer/Merchant" }, { value: "swap", label: "Swap Dealers" }, { value: "other-reportable", label: "Other Reportables" }, { value: "nonreportable", label: "Nonreportable" }],
  tff: [{ value: "leveraged-funds", label: "Leveraged Funds" }, { value: "asset-manager", label: "Asset Manager/Institutional" }, { value: "dealer", label: "Dealer/Intermediary" }, { value: "other-reportable", label: "Other Reportables" }, { value: "nonreportable", label: "Nonreportable" }],
};
/** The three CFTC reports, as the pane's tabs and `--report` name them. */
export const COT_FAMILIES: ReadonlyArray<{ value: CotFamily; label: string }> = [
  { value: "legacy", label: "Legacy" }, { value: "disaggregated", label: "Disaggregated" }, { value: "tff", label: "Financial (TFF)" },
];
export function cotFamily(value: unknown): CotFamily { return value === "disaggregated" || value === "tff" ? value : "legacy"; }
/** Futures alone, as before, or futures and options combined. */
export const COT_POSITIONS: ReadonlyArray<{ value: CotPositions; label: string }> = [
  { value: "futures-only", label: "Futures only" }, { value: "combined", label: "Futures + options" },
];
export function cotPositions(value: unknown): CotPositions { return value === "combined" ? "combined" : "futures-only"; }
/** How a status line names the positions counted: "futures only" or "futures + options". */
export const cotPositionsText = (positions: CotPositions) => positions === "combined" ? "futures + options" : "futures only";
const ROOTS: Record<string, { code: string; exchange: string; priceSymbol: string | null; name: string; crypto?: true }> = {
  ZN: { code: "043602", exchange: "CBT", priceSymbol: "ZN=F", name: "10-Year T-Note" },
  ZQ: { code: "045601", exchange: "CBT", priceSymbol: "ZQ=F", name: "30-Day Fed Funds" },
  CL: { code: "067651", exchange: "NYM", priceSymbol: "CL=F", name: "WTI Crude Oil" },
  SI: { code: "084691", exchange: "CMX", priceSymbol: "SI=F", name: "Silver" },
  GC: { code: "088691", exchange: "CMX", priceSymbol: "GC=F", name: "Gold" },
  VX: { code: "1170E1", exchange: "CFE", priceSymbol: null, name: "VIX Futures" },
  SR3: { code: "134741", exchange: "CME", priceSymbol: null, name: "3-Month SOFR" },
  ES: { code: "13874A", exchange: "CME", priceSymbol: "ES=F", name: "E-Mini S&P 500" },
  // CME crypto, verified against the CFTC board on 2026-10-09.
  BTC: { code: "133741", exchange: "CME", priceSymbol: "BTC=F", name: "Bitcoin", crypto: true },
  ETH: { code: "146021", exchange: "CME", priceSymbol: "ETH=F", name: "Ether", crypto: true },
  MBT: { code: "133742", exchange: "CME", priceSymbol: null, name: "Micro Bitcoin", crypto: true },
  MET: { code: "146022", exchange: "CME", priceSymbol: null, name: "Micro Ether", crypto: true },
  SOL: { code: "177741", exchange: "CME", priceSymbol: null, name: "Solana", crypto: true },
  XRP: { code: "176740", exchange: "CME", priceSymbol: null, name: "XRP", crypto: true },
};
/** The verified root aliases, labeled "ZQ 30-Day Fed Funds"; `cotContractCode` also takes every FUT board root the CFTC reports. */
const ICE_MARKETS = [
  { code: "ICE00B", root: "BRENT", name: "ICE Brent Crude", aliases: ["brent", "ice brent", "brent crude", "brent crude oil", "ice brent crude", "ice brent crude oil"], exchange: "NYM", priceSymbol: "BZ=F" },
  { code: "ICE00G", root: "GASOIL", name: "ICE Gasoil", aliases: ["gasoil", "gas oil", "ice gasoil", "ice gas oil", "low sulphur gasoil"], exchange: "ICEU", priceSymbol: null },
  { code: "ICEDBI", root: "ICE DUBAI", name: "ICE Dubai 1st Line", aliases: ["dubai", "ice dubai", "dubai 1st line", "ice dubai 1st line"], exchange: "ICEU", priceSymbol: null },
  { code: "ICE00C", root: "ICE COCOA", name: "ICE Cocoa", aliases: ["ice cocoa", "london cocoa"], exchange: "ICEU", priceSymbol: null },
  { code: "ICE0RC", root: "ROBUSTA", name: "ICE Robusta Coffee", aliases: ["robusta", "robusta coffee", "ice robusta", "ice robusta coffee", "rc", "ice rc"], exchange: "ICEU", priceSymbol: null },
  { code: "ICE00W", root: "WHITE SUGAR", name: "ICE White Sugar", aliases: ["white sugar", "ice white sugar"], exchange: "ICEU", priceSymbol: null },
  { code: "ICE00T", root: "ICE WHEAT", name: "ICE Wheat", aliases: ["ice wheat", "feed wheat", "uk wheat", "london wheat"], exchange: "ICEU", priceSymbol: null },
  { code: "067411", root: "ICE WTI", name: "ICE WTI Crude", aliases: ["ice wti", "ice wti crude", "ice wti crude oil"], exchange: "ICEU", priceSymbol: null },
] as const;
const iceMarket = (value: string) => {
  const input = value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return ICE_MARKETS.find((market) => (market.aliases as readonly string[]).includes(input));
};
export const COT_ROOT_OPTIONS = [...Object.entries(ROOTS).map(([root, row]) => ({ value: root, label: root === row.name ? root : `${root} ${row.name}` })),
  ...ICE_MARKETS.map((market) => ({ value: market.aliases[0], label: market.name }))];
export function cotDefaultFamily(code: string | null): CotFamily { return code?.startsWith("ICE") ? "disaggregated" : "legacy"; }
/** The crypto roots named for a coin, which a coin pair (BTC-USD) can stand for. The micros have no pair. */
const COIN_PAIR_ROOTS: ReadonlySet<string> = new Set(["BTC", "ETH", "SOL", "XRP"]);
/**
 * Front-month price overlays for major markets without a root alias, each
 * checked to return five years of daily history (2026-09-24). Keyed by CFTC
 * code, never added to ROOTS: an alias would also claim the equity ticker under
 * the cursor (ZM, ZS, PL). A FUT board root typed as an argument finds its
 * market here through its price symbol (NG is NG=F, so 023651). No cash index
 * stands in, so the dollar index has none. Orange juice and lumber were added
 * on 2026-10-11 so their board roots open a market; lumber's contract (LBR)
 * started in August 2022, so its price begins there. Bitcoin and ether are in
 * ROOTS, where `cotContractCodeForTicker` keeps the same guard for their aliases.
 */
const PRICE_OVERLAYS: Record<string, { exchange: string; priceSymbol: string }> = {
  "209742": { exchange: "CME", priceSymbol: "NQ=F" }, "239742": { exchange: "CME", priceSymbol: "RTY=F" },
  "124603": { exchange: "CBT", priceSymbol: "YM=F" },
  "042601": { exchange: "CBT", priceSymbol: "ZT=F" }, "044601": { exchange: "CBT", priceSymbol: "ZF=F" },
  "043607": { exchange: "CBT", priceSymbol: "TN=F" }, "020601": { exchange: "CBT", priceSymbol: "ZB=F" },
  "020604": { exchange: "CBT", priceSymbol: "UB=F" },
  "099741": { exchange: "CME", priceSymbol: "6E=F" }, "097741": { exchange: "CME", priceSymbol: "6J=F" },
  "096742": { exchange: "CME", priceSymbol: "6B=F" }, "090741": { exchange: "CME", priceSymbol: "6C=F" },
  "232741": { exchange: "CME", priceSymbol: "6A=F" }, "092741": { exchange: "CME", priceSymbol: "6S=F" },
  "095741": { exchange: "CME", priceSymbol: "6M=F" },
  "023651": { exchange: "NYM", priceSymbol: "NG=F" }, "111659": { exchange: "NYM", priceSymbol: "RB=F" },
  "022651": { exchange: "NYM", priceSymbol: "HO=F" }, "06765T": { exchange: "NYM", priceSymbol: "BZ=F" },
  "085692": { exchange: "CMX", priceSymbol: "HG=F" }, "076651": { exchange: "NYM", priceSymbol: "PL=F" },
  "075651": { exchange: "NYM", priceSymbol: "PA=F" },
  "002602": { exchange: "CBT", priceSymbol: "ZC=F" }, "005602": { exchange: "CBT", priceSymbol: "ZS=F" },
  "001602": { exchange: "CBT", priceSymbol: "ZW=F" }, "001612": { exchange: "CBT", priceSymbol: "KE=F" },
  "007601": { exchange: "CBT", priceSymbol: "ZL=F" }, "026603": { exchange: "CBT", priceSymbol: "ZM=F" },
  "083731": { exchange: "NYB", priceSymbol: "KC=F" }, "080732": { exchange: "NYB", priceSymbol: "SB=F" },
  "033661": { exchange: "NYB", priceSymbol: "CT=F" }, "073732": { exchange: "NYB", priceSymbol: "CC=F" },
  "040701": { exchange: "NYB", priceSymbol: "OJ=F" }, "058644": { exchange: "CME", priceSymbol: "LBR=F" },
  "057642": { exchange: "CME", priceSymbol: "LE=F" }, "054642": { exchange: "CME", priceSymbol: "HE=F" },
  "061641": { exchange: "CME", priceSymbol: "GF=F" },
  // Sector, index and energy roots added on 2026-10-14, each CFTC market matched
  // by name and open interest against the board and checked for five years of
  // front-price history the same day.
  "138749": { exchange: "CME", priceSymbol: "XAE=F" }, "13874H": { exchange: "CME", priceSymbol: "XAB=F" },
  "13874F": { exchange: "CME", priceSymbol: "XAI=F" }, "138748": { exchange: "CME", priceSymbol: "XAP=F" },
  "13874E": { exchange: "CME", priceSymbol: "XAV=F" }, "13874C": { exchange: "CME", priceSymbol: "XAF=F" },
  "13874I": { exchange: "CME", priceSymbol: "XAK=F" }, "13874P": { exchange: "CME", priceSymbol: "XAZ=F" },
  "13874J": { exchange: "CME", priceSymbol: "XAU=F" }, "240741": { exchange: "CME", priceSymbol: "NKD=F" },
  "240743": { exchange: "CME", priceSymbol: "NIY=F" }, "13874U": { exchange: "CME", priceSymbol: "MES=F" },
  "209747": { exchange: "CME", priceSymbol: "MNQ=F" }, "239747": { exchange: "CME", priceSymbol: "M2K=F" },
  "124608": { exchange: "CBT", priceSymbol: "MYM=F" },
};
/**
 * Board roots the CFTC reports whose front alias has no five years of daily
 * history to overlay (checked 2026-10-14): positioning without a price line.
 * The CFTC reports the consumer discretionary sector some weeks only.
 */
const UNPRICED_BOARD_MARKETS: Readonly<Record<string, string>> = {
  EMD: "33874A", RX: "124606", XAY: "138747", HH: "023A55",
};
/** The CFTC market a FUT board root reports under, by its price symbol; null for one the CFTC does not report (TTF). */
function boardMarketCode(contract: FuturesContract): string | null {
  return Object.values(ROOTS).find((row) => row.priceSymbol === contract.symbol)?.code
    ?? Object.entries(PRICE_OVERLAYS).find(([, row]) => row.priceSymbol === contract.symbol)?.[0]
    ?? UNPRICED_BOARD_MARKETS[contract.code]
    ?? null;
}
/**
 * The markets most readers mean by "positioning", verified against the live
 * CFTC boards on 2026-09-22. A code missing from a report family simply does
 * not appear; nothing is substituted. Everything else is one scope switch away.
 */
export const COT_MAJOR_CODES: ReadonlySet<string> = new Set([
  ...ICE_MARKETS.map((market) => market.code),
  // Equity index and volatility
  "13874A", "209742", "239742", "124603", "1170E1",
  // Rates
  "042601", "044601", "043602", "043607", "020601", "020604", "045601", "134741",
  // Currencies
  "099741", "097741", "096742", "090741", "232741", "092741", "095741", "098662",
  // Crypto
  "133741", "146021",
  // Energy
  "067651", "023651", "111659", "022651", "06765T",
  // Metals
  "088691", "084691", "085692", "076651", "075651",
  // Grains and softs
  "002602", "005602", "001602", "001612", "007601", "026603", "083731", "080732", "033661", "073732",
  // Livestock
  "057642", "054642", "061641",
]);
export const COT_SCOPES = [{ value: "major", label: "Major markets" }, { value: "all", label: "All markets" }] as const;
export type CotScope = typeof COT_SCOPES[number]["value"];
export function cotScope(value: unknown): CotScope { return value === "all" ? "all" : "major"; }

const rootAlias = (input: string) => ROOTS[input === "VIX" ? "VX" : input]?.code ?? null;
/** The CME currency futures by their currency's ISO code, as a reader of FX types them: JPY is 6J, the yen. */
const CURRENCY_FUTURES: Readonly<Record<string, string>> = {
  EUR: "6E=F", JPY: "6J=F", GBP: "6B=F", CAD: "6C=F", AUD: "6A=F", CHF: "6S=F", MXN: "6M=F",
};
const currencyFuture = (input: string) => {
  const symbol = CURRENCY_FUTURES[input];
  return symbol ? Object.entries(PRICE_OVERLAYS).find(([, row]) => row.priceSymbol === symbol)?.[0] ?? null : null;
};
const marketCode = (input: string) => /^[0-9A-Z]{5}[0-9A-Z+]$/.test(input) ? input : null;
/**
 * The FUT board row a typed argument names, by code, symbol or commodity name
 * as FUT reads them (CC, CC=F, cocoa), or a verified root named the same way
 * (bitcoin, VIX, SOFR, fed funds).
 */
function typedMarket(value: string): { board: FuturesContract } | { root: string } | null {
  const board = futuresBoardContract(value) ?? futuresContractByName(value);
  if (board) return { board };
  const root = bestNameMatch(Object.keys(ROOTS), (key) => [ROOTS[key]!.name], value);
  return root ? { root } : null;
}
/**
 * A CFTC code, root or commodity name typed as an argument or stored in a
 * pane: every alias, crypto included, every FUT board root the CFTC reports,
 * the names FUT finds them by (cocoa, coffee, sugar, gold, crude), and a
 * currency's ISO code for its CME future (JPY, CHF, EUR). A typed
 * root is always the future, so ZM here is soybean meal, never Zoom. A CFTC
 * code is tried after the names, as one could be spelled with six letters
 * (COFFEE, COPPER).
 */
export function cotContractCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ice = iceMarket(value);
  if (ice) return ice.code;
  const input = value.trim().toUpperCase().replace(/=F$/, "");
  const alias = rootAlias(input) ?? currencyFuture(input);
  if (alias) return alias;
  const market = typedMarket(value);
  if (market && "root" in market) return ROOTS[market.root]!.code;
  if (market) return boardMarketCode(market.board);
  const proxy = proxyMarket(value);
  const proxied = proxy ? futuresContractByCode(proxy.root) : null;
  return (proxied ? boardMarketCode(proxied) : null) ?? marketCode(input);
}
/**
 * Markets the CFTC does not report, opened as the one traders price and hedge
 * them by: jet fuel (kerosene) as NY Harbor ULSD, heating oil (HO), which
 * airlines' fuel hedges and analysts follow it with. Opened this way, the
 * pane's title and the report say which market stands in.
 */
const PROXY_MARKETS: ReadonlyArray<{ names: readonly string[]; root: string; subject: string }> = [
  { names: ["jet fuel", "jet fuels", "kerosene", "kerosine", "jet kerosene", "aviation fuel", "avtur"], root: "HO", subject: "jet fuel" },
];
function proxyMarket(value: string) {
  const typed = value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return PROXY_MARKETS.find((proxy) => proxy.names.includes(typed)) ?? null;
}
/** What a typed name opens in place of a market the CFTC does not report ("jet fuel" opens HO), or null. */
export function cotProxyFor(value: unknown): { subject: string; root: string } | null {
  if (typeof value !== "string" || typedMarket(value) || rootAlias(value.trim().toUpperCase())) return null;
  const proxy = proxyMarket(value);
  return proxy ? { subject: proxy.subject, root: proxy.root } : null;
}
/** The line a report opened through a proxy says: "Jet fuel has no CFTC market: heating oil (NY Harbor ULSD, HO) is the usual proxy." */
export function cotProxyNote(proxy: { subject: string; root: string }): string {
  const subject = `${proxy.subject[0]!.toUpperCase()}${proxy.subject.slice(1)}`;
  return `${subject} has no CFTC market: heating oil (NY Harbor ULSD, ${proxy.root}) is the usual proxy. Its price: gloom quote ${proxy.root}=F; `
    + "US jet fuel stocks (EIA, weekly): gloom fn G CAP:doe:jet";
}
/** The markets the unknown-market hint names, by the code and the word a newcomer knows them by. */
const SUGGESTED_MARKETS: ReadonlyArray<readonly [string, string]> = [
  ["ES", "S&P 500"], ["CL", "crude oil"], ["NG", "natural gas"], ["GC", "gold"], ["HG", "copper"],
  ["ZC", "corn"], ["CC", "cocoa"], ["KC", "coffee"], ["SB", "sugar"], ["ZN", "10-year note"], ["JPY", "yen"],
];
/**
 * What a market `cotContractCode` does not know is told: a FUT board row the
 * CFTC does not report says so; anything else gets codes and names that work,
 * softs and metals among them, and a CFTC code.
 */
export function cotUnknownMarketMessage(value: unknown): string {
  const market = typeof value === "string" ? typedMarket(value) : null;
  if (market && "board" in market) return `${market.board.code} (${market.board.name}) is not reported in COT.`;
  const known = SUGGESTED_MARKETS.map(([code, name]) => `${code} ${name}`).join(", ");
  return `Unknown market "${String(value)}". Try a code or name such as ${known}, Brent, gasoil, or a market code such as ${ROOTS.GC!.code} or ICE00B.`;
}
/**
 * The code for the ticker under the cursor, when COT is opened without an
 * argument. The crypto aliases are also US ticker symbols (Grayscale's mini
 * trusts are BTC and ETH, MetLife is MET), so a bare one is the equity's and
 * never claims the market: only a futures symbol (BTC=F) or a coin pair
 * (BTC-USD) does. A FUT board root claims it the same way: as its futures
 * symbol (NG=F) or a code no security uses (ZW), never a bare code a security
 * keeps (ZM is Zoom).
 */
export function cotContractCodeForTicker(ticker: unknown): string | null {
  if (typeof ticker !== "string") return null;
  const coin = cryptoPairCoin(ticker);
  if (coin) return COIN_PAIR_ROOTS.has(coin) ? ROOTS[coin]!.code : null;
  const input = ticker.trim().toUpperCase().replace(/=F$/, "");
  if (ROOTS[input]?.crypto && !isFuturesSymbol(ticker)) return null;
  const board = futuresBoardContractForTicker(ticker);
  return rootAlias(input) ?? (board ? boardMarketCode(board) : null) ?? marketCode(input);
}
/**
 * The CFTC's published release schedule (cftc.gov, Commitments of Traders,
 * Release Schedule, read 2026-11-01): 3:30 p.m. Eastern on the Friday after
 * the Tuesday the positions are as of, or the day a federal holiday moved that
 * Friday's release to. Years it has not published, and 2027 with its move to
 * two releases a week, are left out rather than guessed.
 */
const COT_SCHEDULED_YEARS: ReadonlySet<number> = new Set([2026]);
const COT_DELAYED_RELEASES: Readonly<Record<string, string>> = {
  "2026-01-02": "2026-01-05", "2026-06-19": "2026-06-22", "2026-07-03": "2026-07-06",
  "2026-11-13": "2026-11-16", "2026-11-27": "2026-11-30", "2026-12-25": "2026-12-28",
};
const DAY_MS = 86_400_000;
/**
 * When the CFTC released the report of positions as of `reportDate`, an ISO
 * instant, by its schedule (`COT_SCHEDULED_YEARS`). Null for a date that is
 * no Tuesday or a release outside the schedule, which an export then says was
 * not published.
 */
export function cotReleaseTime(reportDate: string | null | undefined): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(reportDate ?? "");
  if (!match) return null;
  const tuesday = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (new Date(tuesday).getUTCDay() !== 2) return null;
  const friday = new Date(tuesday + 3 * DAY_MS).toISOString().slice(0, 10);
  const day = COT_DELAYED_RELEASES[friday] ?? friday;
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  if (!COT_SCHEDULED_YEARS.has(year)) return null;
  return new Date(zonedWallClockToUtcMs("America/New_York", year, month, date, 15, 30, 0)).toISOString();
}

/** The futures root a CFTC code belongs to, for titles readers recognize: a verified alias, else its FUT board root. */
export function cotRoot(code: string): string | null {
  return ICE_MARKETS.find((market) => market.code === code)?.root
    ?? Object.entries(ROOTS).find(([, row]) => row.code === code)?.[0]
    ?? FUTURES_CONTRACTS.find((contract) => boardMarketCode(contract) === code)?.code
    ?? null;
}
export function cotPriceMapping(code: string) { return ICE_MARKETS.find((market) => market.code === code) ?? Object.values(ROOTS).find((row) => row.code === code) ?? PRICE_OVERLAYS[code] ?? null; }
export function cotClass(family: CotFamily, value: unknown): CotClass {
  return COT_CLASSES[family].find((row) => row.value === value)?.value ?? COT_CLASSES[family][0]!.value;
}
/**
 * CFTC names every market "COMMODITY - EXCHANGE" ("JAPANESE YEN - CHICAGO
 * MERCANTILE EXCHANGE"). The exchange repeats down the board; the market is
 * the part a reader scans for, as the CFTC spells it (`cotMarketTitle` for the pane).
 */
export function cotMarketName(name: string): string {
  const cut = name.lastIndexOf(" - ");
  return cut > 0 ? name.slice(0, cut).trim() : name.trim();
}
/** Plain words among the capitals of the CFTC's market names. What is no such word (UST, WTI, ULSD, a power hub's code) stays as it is. */
const PLAIN_MARKET_WORDS = new Set(`AFRICAN AUSTRALIAN AVERAGE BITCOIN BOND BRAZILIAN BRENT BRITISH BUTTER CANADIAN CASH CATTLE CHEESE CLASS COCOA
COFFEE COMMODITY COPPER CORN COTTON CRUDE DAY DOLLAR DRY ETHER EURO FED FEEDER FINANCIAL FRANC FUNDS FUTURES GAS GASOLINE GOLD HARBOR HENRY HOGS
HUB INDEX JAPANESE JUICE LAST LEAN LIGHT LIVE LUMBER MEAL MEXICAN MICRO MILK MINI NANO NASDAQ NAT NIKKEI NO NOTE OIL ORANGE PALLADIUM PESO PHYSICAL
PLATINUM POUND RAND RATE REAL RICE ROUGH RUSSELL SETTLED SHORT SILVER SOLANA SOYBEAN SOYBEANS STEEL STOCK SUGAR SWEET SWISS TERM ULTRA WHEAT YEN`.split(/\s+/));

/** A market's name for the pane: "BRITISH POUND" is "British Pound", "UST 10Y NOTE" "UST 10Y Note". */
export function cotMarketTitle(name: string): string {
  // The CFTC writes "COPPER- #1".
  return cotMarketName(name).replace(/- (?=#)/, " ").replace(/[A-Z]{2,}/g, (word) => PLAIN_MARKET_WORDS.has(word) ? `${word[0]}${word.slice(1).toLowerCase()}` : word);
}
/** Units the CFTC spells in capitals that read as plain words: "100 TROY OUNCES" is "100 troy ounces". */
const PLAIN_UNITS = /^[\d,.]+ (?:TROY OUNCES|BUSHELS|BARRELS|POUNDS|GALLONS|METRIC TONS|SHORT TONS|TONS|BOARD FEET)$/;
/**
 * What one contract is, from the CFTC's contract units: "1 contract = 100
 * troy ounces" for "(CONTRACTS OF 100 TROY OUNCES)". Anything else keeps the
 * CFTC's spelling ("$50 X S&P 500 INDEX", "JPY 12,500,000", "2,500 MMBtu").
 * Null where the report states none.
 */
export function cotContractUnitText(units: string | null | undefined): string | null {
  const text = (units ?? "").replace(/^\((.*)\)$/s, "$1").replace(/^contracts of\s+/i, "").replace(/\s+/g, " ").trim();
  return text ? `1 contract = ${PLAIN_UNITS.test(text) ? text.toLowerCase() : text}` : null;
}
export function cotInteger(value: number | null, signed = false): string {
  return value == null ? MISSING_VALUE : `${signed && value > 0 ? "+" : ""}${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

/**
 * The front price's unit as a quote of the future writes it after the price:
 * `USD/gal` for heating oil ($4.6218/gal), `USD` for gold, from the
 * contract's unit ("USD / gallon"). Null where the unit names no currency
 * (index points, Treasury points) or is unknown: the price reads bare.
 */
export function cotFrontPriceUnit(code: string, contractUnit: string | null | undefined): string | null {
  const currency = contractUnit ? unitCurrencyToken(contractUnit.split("/")[0] ?? "") : null;
  if (!currency) return null;
  const root = cotRoot(code) ?? undefined;
  return `${currency}${futuresPricePer({ root, spec: { unit: contractUnit } } as Parameters<typeof futuresPricePer>[0], currency)}`;
}

/** Legend values stay exact: a compact 7.8K hides the futures price and -100K the net position. */
export function cotLegendValue(value: number, series: Pick<ResolvedSeries, "id"> & Partial<Pick<ResolvedSeries, "unit">>): string {
  if (series.id !== "price") return cotInteger(value, true);
  // Drop the float32 tail of provider bars without rounding away a 1/128 Treasury tick.
  const price = cleanFloat32Price(value);
  // In its currency and per its quantity, as a quote of the future reads: $4.6218/gal.
  const [currency, per] = [series.unit?.split("/")[0]?.trim(), series.unit?.includes("/") ? `/${series.unit.split("/")[1]}` : ""];
  return currency ? `${formatMarketPriceWithCurrency(price, currency, { assetCategory: "FUT" })}${per}` : formatPriceObservation(price);
}

/**
 * A holiday moves a report date a day or two (2025-11-10 then 2025-11-18), so
 * consecutive weekly reports can sit eight or nine days apart. Only a gap that
 * leaves room for a whole missing week is one.
 */
const COT_MISSING_WEEK_MS = 11 * 86_400_000;

/** Add explicit gaps so absent weeks are not silently joined across a release gap. */
export function cotNetPoints(history: readonly CotHistoryPoint[], traderClass: CotClass) {
  const points: Array<{ date: Date; observedAt: Date; value: number | null }> = [];
  let previous: number | null = null;
  for (const row of history) {
    const time = Date.parse(row.reportDate);
    if (previous != null && time - previous >= COT_MISSING_WEEK_MS) {
      const date = new Date(previous + 7 * 86_400_000);
      points.push({ date, observedAt: date, value: null });
    }
    const date = new Date(time);
    points.push({ date, observedAt: date, value: row.positions.find((position) => position.id === traderClass)?.net ?? null });
    previous = time;
  }
  return points;
}
/** `priceUnit` is the front price's (cotFrontPriceUnit), which its legend value is written in. */
export function cotChartSeries(data: CotContractPayload, traderClass: CotClass, price: readonly PricePoint[], colors: { positive: string; borderFocused: string },
  priceUnit: string | null = null): ResolvedSeries[] {
  const series: ResolvedSeries[] = [{
    ...staticSeries(cotNetPoints(data.history, traderClass), { id: "net", label: `${COT_CLASSES[data.reportFamily].find((row) => row.value === traderClass)?.label ?? traderClass} net`, color: colors.borderFocused, calendarSpaced: true }),
    panelId: "net", unit: "contracts", unitGroup: "positions",
  }];
  // Net positioning is the subject, so it leads the legend and the strip; the front price follows.
  if (price.length) series.push({
    ...staticSeries(price.map((row) => ({ date: row.date, observedAt: row.date, value: row.close })), { id: "price", label: "Front price", color: colors.positive, calendarSpaced: true }),
    panelId: "price", unit: priceUnit ?? "", unitGroup: "price",
  });
  return series;
}
