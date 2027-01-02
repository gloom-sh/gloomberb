import { listingSuffixExchange } from "../sources/listing-symbols";
import { kindFromListingSyntax } from "../tickers/instrument-kind";
import { macroReleaseTopic } from "../plugins/builtin/shared/macro-releases";
import { parsePublicTickerKey } from "../utils/exchanges";
import { commandWord } from "../utils/shell-word";
import { listingAbroadVenue } from "../utils/sec";
import { nimCommand } from "./bank-section";
import { treasuryBillLine, treasuryYieldLine, treasuryYieldTenor } from "./treasury-yields";
import { namedCurrencyPair } from "./currency-name-hint";
import { currencyPairCode, currencyPairSpelling, dollarPairListing } from "../utils/currency-pair";
import { isCryptoPairSymbol, isRoundTheClockCoin, runTogetherCoinPair } from "../utils/crypto-pair";
import { currencyCodeTyped } from "../utils/currency-names";
import { uncarriedIndexFor, uncarriedIndexLine } from "../tickers/index-roots";

/** What a listing is to a sub-minute ask: a US listing, which has a tape. */
type SubMinuteListing = "unknown" | "abroad" | "future" | "other";

function subMinuteListing(symbol: string): SubMinuteListing {
  if (listedAbroad(symbol)) return "abroad";
  const parsed = parsePublicTickerKey(symbol);
  const kind = kindFromListingSyntax(symbol, parsed.exchange);
  if (kind === "future") return "future";
  return kind || isPairWithoutTape(parsed.symbol) ? "other" : "unknown";
}

/**
 * A coin or a currency pair written without the venue that names it: BTC-USD and ETH/BTC, BTCUSDT as a
 * crypto venue writes it, EUR/USD and EUR-USD.
 */
function isPairWithoutTape(symbol: string): boolean {
  return isRoundTheClockCoin(symbol) || isCryptoPairSymbol(symbol) || runTogetherCoinPair(symbol) != null
    || currencyPairCode(symbol) != null || currencyPairSpelling(symbol) != null;
}

/** Where data finer than a minute is: nowhere as bars. */
export function subMinuteDataMessage(symbol = "<ticker>", listing: SubMinuteListing = subMinuteListing(symbol)): string {
  const none = "No second or tick bars";
  switch (listing) {
    case "abroad":
      return `${none}; 1-minute bars: fn GIP ${symbol}; trades exist for US listings only.`;
    case "future":
      return `${none}; 1-minute bars: fn G ${symbol} --range-preset 1D (history ${symbol} --range 1D has 5-minute bars). Trades and quotes cover US equities only.`;
    case "other":
      // BTCUSDT is no ticker here: its coin's bars are the dollar pair's.
      return `${none}; 1-minute bars: fn GIP ${runTogetherCoinPair(symbol) ?? symbol}. Trades and quotes cover US equities only.`;
    default:
      return `${none}; 1-minute bars: fn GIP ${symbol}; for a US listing, the latest session's trades: fn TAS ${symbol} (--from 10:30 --to 10:35), and quotes: fn QR ${symbol}.`;
  }
}

/**
 * Whether a listing trades abroad, by its key, its saved exchange or its listing suffix (RMS.AX is the
 * ASX): the SIP tape carries US listings only, so it has nothing for one, and its bare symbol can be another company there.
 */
export function listedAbroad(key: string, exchange?: string): boolean {
  if (key === "<ticker>") return false;
  const parsed = parsePublicTickerKey(key);
  const venue = parsed.exchange || exchange || listingSuffixExchange(parsed.symbol);
  return !!venue && listingAbroadVenue(`${parsed.symbol}:${venue}`) != null;
}

/** A bar size finer than a minute, as people type one: 1s, 30s, 5sec, 500ms, tick, ticks, tick-by-tick, seconds. */
export function isSubMinuteInterval(value: string): boolean {
  return /^(\d+(\.\d+)?\s*(ms|msecs?|millis(econds?)?|s|secs?|seconds?)|\d*\s*ticks?|tick[\s-]*by[\s-]*tick|seconds?|sub[\s-]*(minute|second)s?)$/i
    .test(value.trim());
}

/**
 * Munis: the funds, where their SEC yield and tax-equivalent yield are, and
 * the curve the terminal lacks. Each fund is a listing `quote` answers
 * (checked 2026-10-19).
 */
const MUNI_LINE = "Municipal bonds: no AAA muni curve (MMD and BVAL are licensed). Muni bond funds: MUB, VTEB, TFI (national), SUB (short-term), "
  + "CMF, VTEC (California), NYF, MUNY (New York). SEC yield, distribution yield, yield to worst and duration: gloom fn DVD <fund>, fn ETF <fund>, "
  + "fn DES <fund> or gloom fundamentals <fund>; tax-equivalent yield and muni/Treasury ratio: add --tax-rate 40.8, as in gloom fn DVD MUB --tax-rate 40.8 "
  + "(with --state-rate 13.3 --state CA for a single-state fund), and gloom fn DVD MUB VTEB SUB LQD --tax-rate 40.8 ranks several.";

/**
 * Data people look for under a name search cannot find: where the app has it,
 * or, while no source carries it, the nearest thing the app does have, with
 * the traded proxies either way. `search` and `catalog` answer a query that
 * names one with this line instead of pointing at each other. One entry per
 * subject; every proxy named is a listing `gloom quote` answers (checked
 * 2026-10-11: CO2:LSE is the physical EUA ETC, while a bare CO2 is a Brent
 * future; BDRY, SBLK, GNK and DSX on 2026-10-17), a function `fn` runs, or a
 * command that answers (`news "dry bulk"`).
 *
 * `tickers` are terms that are also a real ticker (BDI is Black Diamond Group):
 * a query that is only that word still gets the line, but `quote` adds it only
 * to the exchange question or the failure of the bare symbol, never to a quote.
 *
 * An entry with `words` matches on tokens, not only the whole query: a query
 * holding one of its terms, every other word a term or one of `words`
 * ("panamax rates", "bulk freight", "freight cost"). A word outside both keeps
 * it a different question ("freight forwarder stocks", "ocean freight
 * carriers"). An entry without `words` matches the whole query alone, since
 * its terms are words of company names too ("carbon", "second").
 */
const KNOWN_GAPS: ReadonlyArray<{
  terms: readonly string[];
  words?: readonly string[];
  tickers?: readonly string[];
  /** A price the terminal has none of: where a ticker goes, the query answers this line rather than a company's name holding its words. */
  unquoted?: boolean;
  message: string;
}> = [
  {
    terms: ["EUA", "EUAs", "EU ETS", "EU allowance", "EU allowances", "EU carbon", "carbon", "carbon allowance", "carbon allowances",
      "carbon price", "carbon prices", "carbon credits", "emission allowances", "emissions allowances"],
    message: "EU carbon (EUA): the auction price is in EPWR, chart CAP:carbon:eua. Traded proxies: CO2:LSE, KRBN.",
  },
  {
    terms: ["EU gas storage", "European gas storage", "Europe gas storage", "EU gas inventories", "European gas inventories",
      "AGSI", "AGSI+", "GIE AGSI", "gas storage Europe"],
    message: "European gas storage: EPWR GAS, or EPWR GAS DE for one country; chart CAP:gas-storage:eu. US storage is NGS.",
  },
  {
    // The Hong Kong Association of Banks licenses its HIBOR fixings for non-commercial use only; HKMA's own bill yields stand in.
    terms: ["HIBOR", "HKD HIBOR", "HIBOR fixing", "HIBOR fixings", "HIBOR rate", "HIBOR rates", "Hong Kong Interbank Offered Rate",
      "Hong Kong interbank rate", "Hong Kong interbank rates"],
    message: "HIBOR is not licensed for redistribution. For HKD short rates, BTMM's Hong Kong tab shows HKMA's Exchange Fund Bill yields: fn BTMM --tab hk.",
  },
  {
    terms: ["LIBOR", "USD LIBOR", "LIBOR rate", "LIBOR rates", "London Interbank Offered Rate"],
    message: "LIBOR is no longer published: USD LIBOR ended in June 2023 and SOFR replaced it. SOFR is in BTMM: fn BTMM.",
  },
  {
    terms: ["tick", "ticks", "tick data", "tick bars", "tick by tick", "second", "seconds", "second bars", "1s", "1 second",
      "1 second bars", "sub-minute", "sub minute bars", "subsecond"],
    message: subMinuteDataMessage(),
  },
  {
    terms: ["Baltic", "Baltic Dry", "Baltic Dry Index", "Baltic Exchange", "Baltic index", "Baltic indices", "BDI", "BDIY", "freight",
      "freight rate", "freight rates", "freight index", "freight futures", "freight forward", "freight forwards", "freight forward agreement",
      "freight forward agreements", "FFA", "FFAs", "capesize", "panamax", "supramax", "handysize", "kamsarmax", "newcastlemax",
      "charter rate", "charter rates", "dry bulk", "dry bulk rates", "dry bulk freight", "shipping rate", "shipping rates", "shipping cost",
      "shipping costs", "time charter", "TCE"],
    words: ["rate", "rates", "cost", "costs", "price", "prices", "index", "indices", "indexes", "level", "levels", "chart", "charts",
      "history", "historical", "data", "spot", "today", "current", "latest", "daily", "weekly", "market", "markets", "bulk", "dry",
      "bulker", "bulkers", "vessel", "vessels", "ship", "ships", "route", "routes", "earnings", "equivalent", "futures", "the", "of", "for"],
    tickers: ["BDI"],
    message: "Baltic indices (BDI, Capesize, Panamax, Supramax) and freight forwards (FFA) are not covered. Traded proxies: BDRY (freight futures ETF), "
      + "SBLK, GNK, DSX (dry-bulk shipowners); chokepoint transits: fn CHOKE; news \"dry bulk\".",
  },
  {
    // Live iron ore futures (SGX, DCE, CME) are licensed; the IMF's monthly world price is the one the terminal has.
    // "iron ore" typed for a quote was Kumba Iron Ore's stock, which its own name still finds.
    terms: ["iron ore", "iron ore price", "iron ore prices", "iron ore futures", "iron ore 62", "62% Fe", "iron ore 62% Fe",
      "iron ore fines", "SGX iron ore", "DCE iron ore", "iron ore spot"],
    words: ["price", "prices", "futures", "future", "spot", "62", "fe", "cfr", "china", "fines", "monthly", "chart", "today",
      "current", "latest", "live", "quote", "the", "of"],
    unquoted: true,
    message: "Iron ore: no live price (SGX, DCE and CME iron ore futures are licensed). The IMF's monthly world price: gloom fred PIORECRUSDM. "
      + "Producers: VALE, RIO, BHP, KIO:JSE (Kumba Iron Ore).",
  },
  {
    // Urea, DAP and potash futures (CME, MIAX) are licensed and no fertiliser price series is carried; `catalog
    // fertiliser` read as PSD's crop balances, and `catalog urea` found nothing.
    terms: ["fertiliser", "fertilisers", "fertilizer", "fertilizers", "urea", "DAP", "diammonium phosphate", "potash"],
    words: ["price", "prices", "futures", "future", "spot", "index", "chart", "today", "current", "latest", "granular", "nola",
      "the", "of"],
    message: "Fertiliser (urea, DAP, potash): no price series yet. Producers: NTR, CF, MOS, YAR.OL (Yara); news: gloom news fertilizer.",
  },
  {
    // What the terminal has for munis, and what it does not: the AAA curve every muni ratio quotes is licensed.
    terms: ["muni", "munis", "municipal", "municipals", "municipal bond", "municipal bonds", "muni bond", "muni bonds", "muni fund", "muni funds",
      "muni ETF", "muni ETFs", "municipal bond fund", "municipal bond funds", "muni yield", "muni yields", "tax-exempt", "tax exempt",
      "tax-exempt bond", "tax-exempt bonds", "tax-exempt yield", "tax-free bonds", "tax equivalent", "tax-equivalent yield", "taxable equivalent yield",
      "TEY", "muni curve", "AAA muni curve", "muni AAA curve", "MMD", "MMD curve", "BVAL", "muni/Treasury ratio", "muni Treasury ratio", "muni ratio"],
    message: MUNI_LINE,
  },
];

/**
 * A bank's deposits, uninsured share, CRE and net interest margin: no function is named for them (NIM
 * is one slip from NI, CRE the start of every credit function), the Bank section of `fundamentals` shows the first three and EQS screens on NIM (Pro).
 */
const BANK_FIGURES_TOPIC = {
  topic: "Bank deposits, uninsured share and CRE / capital",
  availability: "in the Bank section of gloom fundamentals <ticker>",
  phrases: ["nim", "nims", "net interest margin", "net interest margins", "deposits", "deposit growth", "deposit flows",
    "deposit outflows", "deposit base", "uninsured", "cre", "commercial real estate"],
  closestLabel: "net interest margin",
  closest: [["EQS", "NIM%, Pro: gloom fn EQS --metric kpiNimPercent"]],
} as const;

/**
 * How to export: a flag on every command, which `export LMT`, `catalog export` and `catalog csv` look for as a
 * command or a function. One example, writing a file.
 */
function exportLine(symbol = "LMT"): string {
  return `Export: add --csv or --json to any command to print its result as CSV or JSON, and --output <file> to write it to a file in UTF-8, e.g. gloom history ${
    commandWord(symbol)} --csv --output ${symbol.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.csv`;
}

const EXPORT_POINTER = {
  names: ["export", "exporting", "download", "csv", "json", "excel", "spreadsheet", "xlsx"],
  words: ["data", "to", "as", "a", "an", "the", "in", "into", "file", "files", "table", "tables", "result", "results", "output",
    "format", "save", "how", "can", "i", "my", "report", "reports", "command", "commands"],
  line: exportLine(),
  leads: true,
} as const;

/** Words that ask for a file rather than an answer, anywhere in a longer question. */
const FILE_WORDS = new Set(["csv", "json", "excel", "spreadsheet", "spreadsheets", "xlsx", "download"]);
/** The verb asks for one where it leads the question or follows the asking ("how do i export"); "China's export growth" is trade. */
const EXPORT_VERBS = new Set(["export", "exporting"]);
const ASKING_WORDS = new Set(["how", "do", "can", "could", "i", "to", "please", "want", "would", "like", "help", "me"]);

/**
 * Whether a question asks for its answer as a file, among whatever else it says ("export my oil, gold and Asian
 * index view to a spreadsheet with each row's timestamp"), which the export pointer, read as the whole query, misses.
 */
export function asksForExport(question: string): boolean {
  const asked = words(question);
  if (asked.some((word) => FILE_WORDS.has(word))) return true;
  const verb = asked.findIndex((word) => EXPORT_VERBS.has(word));
  return verb >= 0 && asked.slice(0, verb).every((word) => ASKING_WORDS.has(word));
}

/**
 * How a question that asks for a file gets one without AI, `command` (one the catalog found for it) the example:
 * the flag every command takes, and a list of one's own, whose every row is dated.
 */
export function exportIntentLine(command?: string | null): string {
  const example = command?.trim() ? `${command.trim()} --csv --output view.csv` : "gloom history LMT --csv --output lmt.csv";
  return `To export: add --csv or --json to any command and --output <file> to write it, e.g. ${example}; `
    + "a watchlist of your own, each row with its as_of: gloom watchlist show <name> --csv --output view.csv";
}

/**
 * Bloomberg's spreadsheet formulas (BDP, BDH, BDS), Excel and Sheets: the Google Sheets functions take the same
 * tickers and fields. Listed before the export line, so "excel" alone is this one and "export to excel" that one.
 */
const SHEETS_POINTER = {
  names: ["bdh", "bdp", "bds", "excel", "sheets", "gsheets", "google sheets"],
  words: ["formula", "formulas", "function", "functions", "add", "in", "addin", "plugin", "bloomberg", "google", "for", "with",
    "data", "how", "to", "use", "can", "i", "a", "an", "the", "my", "spreadsheet", "spreadsheets", "workbook", "workbooks"],
  line: "Spreadsheets: =GLOOM and =GLOOMH in Google Sheets take the tickers and fields of Bloomberg's BDP and BDH (Pro): "
    + "gloom.sh/docs/google-sheets. For Excel, add --csv to any command.",
  leads: true,
} as const;

/** "bank", "bank figures": beside the functions a bank's name finds (CBR), where its figures are. */
const BANK_FIGURES_POINTER = {
  names: ["bank", "banks", "banking"],
  words: ["figures", "figure", "data", "metrics", "holding", "company", "companies", "section", "kpi", "kpis", "ratios",
    "fundamentals", "stats", "statistics", "balance", "sheet"],
  line: "Bank figures (deposits, uninsured share, CRE / capital, lead bank): gloom fundamentals <ticker>, Bank section. "
    + "Net interest margin (Pro): gloom fn EQS --metric kpiNimPercent",
};

/**
 * Topics a query asks the terminal about that no function covers, with the nearest functions that do part of it.
 * A query naming one (as a phrase, so "us defense budget 2027" does too) is answered with the pointer instead of
 * the loose matches its words would find: "budget" is OSA's hedge budget, not a defense one. One line per topic:
 * its name, the words that ask for it, and the function codes closest to it with what each gives. Drop a topic
 * once a function covers it.
 */
const TOPIC_POINTERS: ReadonlyArray<{
  topic: string;
  /** What is true of it, when "not in Gloom yet" is not: no source carries it. */
  availability?: string;
  phrases: readonly string[];
  /** Words that ask for the topic only as the whole query: "utilization" alone, but "capacity utilization" is another thing. */
  whole?: readonly string[];
  /** What `closest` is called in the line, when the functions are not merely near it. */
  closestLabel?: string;
  closest: ReadonlyArray<readonly [code: string, gives: string]>;
}> = [
  BANK_FIGURES_TOPIC,
  {
    // CRPR's agency ratings are licensed by the agencies; the tape's grade of each bond is the nearest public read.
    topic: "Agency credit ratings and rating history",
    availability: "not carried (the agencies license them)",
    phrases: ["crpr", "agency rating", "agency ratings", "credit rating history", "credit ratings history", "rating agency",
      "rating agencies", "moody's rating", "moodys rating", "fitch rating"],
    closest: [["TRACE", "each bond's grade, investment grade or high yield: gloom fn TRACE <ticker>"], ["CRD", "spreads by rating"]],
  },
  {
    topic: "defense budget",
    phrases: ["defense budget", "defence budget", "defense spending", "defence spending", "dod", "department of defense",
      "military budget", "military spending", "pentagon budget", "pentagon spending"],
    closest: [["AWARDS", "government contract awards by company"], ["THEM", "defense and aerospace theme: fn THEM defense"]],
  },
  {
    // SI's own limitations say the same, so a search for a borrow fee does not read SI as a source of one.
    topic: "borrow fee, utilization and locate",
    availability: "not available (no securities-lending data)",
    phrases: ["borrow fee", "borrow fees", "borrow rate", "borrow rates", "borrow cost", "borrow costs", "cost to borrow", "short borrow",
      "stock borrow", "borrow availability", "borrow utilization", "borrow utilisation", "shares to borrow", "hard to borrow",
      "easy to borrow", "securities lending", "stock loan", "stock lending", "locate fee", "short locate"],
    whole: ["borrow", "borrowing", "utilization", "utilisation", "locate", "locates", "htb", "lendable shares"],
    closest: [["SI", "FINRA short interest and days to cover"], ["SIW", "crowded shorts across your names"], ["SIV", "daily short volume"]],
  },
  {
    // FUT and CTM list COMEX metals (HG copper, ALI aluminium), never the London or Shanghai contracts: a query naming those
    // venues is told so, not pointed at FUT. The IMF's monthly world prices stand in for LME's (`fred PCOPPUSDM`).
    topic: "LME and Shanghai (SHFE) metals futures",
    availability: "not covered (FUT and CTM list COMEX contracts only). Monthly world prices in USD/t: gloom fred PCOPPUSDM, gloom fred PALUMUSDM",
    phrases: ["lme", "london metal exchange", "london metals exchange", "shfe", "shanghai futures exchange", "shanghai futures",
      "shanghai copper", "shanghai aluminium", "shanghai aluminum", "shanghai zinc", "shanghai nickel", "shanghai tin", "shanghai lead",
      "shanghai rebar", "shanghai steel", "shanghai metals"],
    closestLabel: "COMEX curves",
    closest: [["CTM", "gloom fn CTM HG for copper, gloom fn CTM ALI for aluminium"]],
  },
  {
    // Jet fuel (kerosene) has one price, the US Gulf Coast's daily spot series; no futures on it are carried.
    // Heating oil, NY Harbor ULSD, is what airlines hedge it with and analysts read it by; the weekly US stocks
    // are a catalog series (checked 2026-10-29: quote HO=F, fn COT HO and fn G CAP:doe:jet all answer).
    topic: "Jet fuel (kerosene)",
    availability: "a spot price only, the US Gulf Coast's, daily in USD/gallon: gloom fred DJFUELUSGULF. "
      + "Heating oil (NY Harbor ULSD), the usual hedge, trades as a future: gloom quote HO=F. "
      + "US jet fuel stocks (EIA, weekly): gloom fn G CAP:doe:jet",
    phrases: ["jet fuel", "jet fuels", "kerosene", "kerosine", "jet kerosene", "aviation fuel", "aviation fuels", "avtur"],
    closestLabel: "positioning",
    closest: [["COT", "heating oil, the usual jet fuel proxy: gloom fn COT HO"]],
  },
  {
    // "exchange reserves" alone reads as crypto's; "foreign exchange reserves" is a central bank's, so only whole.
    topic: "Crypto exchange reserves and exchange flows",
    availability: "not covered (no source for coins held on exchanges)",
    phrases: ["crypto exchange reserves", "bitcoin exchange reserves", "btc exchange reserves", "eth exchange reserves",
      "ethereum exchange reserves", "exchange inflows", "exchange outflows", "exchange netflow", "exchange netflows", "exchange net flows",
      "coins on exchanges", "bitcoin on exchanges", "btc on exchanges"],
    whole: ["exchange reserves", "exchange reserve", "exchange balances", "exchange balance", "exchange flows"],
    closest: [["CRYP", "DeFi TVL by protocol and chain: gloom fn CRYP --list defi; stablecoin supply: --list stablecoin"]],
  },
];

/** The words of a text, lower case: `DoD-budget` and `dod budget` read alike. */
function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Whether `phrase` is a run of consecutive words in `query`. */
function containsWords(query: readonly string[], phrase: readonly string[]): boolean {
  for (let at = 0; at + phrase.length <= query.length; at += 1) {
    if (phrase.every((word, index) => query[at + index] === word)) return true;
  }
  return false;
}

function findTopicPointer(query: string): (typeof TOPIC_POINTERS)[number] | null {
  const asked = words(query);
  const key = lookupKey(query);
  return TOPIC_POINTERS.find(({ phrases, whole }) => phrases.some((phrase) => containsWords(asked, words(phrase)))
    || whole?.some((word) => lookupKey(word) === key)) ?? null;
}

/** The pointer for a query that asks about a topic no function covers, with the function codes it names. */
export function topicPointer(query: string): { message: string; codes: string[] } | null {
  const pointer = findTopicPointer(query);
  if (!pointer) return null;
  const closest = pointer.closest.map(([code, gives]) => `${code} (${gives})`).join(", ");
  return {
    message: `${pointer.topic}: ${pointer.availability ?? "not in Gloom yet"}; ${pointer.closestLabel ?? "closest"}: ${closest}`,
    codes: pointer.closest.map(([code]) => code),
  };
}

/**
 * The app's text size, a command of its own and no function: `catalog font`, `catalog text size` and `catalog
 * accessibility` read "No functions match". Ahead of a function a word finds loosely ("size" a fund's). "zoom" alone
 * is appCommandPointer's: in `search` it is Zoom Communications.
 */
const FONT_SIZE_WORDS: ReadonlySet<string> = new Set(["size", "sizes", "text", "type", "larger", "bigger", "smaller", "increase",
  "decrease", "in", "out", "change", "set", "setting", "settings", "make", "app", "scale", "readable", "readability"]);
const FONT_SIZE_POINTER = {
  names: ["font", "fonts", "fontsize", "accessibility", "accessible", "a11y", "text size", "type size",
    "larger text", "bigger text", "smaller text", "large text", "big text", "small text"],
  words: [...FONT_SIZE_WORDS],
  line: "Font size: in the app (gloom), run FONT+ for larger text or FONT- for smaller from the command bar (Ctrl+P), "
    + "one pixel a step from 10 to 20 px; colorblind themes: gloom config themes",
  leads: true as const,
};

/**
 * Settings, reports and a function's view people look for by a word its name does not hold: the line `search`
 * and `catalog` print beside whatever else the query finds. A query asks for one when every word is a word of that
 * command and one of them names it: "light theme", "dark", "colour-blind", but not "ai theme" (THEM's basket) or
 * "dark pool"; "drip", "dividend income", but not "income statement" or "net income"; "tether", "depeg",
 * "usdc peg", but not "peg ratio". A command with `qualifiers` also needs one of them once the query says more than
 * its name: "fx forward rate", but not "forward rate".
 */
const COMMAND_POINTERS: ReadonlyArray<{
  names: readonly string[];
  words: readonly string[];
  qualifiers?: readonly string[];
  line: string;
  leads?: true;
}> = [
  BANK_FIGURES_POINTER,
  SHEETS_POINTER,
  EXPORT_POINTER,
  {
    // A port's ships, not PORT's portfolio: "port" names both, and "port throughput" found Portfolio alone.
    names: ["port", "ports", "seaport", "seaports", "harbor", "harbors", "harbour", "harbours", "throughput", "shipping"],
    words: ["call", "calls", "volume", "volumes", "traffic", "activity", "congestion", "cargo", "container", "containers",
      "tanker", "tankers", "vessel", "vessels", "ship", "ships", "arrivals", "imports", "exports", "tonnes", "tons",
      "weekly", "data", "by", "country", "freight", "trade", "busiest", "world"],
    line: "Port calls, tanker and container calls and cargo tonnes by port, with the change on the week before: gloom fn MAP ports "
      + "(one country's: --query China); chokepoint transits: gloom fn CHOKE",
    leads: true,
  },
  {
    names: ["theme", "themes", "light", "dark", "colorblind", "colourblind", "blind"],
    words: ["mode", "color", "colour", "colors", "colours", "high", "contrast", "change", "switch", "set", "setting", "settings"],
    line: "Themes: gloom config themes",
  },
  FONT_SIZE_POINTER,
  {
    names: ["drip", "drips", "reinvest", "reinvested", "reinvesting", "reinvestment", "income"],
    words: ["dividend", "dividends", "portfolio", "my", "annual", "yearly", "passive", "projection", "project", "projected",
      "plan", "planner", "calculator", "forecast", "yield", "growth"],
    line: "Portfolio income, yield and DRIP projection: gloom portfolio show <name> --drip",
  },
  {
    names: ["tether", "usdt", "usdc", "depeg", "depegs", "depegged", "depegging", "peg", "pegs", "pegged", "stablecoin", "stablecoins"],
    words: ["stable", "coin", "coins", "off", "check", "monitor", "watch", "scare", "risk", "dollar", "usd", "status", "price", "prices", "low"],
    line: "Stablecoins against their peg, off peg in bp, 24h low and high: gloom fn CRYP --list stablecoin",
  },
  {
    // A currency forward, not a forward rate on a yield curve, forward guidance, a forward P/E or the forward
    // inflation series: a query that says more than "forward" has to name FX. A hedge or a carry alone is the
    // forward's too (a hedge fund or a carry cost is not).
    names: ["forward", "forwards", "fwd", "fwds", "hedge", "hedging", "carry"],
    words: ["rate", "rates", "implied", "cost", "costs", "premium", "interest", "1w", "2w", "30d", "1m", "3m",
      "6m", "1y"],
    qualifiers: ["fx", "currency", "currencies", "point", "points", "pips", "cip", "covered", "parity", "outright", "trade",
      "usd", "mxn", "eur", "gbp", "zar", "try", "usdmxn", "eurusd", "gbpusd", "eurmxn", "usdzar", "usdtry", "peso", "dollar", "euro",
      "sterling", "rand", "lira"],
    line: "FX forwards implied by both currencies' short rates (covered interest parity), with forward points, the hedge cost and, for an amount, the carry and who earns it: gloom fx 5000000 USD/MXN --forward 30d",
  },
  {
    // A fund that hedges its currency beside one that does not is the hedged view; FXC's crosses are not one, and a
    // single stock has no hedged series. Each fund named is one `quote` answers (2026-11-09).
    names: ["hedged", "unhedged"],
    words: ["yen", "jpy", "currency", "fx", "japan", "japanese", "nikkei", "topix", "etf", "etfs", "fund", "funds", "return", "returns",
      "vs", "versus", "and", "or", "against", "view", "equity", "equities", "stocks", "performance", "compare", "comparison", "chart"],
    line: "Hedged against unhedged: gloom fn CMP DXJ HEWJ EWJ --total-return true (DXJ and HEWJ hedge the yen, EWJ does not); "
      + "add --currency <your currency> for each fund's return in it, EWJ then carrying the yen's move and DXJ and HEWJ only the dollar's.",
    leads: true,
  },
  {
    names: ["defi", "tvl", "tvls", "total value locked", "on-chain", "onchain", "aave", "lido", "eigenlayer", "morpho"],
    words: ["protocol", "protocols", "chain", "chains", "crypto", "data", "top", "by", "history",
      "change", "ranking", "rankings", "dashboard", "lending", "staking"],
    line: "DeFi TVL, top protocols and chains with 7D and 30D change: gloom fn CRYP --list defi (by chain: --by chain)",
  },
  {
    // A morning on the German and European markets: `catalog dax` found no function. The index quotes, beside WEI, GC
    // and CMP, which the same words find by their keywords. Each symbol is one `quote` answers (2026-11-13).
    names: ["dax", "xetra", "stoxx", "eurostoxx", "germany", "german", "european"],
    words: ["index", "indices", "indexes", "euro", "50", "600", "europe", "equity", "equities", "stock", "stocks", "market", "markets",
      "quote", "quotes", "level", "levels", "close", "today", "yesterday", "morning", "dax", "xetra", "stoxx", "germany", "german"],
    line: "European index quotes: gloom quote ^GDAXI ^STOXX50E ^STOXX ^FTSE ^FCHI (DAX, EURO STOXX 50, STOXX Europe 600, FTSE 100, CAC 40); "
      + "the world board: gloom fn WEI; the Bund curve: gloom fn GC bund; the DAX beside its members: gloom fn CMP ^GDAXI SIE:XETRA VOW3:XETRA",
  },
  {
    // Ahead of DIST, which "difficulty" finds by its description; the four series are listed after it.
    names: ["hashrate", "hash rate", "hashprice", "hash price", "difficulty", "retarget", "mining", "miner", "miners"],
    words: ["bitcoin", "btc", "network", "crypto", "stock", "stocks", "equities", "listed", "next",
      "estimate", "adjustment", "chart", "history"],
    line: "Bitcoin network: gloom fn G hashrate, difficulty or hashprice; listed miners: gloom fn THEM crypto",
    leads: true,
  },
];

/** The command for a query that names a setting ("light theme"), a portfolio report ("drip"), a currency ("yen") or a perpetual ("btc perp"), else null. */
export function commandPointer(query: string): string | null {
  return findCommandPointer(query)?.line ?? currencyPointer(query) ?? perpPointer(query);
}

const PERP_WORDS = new Set(["perp", "perps", "perpetual", "perpetuals"]);
/** Words a perpetual query says about the contract, not which coin: "btc perpetual funding rate on binance". */
const PERP_FILLER = new Set(["futures", "future", "contract", "contracts", "swap", "swaps", "funding", "rate", "rates", "open", "interest", "oi",
  "premium", "basis", "price", "prices", "on", "venue", "venues", "binance", "bybit", "okx", "hyperliquid", "usdt", "usdc", "usd", "crypto"]);

/** A perpetual that is no futures contract: a perpetual bond or preferred share has a coupon, not funding. */
const PERPETUAL_SECURITIES = new Set(["bond", "bonds", "preferred", "preferreds", "pref", "prefs", "preference", "note", "notes", "coco", "cocos", "at1",
  "debt", "capital", "annuity", "annuities", "subordinated", "hybrid", "hybrids"]);

/**
 * `fn PERP` for a query that asks for a perpetual contract: with the market it names, "btc perpetual" reads
 * `fn PERP BTC`; with none ("perpetual funding rates"), the board. A query that names several things besides, or a
 * perpetual bond or preferred, is left to search.
 */
function perpPointer(query: string): string | null {
  const asked = words(query);
  if (!asked.some((word) => PERP_WORDS.has(word)) || asked.some((word) => PERPETUAL_SECURITIES.has(word))) return null;
  const named = asked.filter((word) => !PERP_WORDS.has(word) && !PERP_FILLER.has(word));
  if (named.length > 1) return null;
  // A symbol reads in capitals; a name (bitcoin) as typed, which PERP reads as the market it stands for.
  const word = named[0];
  const market = word && word.length <= 5 ? word.toUpperCase() : word;
  const title = market && `${market[0]!.toUpperCase()}${market.slice(1)}`;
  return market ? `${title} perpetuals by venue, with funding, open interest and premium: gloom fn PERP ${market}`
    : "Perpetual markets by venue, with funding, open interest and premium: gloom fn PERP";
}

/**
 * `fx` for a query that is one currency, by its code (`jpy`, `CHF`) or its
 * name (`yen`, `swiss franc`): its rate and its pair. A code that is also an
 * English word counts only in capitals (`TRY`, not "try"). Null for the
 * dollar, which has no pair of its own, and for anything else.
 */
function currencyPointer(query: string): string | null {
  const code = currencyCodeTyped(query) ?? namedCurrencyPair(query)?.code;
  if (!code || code === "USD") return null;
  return `The ${code} rate: gloom fx ${code}; its pair's history: gloom history ${dollarPairListing(code)}`;
}

/**
 * Whether the query's command line answers it ahead of the functions its words find: "csv" is the flag, not
 * CDS, whose description happens to mention it.
 */
export function commandPointerLeads(query: string): boolean {
  return findCommandPointer(query)?.leads === true;
}

/**
 * A command of the app's command bar that no function or CLI command is: Send Feedback (FB) and
 * Connect an AI assistant (MCP).
 */
interface AppCommand {
  /** The codes the command bar opens it with; the first is the one shown. */
  codes: readonly string[];
  label: string;
  /** A catalog query names it with one of these words, and the rest of its words are among `words`. */
  names: ReadonlySet<string>;
  words: ReadonlySet<string>;
  /** What to do without the app, or where its steps are written down. */
  elsewhere: string;
  /** What the code does in the app, for one that acts at once rather than opening a view: `turns value flashing on or off`. */
  does?: string;
}

const APP_COMMANDS: readonly AppCommand[] = [
  {
    codes: ["FB", "FEEDBACK", "BUG"],
    label: "Send Feedback",
    names: new Set(["fb", "feedback", "bug", "bugs", "idea", "ideas"]),
    words: new Set(["send", "report", "file", "submit", "give", "suggest", "a", "an"]),
    elsewhere: "open an issue at https://github.com/gloom-sh/gloomberb/issues",
  },
  {
    codes: ["MCP"],
    label: "Connect an AI assistant (MCP)",
    names: new Set(["mcp"]),
    words: new Set(["connect", "setup", "set", "up", "add", "server", "client", "an", "a", "ai", "assistant", "agent",
      "claude", "code", "codex", "cursor", "to", "with", "gloom", "key", "for"]),
    elsewhere: "read its setup and the command for each client: gloom fn DOCS MCP",
  },
  {
    codes: ["VF"],
    label: "Toggle Value Flashing",
    names: new Set(["vf", "flashing"]),
    words: new Set(["value", "values", "flash", "toggle", "turn", "on", "off", "quote", "quotes"]),
    elsewhere: "set it from the shell: gloom config set valueFlashingEnabled false (or true)",
    does: "turns quote flashing on or off",
  },
];

/**
 * The command bar's commands that add a ticker to a list or take one off, which setup names ("Later:
 * Ctrl+P, then AP"): no function, so `catalog AP` listed APPS and CATL for its letters.
 */
const LIST_COMMANDS: Record<string, { name: string; shell: string }> = {
  AW: { name: "Add to Watchlist", shell: "watchlist add <watchlist> <ticker>" },
  AP: { name: "Add to Portfolio", shell: "portfolio add <portfolio> <ticker>" },
  RW: { name: "Remove from Watchlist", shell: "watchlist remove <watchlist> <ticker>" },
  RP: { name: "Remove from Portfolio", shell: "portfolio remove <portfolio> <ticker>" },
};

/**
 * The line `catalog` prints for a command of the app's command bar that is no function: `catalog FB`,
 * `catalog report bug` and `catalog MCP` name it, with where the command bar opens it; `catalog AP` the list commands (`LIST_COMMANDS`) with their shell form; `catalog zoom` the font size (FONT+, FONT-).
 */
export function appCommandPointer(query: string): string | null {
  const asked = words(query);
  // "zoom" is the font size in the catalog alone: `search zoom` is Zoom Communications, with no settings line.
  if (asked.includes("zoom") && asked.every((word) => word === "zoom" || FONT_SIZE_WORDS.has(word))) return FONT_SIZE_POINTER.line;
  const listCommand = asked.length === 1 ? LIST_COMMANDS[asked[0]!.toUpperCase()] : undefined;
  if (listCommand) {
    return `${listCommand.name}: in the app, run it from the command bar (Ctrl+P, then ${asked[0]!.toUpperCase()} <ticker>); from the shell, gloom ${listCommand.shell}.`;
  }
  const command = APP_COMMANDS.find(({ names, words: other }) => asked.some((word) => names.has(word))
    && asked.every((word) => names.has(word) || other.has(word)));
  return command
    ? `${command.label}: open the app (gloom) and run it from the command bar (Ctrl+P, ${command.codes[0]}), or ${command.elsewhere}`
    : null;
}

/**
 * Why `fn` or `shot` opens nothing for an app command's code (`fn MCP`): what it opens and where, in place of
 * the function codes it is a slip from. A list command (`fn AW AAPL`, `LIST_COMMANDS`) gives its shell form, on
 * the ticker typed. Null for any other name.
 */
export function appCommandStop(name: string, arg = ""): { message: string; details: string } | null {
  const code = name.trim().toUpperCase();
  const listCommand = LIST_COMMANDS[code];
  if (listCommand) {
    const ticker = arg.trim().split(/\s+/)[0];
    const shell = ticker ? listCommand.shell.replace("<ticker>", commandWord(ticker)) : listCommand.shell;
    return {
      message: `${code} (${listCommand.name}) is a command of the app's command bar; it is not a function the command line runs.`,
      details: [`From the shell: gloom ${shell}`, `In the app: run gloom, then Ctrl+P and ${code} <ticker>.`].join("\n"),
    };
  }
  const command = APP_COMMANDS.find(({ codes }) => codes.includes(code));
  if (!command) return null;
  return {
    message: `${code} ${command.does ?? `opens ${command.label}`} in the app; it is not a function the command line runs.`,
    details: [`${command.does ? "In the app" : "Open it"}: run gloom and type ${command.codes[0]} in the command bar (Ctrl+P).`,
      `${command.elsewhere.charAt(0).toUpperCase()}${command.elsewhere.slice(1)}`].join("\n"),
  };
}

/**
 * The line for a command word typed as `gloom export LMT`: exporting is a flag every command takes, not a
 * command, so the example runs on the symbol typed. Null for any other word.
 */
export function exportCommandPointer(token: string, args: readonly string[]): string | null {
  // "download" can also mean the app or an update. Check the whole request as the catalog does.
  if (token.toLowerCase() === "download") {
    return findCommandPointer([token, ...args].join(" ")) === EXPORT_POINTER ? EXPORT_POINTER.line : null;
  }
  if (findCommandPointer(token) !== EXPORT_POINTER) return null;
  const symbol = args.find((arg) => /^\^?[A-Z0-9][A-Z0-9.=-]{0,11}(?::[A-Z0-9]{1,8})?$/.test(arg) && /[A-Z]/.test(arg));
  return exportLine(symbol);
}

/** A name of several words ("on-chain") names the command when its words run together in the query. */
function findCommandPointer(query: string): (typeof COMMAND_POINTERS)[number] | null {
  const asked = words(query);
  if (asked.length === 0) return null;
  return COMMAND_POINTERS.find(({ names, words: other, qualifiers = [] }) => {
    const named = new Set(names.flatMap((name) => {
      const parts = words(name);
      return containsWords(asked, parts) ? parts : [];
    }));
    return named.size > 0
      && asked.every((word) => named.has(word) || other.includes(word) || qualifiers.includes(word))
      && (qualifiers.length === 0 || asked.every((word) => named.has(word)) || asked.some((word) => qualifiers.includes(word)));
  }) ?? null;
}

/**
 * The answer to `fn NIM JPM`, `fn DEPOSITS WFC`, `fn CRE ZION`: no function is named for a bank figure, the Bank
 * section of `fundamentals` has them, and NIM is in EQS. Null for a name that asks for anything else (`BANK` is
 * CBR's alias, so it never gets here).
 */
export function bankFigurePointer(name: string, arg: string): { message: string; details: string } | null {
  if (findTopicPointer(name) !== BANK_FIGURES_TOPIC && findCommandPointer(name) !== BANK_FIGURES_POINTER) return null;
  return bankFiguresAnswer(`${name} is not a function: a bank's figures are in the Bank section of fundamentals.`, arg);
}

/** The answer to `fn BANK JPM`: BANK opens CBR, the central banks' rates, which takes no ticker. */
export function bankWordPointer(name: string, arg: string | null | undefined): { message: string; details: string } | null {
  const ticker = arg?.trim() ?? "";
  if (!/^banks?$/i.test(name.trim()) || !/^[A-Za-z0-9.:^-]+$/.test(ticker)) return null;
  return bankFiguresAnswer(`${name.trim().toUpperCase()} opens central bank rates; a bank's own figures are in the Bank section of fundamentals.`, ticker);
}

function bankFiguresAnswer(message: string, arg: string): { message: string; details: string } {
  const symbol = /^[A-Za-z0-9.:^-]+$/.test(arg.trim()) ? arg.trim().toUpperCase() : "";
  return {
    message,
    details: [
      `Deposits, uninsured share, CRE / capital and the lead bank: gloom fundamentals ${symbol || "<ticker>"}`,
      `Net interest margin (Pro): ${symbol ? nimCommand(symbol) : "gloom fn EQS --metric kpiNimPercent"}`,
    ].join("\n"),
  };
}

/** Letters and digits only, lower case: `EU-ETS`, `eu ets` and `EUETS` are one lookup. */
function lookupKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The line for a symbol typed on its own that names a known subject as well as a ticker (BDI, the Baltic Dry Index
 * and Black Diamond Group), for the answer that has no quote to show it; null for any other symbol.
 */
export function knownGapForTicker(symbol: string): string | null {
  const key = lookupKey(symbol);
  return key ? KNOWN_GAPS.find((gap) => gap.tickers?.some((ticker) => lookupKey(ticker) === key))?.message ?? null : null;
}

/**
 * Whether a query names a known subject: as a whole ("Baltic Dry", "dry-bulk"), or, for an entry with `words`,
 * by a term among words that only qualify it ("panamax rates", "bulk freight").
 */
function namesKnownGap(gap: (typeof KNOWN_GAPS)[number], query: string): boolean {
  const key = lookupKey(query);
  if (gap.terms.some((term) => lookupKey(term) === key)) return true;
  if (!gap.words) return false;
  const asked = words(query);
  const named = new Set(gap.terms.flatMap((term) => {
    const parts = words(term);
    return containsWords(asked, parts) ? parts : [];
  }));
  return named.size > 0 && asked.every((word) => named.has(word) || gap.words!.includes(word));
}

/**
 * The line for a price the terminal has none of, typed where a ticker goes ("iron ore"), so it is never read as the
 * company whose name holds its words (Kumba Iron Ore), and for an index no source carries (TOPIX), which names the
 * funds that track it rather than reading as an outage; null for anything else.
 */
export function unquotedGapMessage(query: string): string | null {
  const index = uncarriedIndexFor(query);
  if (index) return uncarriedIndexLine(index);
  return KNOWN_GAPS.find((gap) => gap.unquoted && namesKnownGap(gap, query))?.message ?? null;
}

/**
 * The line for a query that names a known subject ("carbon allowances", "EUA", "panamax rates"), a Treasury yield
 * typed as a ticker (US10Y), a topic with no function ("defense budget"), or a macro release no series carries
 * ("ISM manufacturing", "GDPNow"), else null.
 */
export function knownGapMessage(query: string): string | null {
  const key = lookupKey(query);
  if (!key) return null;
  const tenor = treasuryYieldTenor(query);
  const index = uncarriedIndexFor(query);
  if (index) return uncarriedIndexLine(index);
  return KNOWN_GAPS.find((gap) => namesKnownGap(gap, query))?.message
    ?? (tenor ? treasuryBillLine(query, tenor) ?? treasuryYieldLine(tenor) : null)
    ?? topicPointer(query)?.message
    ?? macroReleaseTopic(query)?.line ?? null;
}
