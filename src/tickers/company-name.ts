import type { InstrumentSearchResult } from "../types/instrument";

/**
 * Company names as venues spell them, compared and shortened for sentences.
 * One company's listings carry its name with different legal forms and share
 * wording ("Microsoft Corporation Common Stock", "Coca-Cola Company CDR"), so
 * they are compared by the words that say whose they are.
 */

// Letters that do not decompose into a plain one and an accent: Sabancı is Sabanci as venues and search spell it.
const UNDECOMPOSED_LETTERS: Readonly<Record<string, string>> = {
  "ı": "i", "ø": "o", "Ø": "O", "ß": "ss", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L",
};

/**
 * A name's letters without their accents, as search folds them: "Türk Hava
 * Yolları" is "Turk Hava Yollari", "BİM Mağazalar" "BIM Magazalar".
 */
export function foldNameLetters(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[ıøØßæÆœŒđĐłŁ]/g, (letter) => UNDECOMPOSED_LETTERS[letter] ?? letter);
}

// Words that differ between one company's listings: legal forms, and how a depositary receipt is named.
const NAME_NOISE = new Set([
  "co", "company", "corp", "corporation", "inc", "incorporated", "ltd", "limited", "llc", "lp", "plc", "sa", "ag", "nv", "se",
  "spa", "ab", "as", "asa", "oyj", "bv", "gmbh", "kgaa", "bhd", "berhad", "pcl", "the", "adr", "ads", "cedear", "cedears",
  "sponsored", "unsponsored", "cdr", "cdi", "aktiengesellschaft", "aktiebolag",
  // A Japanese company's legal form, spelled out or short: Nippon Yusen Kabushiki Kaisha is Nippon Yusen K.K.
  "kabushiki", "kaisha", "kk",
  // A Turkish one: Türk Hava Yolları Anonim Ortaklığı is Türk Hava Yolları A.O., Türkiye Garanti Bankası A.Ş. and T.A.Ş.
  "anonim", "sirketi", "ortakligi",
]);
// Turkish legal forms short enough to open another company's name (AO Smith, AO World): a legal form only as its last word.
// So is a partnership limited by shares (Hermès International SCA), whatever a venue spells out.
const LAST_WORD_NOISE = new Set(["ao", "tas", "sca"]);
// A legal form a venue spells out in words that are no legal form alone: Hermès International Société en commandite par actions.
const SPELLED_SCA = /\bsociete en commandite par actions\b/g;
// Words a venue adds to the share it lists ("Microsoft Corporation Common Stock"), never part of whose it is.
const SHARE_NOISE = new Set(["common", "ordinary", "stock", "shares", "share"]);
// A venue's short form of a share class word, read as the word: "Volkswagen AG Pref. Share" in Zurich is its "Preferred Stock".
const SHARE_WORD_FORMS: Readonly<Record<string, string>> = { pref: "preferred", pfd: "preferred" };

/** A company's name for comparing its listings: "Kotobuki Spirits Co., Ltd." is "kotobuki spirits". */
export function companyKey(name: string): string {
  const words = foldNameLetters(name).toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(?:(?:american|global) )?depositary (?:shares?|receipts?)\b/g, " ")
    .replace(/\./g, "")
    .replace(SPELLED_SCA, "sca")
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => SHARE_WORD_FORMS[word] ?? word)
    .filter((word) => word && !NAME_NOISE.has(word));
  // The last word before any share wording, never a name's only one.
  let last = words.length - 1;
  while (last > 0 && SHARE_NOISE.has(words[last]!)) last--;
  if (last > 0 && LAST_WORD_NOISE.has(words[last]!)) words.splice(last, 1);
  return words.join(" ");
}

/**
 * The words `name` adds to `base`, in order, as `companyLines` compares them:
 * ["heavy", "ind"] for "MITSUBISHI HEAVY IND. LTD." on "Mitsubishi Corporation".
 */
export function addedCompanyWords(name: string | null | undefined, base: string | null | undefined): string[] {
  const own = companyWords(base);
  return companyKey(name ?? "").split(" ").filter((word) => word && !SHARE_NOISE.has(word) && !own.has(word));
}

function companyWords(name: string | null | undefined): Set<string> {
  return new Set(companyKey(name ?? "").split(" ").filter((word) => word && !SHARE_NOISE.has(word)));
}

/**
 * Whether two names are one company's, however each venue spells it: one
 * name's words are all in the other's, so "SPDR S&P 500 ETF Trust" is State
 * Street's, "Coca-Cola Company CDR" Coca-Cola's, and "CAR Group" not Avis
 * Budget Group. An empty name matches none.
 */
export function sameCompany(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = companyWords(left);
  const b = companyWords(right);
  if (a.size === 0 || b.size === 0) return false;
  const [fewer, more] = a.size <= b.size ? [a, b] : [b, a];
  return [...fewer].every((word) => more.has(word));
}

// A legal form's spellings under one name: Corp is Corporation, Inc. is Incorporated, Co. is Company.
const LEGAL_FORM_NAMES: Readonly<Record<string, string>> = {
  corp: "corporation", corporation: "corporation", inc: "incorporated", incorporated: "incorporated", co: "company",
  company: "company", ltd: "limited", limited: "limited", llc: "llc", lp: "lp", plc: "plc", sa: "sa", ag: "ag",
  aktiengesellschaft: "ag", nv: "nv", se: "se",
};

/**
 * The legal form a company's name ends with, before any share wording, one
 * name for each of its spellings: "corporation" for "Blue Owl Capital Corp"
 * and "Blue Owl Capital Corporation", "incorporated" for "Blue Owl Capital
 * Inc.". Null for a name that ends without one, or is nothing else.
 */
export function legalForm(name: string | null | undefined): string | null {
  const words = foldNameLetters(name ?? "").toLowerCase().replace(/\./g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let last = words.length - 1;
  while (last > 0 && SHARE_NOISE.has(words[last]!)) last--;
  return last > 0 ? LEGAL_FORM_NAMES[words[last]!] ?? null : null;
}

/**
 * Which names are another company than the one a name typed with its legal
 * form means, among `names` (the lines search found): the typed name under
 * another legal form, once a line bears it under the typed one. "Blue Owl
 * Capital Corporation" is Blue Owl Capital Corp (OBDC), so Blue Owl Capital
 * Inc. (OWL) is another company, though one company's venues spell its
 * legal form many ways and the names are alike without it. Typed without a
 * legal form, or with one no line bears, no name is.
 */
export function otherLegalFormCompany(
  typed: string,
  names: readonly (string | null | undefined)[],
): (name: string | null | undefined) => boolean {
  const form = legalForm(typed);
  const key = companyKey(typed);
  const borne = !!form && !!key && names.some((name) => legalForm(name) === form && companyKey(name ?? "") === key);
  return (name) => {
    if (!borne) return false;
    const own = legalForm(name);
    return !!own && own !== form && companyKey(name ?? "") === key;
  };
}

/**
 * Whether two names are one company's name however each venue writes the legal
 * form and the share wording: "Deutsche Post AG" and "Deutsche Post" are, "DHL
 * Express" and "DHL" are not (`sameCompany` would read them as one, since one
 * name's words are all in the other's). For a name the data service gives a
 * company besides its own (a former name, a trade name), which a line is told
 * by only when it is exactly that name. An empty name matches none.
 */
export function sameCompanyName(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = companyKey(left ?? "");
  return a !== "" && a === companyKey(right ?? "");
}

// Words that tell one class of a company's shares from another ("Berkshire Hathaway Inc. Class B"), never its business.
const SHARE_CLASS_WORD = /^(?:class|series|[a-z]|\d+)$/;

/** Whether two names differ only in how they name a class of shares, so they are one company's whatever the venue. */
function sameBusinessWords(left: Set<string>, right: Set<string>): boolean {
  const differ = [...left].filter((word) => !right.has(word)).concat([...right].filter((word) => !left.has(word)));
  return differ.every((word) => SHARE_CLASS_WORD.test(word));
}

/** A company line as `companyLines` weighs it. */
export interface CompanyLineFacts {
  name: string | null | undefined;
  /** The line's canonical venue. */
  exchange: string;
  /** A depositary receipt, whose name says whose shares it holds rather than whose it is. */
  receipt: boolean;
  /** The service marks it as its company's home line (`homeListing`). */
  home: boolean;
}

/**
 * The lines among `lines` that are `lead`'s company's own (`sameCompany`),
 * less those under a name that adds words for another business, though one
 * name's words are all in the other's: Siemens Energy AG and Siemens
 * Healthineers AG are not Siemens AG, nor Sony Financial Group Sony Group. A
 * name is another business's where a venue lists a line under it beside a
 * line under the lead's own name (both on XETRA, both in Tokyo), or where it
 * and a line under the lead's name are each marked as a home line, since a
 * company has one (Siemens Ltd. on NSE beside Siemens AG on XETRA). Receipts
 * are named for the shares they hold, so they never tell two businesses
 * apart, and nor do words that name a class of shares (Class B). A name with
 * more words on no shared venue stays the company's (Deutsche Lufthansa AG on
 * XETRA for LUFTHANSA on Budapest). `lead` is always one of them.
 */
export function companyLines<T>(lead: T, lines: readonly T[], facts: (line: T) => CompanyLineFacts): T[] {
  const own = facts(lead);
  const ownWords = companyWords(own.name);
  const ownName = (line: CompanyLineFacts) => sameBusinessWords(companyWords(line.name), ownWords);
  const candidates = lines.filter((line) => line === lead || sameCompany(own.name, facts(line).name));
  const read = candidates.map((line) => ({ line, facts: facts(line), words: companyWords(facts(line).name) }));
  const ownShares = read.filter((entry) => !entry.facts.receipt && ownName(entry.facts));
  const ownVenues = new Set(ownShares.map((entry) => entry.facts.exchange).filter(Boolean));
  const ownHome = ownShares.some((entry) => entry.facts.home);
  // A name another business goes by, once one of its share lines gives it away: all its lines are that business's.
  const others = read.filter((entry) => !entry.facts.receipt && !ownName(entry.facts)
    && ((!!entry.facts.exchange && ownVenues.has(entry.facts.exchange)) || (entry.facts.home && ownHome)));
  const otherBusiness = (words: Set<string>) => others.some((other) => sameBusinessWords(other.words, words));
  return read.filter((entry) => entry.line === lead || ownName(entry.facts) || !otherBusiness(entry.words)).map((entry) => entry.line);
}

/**
 * How many words a listing's name has beyond a company name typed for it,
 * which it must have every word of: 0 for the same name however each spells
 * its legal form ("Whirlpool Corp" for "Whirlpool Corporation"), 2 for
 * "Whirlpool of India Ltd.". Null when it lacks a word, or nothing was typed.
 */
export function companyNameExtraWords(typed: string, name: string | null | undefined): number | null {
  const wanted = companyWords(typed);
  const words = companyWords(name);
  if (wanted.size === 0 || ![...wanted].every((word) => words.has(word))) return null;
  return words.size - wanted.size;
}

/**
 * Whether a typed word is a short form of a name's word, as a list writes
 * one: its first letter and the rest in order, at least three letters
 * (`intl` for international, `hldgs` for holdings, `grp` for group).
 */
function abbreviates(short: string, word: string): boolean {
  if (short.length < 3 || short.length >= word.length || short[0] !== word[0] || !/^\p{L}+$/u.test(short)) return false;
  let at = 0;
  for (const char of word) {
    if (char === short[at]) at += 1;
    if (at === short.length) return true;
  }
  return false;
}

/**
 * `companyNameExtraWords` for a name typed with short forms, as a list or a
 * spreadsheet writes it ("philip morris intl" for Philip Morris
 * International Inc.): each typed word is one of the name's, or a short form
 * of another of its words (`abbreviates`). `extra` counts the name's words
 * left unmatched, `abbreviated` the typed words read as short forms, so an
 * exact name ranks before one only a short form reaches. Null when a typed
 * word is in the name neither way, or nothing was typed.
 */
export function companyNameMatch(typed: string, name: string | null | undefined): { extra: number; abbreviated: number } | null {
  const wanted = companyWords(typed);
  const words = companyWords(name);
  if (wanted.size === 0) return null;
  const matched = new Set<string>();
  let abbreviated = 0;
  for (const word of wanted) {
    if (words.has(word)) {
      matched.add(word);
      continue;
    }
    const long = [...words].find((candidate) => !matched.has(candidate) && !wanted.has(candidate) && abbreviates(word, candidate));
    if (!long) return null;
    matched.add(long);
    abbreviated += 1;
  }
  return { extra: words.size - matched.size, abbreviated };
}

// Words one fund's venues name it with or without: "iShares MSCI Japan Index Fund" in New York is "iShares MSCI Japan ETF" in Mexico.
const FUND_NOISE = new Set(["etf", "etfs", "fund", "funds", "index", "trust", "ucits"]);

function instrumentWords(name: string | null | undefined): Set<string> {
  return new Set([...companyWords(name)].filter((word) => !FUND_NOISE.has(word)));
}

/**
 * Whether two venues' names can be one instrument's: one company's
 * (`sameCompany`), or one fund's however a venue words it, with or without
 * "ETF", "Index Fund" or "Trust" ("Technology Select Sector SPDR Fund" in
 * Buenos Aires is State Street's ETF in New York). Two names that are not are
 * another company's or another fund's ("W.A.G Payment Solutions" is not the
 * iShares fund, nor "UBS MSCI India" iShares' India fund). An empty name
 * matches none.
 */
export function sameListedName(left: string | null | undefined, right: string | null | undefined): boolean {
  if (sameCompany(left, right)) return true;
  const a = instrumentWords(left);
  const b = instrumentWords(right);
  if (a.size === 0 || b.size === 0) return false;
  const [fewer, more] = a.size <= b.size ? [a, b] : [b, a];
  return [...fewer].every((word) => more.has(word));
}

/**
 * Whether a venue names its line a depositary receipt ("Toyota Motor
 * Corporation CEDEAR", "SS SPDR S&P 500 ETF Trust - CEDEAR"): a receipt of a
 * line elsewhere, whose short form of that line's name says little of whose it is.
 */
export function namesDepositaryReceipt(name: string | null | undefined): boolean {
  return /\b(?:cedears?|adrs?|ads|cdrs?|cdis?|depositary)\b/i.test(name ?? "");
}

/**
 * Items grouped by the company their names are (`same`, `sameCompany` unless
 * given), in the order each company first appears. Unnamed items are left out.
 */
export function groupByCompany<T>(
  items: readonly T[],
  nameOf: (item: T) => string | null | undefined,
  same: (left: string | null | undefined, right: string | null | undefined) => boolean = sameCompany,
): T[][] {
  const groups: T[][] = [];
  for (const item of items) {
    if (companyWords(nameOf(item)).size === 0) continue;
    const group = groups.find((members) => members.some((member) => same(nameOf(member), nameOf(item))));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups;
}

/**
 * A one-letter code a venue pads onto the end of a name after a run of
 * spaces: the `R` of "Americold Realty Trust Inc.   R". A longer word there
 * (`AG`, `ASA`) is the name's own.
 */
const STRAY_NAME_TAIL = /\s{2,}[A-Za-z0-9]$/;

/**
 * A listing's name as a venue's file writes it, without the stray fragment a
 * fixed-width file leaves after a run of spaces ("Americold Realty Trust
 * Inc.   R" on Hanover is "Americold Realty Trust Inc."), and with its spaces
 * single. A name that is only the fragment keeps it.
 */
export function cleanListingName(name: string): string {
  const trimmed = name.trim();
  const cut = trimmed.replace(STRAY_NAME_TAIL, "");
  return (cut || trimmed).replace(/\s+/g, " ");
}

/**
 * A company's name without its legal form, for sentences: "Avis Budget Group,
 * Inc." is "Avis Budget Group", and "Wells Fargo & Company" is "Wells Fargo",
 * never cut at its "&".
 */
export function shortCompanyName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const legal = (word: string) => {
    const plain = foldNameLetters(word).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    // "Public Limited Company" is a legal form too, though "Public" alone can be a name.
    return NAME_NOISE.has(plain) || LAST_WORD_NOISE.has(plain) || SHARE_NOISE.has(plain)
      || (plain === "public" && words.length > 2);
  };
  const joining = (word: string) => word === "&" || word.toLowerCase() === "and";
  while (words.length > 1 && (legal(words[words.length - 1]!) || joining(words[words.length - 1]!))) words.pop();
  if (words.length > 1 && words[0]!.toLowerCase() === "the") words.shift();
  return words.join(" ").replace(/[,;]+$/, "");
}

/** "CAR Group (ASX)": a listing named by its company without the legal form, for a sentence about the company. */
export function shortListingTitle(listing: { symbol: string; exchange: string; name: string | null }): string {
  const name = listing.name?.trim() ? shortCompanyName(listing.name) : listing.symbol;
  return listing.exchange ? `${name} (${listing.exchange})` : name;
}

/** Legal forms a list abbreviates, and short words that are words where short capitals would read as initials. */
const NAME_WORDS: Readonly<Record<string, string>> = {
  INC: "Inc", CORP: "Corp", CO: "Co", LTD: "Ltd", HLDG: "Hldg", HLDGS: "Hldgs", INTL: "Intl", GRP: "Grp", ST: "St",
  OLD: "Old", NEW: "New", AIR: "Air", OIL: "Oil", GAS: "Gas", FOX: "Fox", ONE: "One", TWO: "Two", NON: "Non", NET: "Net",
  PET: "Pet", BIO: "Bio", SUN: "Sun", SIX: "Six", RED: "Red", BOX: "Box", GAP: "Gap", ELI: "Eli", DOW: "Dow", LAB: "Lab",
  MID: "Mid", SON: "Son", GEN: "Gen", HUB: "Hub", OWL: "Owl", REX: "Rex", LA: "La", LAM: "Lam", JOE: "Joe", CAL: "Cal",
  MET: "Met", GRO: "Gro", BUY: "Buy", COM: "Com", SHS: "Shs",
};
/** Words a name keeps in lower case unless it opens with one. */
const NAME_MINOR_WORDS = new Set(["AND", "OF", "THE", "FOR", "DE", "DEL"]);
/** Spellings that title case gets wrong, for the largest names; any other name reads in plain title case. */
const NAME_BRANDS: Readonly<Record<string, string>> = {
  NVIDIA: "NVIDIA", JPMORGAN: "JPMorgan", UNITEDHEALTH: "UnitedHealth", ABBVIE: "AbbVie", EXXONMOBIL: "ExxonMobil",
  PEPSICO: "PepsiCo", BLACKROCK: "BlackRock", SERVICENOW: "ServiceNow", CROWDSTRIKE: "CrowdStrike", FEDEX: "FedEx",
  PAYPAL: "PayPal", EBAY: "eBay", DOORDASH: "DoorDash", DRAFTKINGS: "DraftKings", MONGODB: "MongoDB", HUBSPOT: "HubSpot",
  GODADDY: "GoDaddy", CARMAX: "CarMax", MARKETAXESS: "MarketAxess", AUTOZONE: "AutoZone", AUTONATION: "AutoNation",
  COSTAR: "CoStar", IDACORP: "IDACORP", AECOM: "AECOM", CBRE: "CBRE", MSCI: "MSCI",
};
/** Longer than three letters, yet still capitals: a legal form, a share structure or an index. */
const NAME_INITIALISMS = new Set(["REIT", "USA", "ADR", "ADS", "VIII"]);
const NAME_DOMAINS = new Set(["COM", "NET", "ORG", "IO", "AI"]);

/** One run of letters in a name written in capitals. */
function nameWord(word: string, opening: boolean, domain: boolean): string {
  if (!/\p{L}/u.test(word)) return word;
  if (domain && NAME_DOMAINS.has(word)) return word.toLowerCase();
  const brand = NAME_BRANDS[word];
  if (brand) return brand;
  if (NAME_MINOR_WORDS.has(word)) return opening ? `${word.charAt(0)}${word.slice(1).toLowerCase()}` : word.toLowerCase();
  const plain = NAME_WORDS[word];
  if (plain) return plain;
  // Initials and tickers read as capitals: up to three letters with no word of their own, or no vowel at all.
  if (word.length <= 3 || NAME_INITIALISMS.has(word) || !/[AEIOUY]/.test(word)) return word;
  if (/^MC[A-Z]{3}/.test(word)) return `Mc${word.charAt(2)}${word.slice(3).toLowerCase()}`;
  return `${word.charAt(0)}${word.slice(1).toLowerCase()}`;
}

/**
 * The name a company is introduced by beside its lines on other venues
 * ("Prudential plc trades on HKEX as 2378:HKEX", "HSBC Holdings plc also
 * lists 0005:HKEX"): the name its home line is listed under, which tells
 * Prudential plc from Prudential Financial, else its issuer's, cased. Without
 * the comma or the full stop a listing's name can carry beside its legal form:
 * "HSBC Holdings, plc." is HSBC Holdings plc.
 */
export function companyLinesName(listedName: string | null | undefined, issuerName: string): string {
  return (listedName?.trim() || companyNameCase(issuerName))
    .replace(/,\s*(?=(?:plc|inc|ltd|limited|corp|sa|ag|nv|se)\b)/i, " ")
    .replace(/\.$/, "");
}

/**
 * A company name a source writes in capitals (an ETF's holdings file: "APPLE INC", "MERCK & CO INC") as it is
 * normally written: "Apple Inc", "Merck & Co Inc". Legal forms and short words take their usual case, initials
 * inside a name stay capitals ("GE Aerospace", "AT&T", "L3Harris"). A name with any lower case letter is written
 * the way its source means it and comes back as it is.
 */
export function companyNameCase(name: string): string {
  // A brand that opens in lower case before capitals (aTYR, iROBOT) is still a name in capitals: aTyr, iRobot.
  const brand = /^\p{Ll}(?=\p{Lu}{2})/u;
  const capitals = name.split(/\s+/).map((word) => word.replace(brand, "")).join(" ");
  if (!/\p{Lu}/u.test(name) || capitals !== capitals.toUpperCase()) return name;
  let words = 0;
  return name.replace(/\S+/g, (token) => {
    const opening = words++ === 0;
    const lead = brand.exec(token)?.[0];
    if (lead) return `${lead}${token.charAt(1)}${token.slice(2).toLowerCase()}`;
    // A separator inside a word (Coca-Cola, AT&T, Amazon.com, McDonald's) cuts it into words of its own.
    return token.split(/([-/.&,'\u2019]+)/).map((part, index, parts) => {
      if (index % 2 === 1) return part;
      const before = parts[index - 1];
      if (part === "S" && before && /['\u2019]$/.test(before)) return "s";
      // Digits split a word too: Five9, L3Harris. A run of one or two letters beside a number is an initial.
      return part.split(/(\d+)/).map((run, at) => at % 2 === 1 ? run : nameWord(run, opening && index === 0 && at === 0, before === ".")).join("");
    }).join("");
  });
}

/** Letters and digits only, in capitals: "JP Morgan" and "JPMorgan" are JPMORGAN. */
export function runTogether(text: string): string {
  return foldNameLetters(text).toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Whether the service marked the row with the name as typed: the company it means by it. */
export function namedByService(typed: string, result: Pick<InstrumentSearchResult, "searchAliases">): boolean {
  const wanted = runTogether(typed);
  return !!wanted && Array.isArray(result.searchAliases)
    && result.searchAliases.some((alias) => typeof alias === "string" && runTogether(alias) === wanted);
}
