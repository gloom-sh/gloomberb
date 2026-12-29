/**
 * The currency a Form 4 price is in, read from the notes it cites. The form
 * has no field for it: a foreign company's insiders write that a price is in
 * New Taiwan dollars, or was converted from Hong Kong ones.
 *
 * Once a note names another currency, only three things make the price US
 * dollars: a dollar amount equal to it, words that it was converted to or is
 * reported in dollars, or the trade's own price converted to it by
 * arithmetic. A rate the note says was used for the form is such words; one
 * it only mentions, or that applied on the day, is not.
 */

/** A Form 4 states its prices and values in US dollars unless its notes say otherwise. */
export const FORM4_CURRENCY = "USD";

/**
 * What settles a price's currency where a note names another than dollars:
 * - "usd-amount": the note gives the reported price in US dollars;
 * - "said-converted": it says the price was converted to US dollars, or is
 *   reported in them;
 * - "price-converted": the trade's price in the other currency, at the note's
 *   rate, or one the currency has traded at when it states none, is the
 *   reported price;
 * - "currency": none of these, so the currency named for the price stands;
 * - "unsettled": the note points both ways, or names a currency only for
 *   something else.
 * Null when a note names no other currency.
 */
type PriceEvidence = "usd-amount" | "said-converted" | "price-converted" | "currency" | "unsettled" | null;

/**
 * Every spelling of US dollars, to be written as the token USD, spaced from
 * a figure after it: US$1 and USD0.89 read as USD 1 and USD 0.89.
 */
const USD_TEXT = /\bU[.>]?\s*S\.?\s*(?:dollars?|\$|currency)|\bUSD(?![A-Za-z])(?:\s*\$)?|\b(?:United States|American) dollars?\b/gi;
/** Each currency's code and how a note names it, in any case. */
const CURRENCIES: Array<[code: string, names: RegExp]> = [
  ["TWD", /\b(?:New )?(?:Taiwan(?:ese)?|NT) dollars?\b/gi],
  ["JPY", /\b(?:Japan(?:ese)? )?yen\b/gi],
  ["CNY", /\b(?:Chin(?:a|ese) )?(?:yuan|renminbi)\b/gi],
  ["HKD", /\b(?:Hong Kong|HK) dollars?\b/gi],
  [
    "CAD",
    /\bCanadian (?:dollars?|currency|funds|(?=\$)|(?=(?:(?:average|closing|exchange|exercise|market|per share|purchase|sales?|selling|weighted) )*price\b))/gi,
  ],
  ["AUD", /\bAustralian (?:dollars?|currency|(?=\$))/gi],
  ["BRL", /\bBrazilian reals?\b|\b(?:Brazilian )?reais\b/gi],
  ["EUR", /\beuros?\b|\u20ac/gi],
  ["GBP", /\b(?:British )?pounds?(?: sterling)?\b|\u00a3/gi],
  ["CHF", /\bSwiss francs?\b/gi],
  ["INR", /\bIndian rupees?\b|\bRs\.?(?=\s?\d)|\u20b9/gi],
  ["KRW", /\b(?:(?:South )?Korean?|KR) won\b|(?<=\bin )won\b|(?<=^|[.:] )won(?=\.)|\u20a9/gi],
  ["ARS", /\bArgentin(?:e|ian) pesos?\b/gi],
  ["MXN", /\bMexican pesos?\b/gi],
  ["ZAR", /\bSouth African rands?\b|(?<=\bin )rands?\b|\brand(?=\s?\d)/gi],
  ["ILS", /\b(?:New )?(?:Israeli )?(?:new )?shekels?\b|\u20aa/gi],
  ["CLP", /\bChilean pesos?\b/gi],
  ["COP", /\bColombian pesos?\b/gi],
  ["SGD", /\bSingapore dollars?\b/gi],
  ["NZD", /\b(?:New Zealand|NZ) dollars?\b/gi],
  ["SEK", /\bSwedish kron(?:a|or)\b/gi],
  ["NOK", /\bNorwegian kron(?:e|er)\b/gi],
  ["DKK", /\bDanish kron(?:e|er)\b/gi],
];
/**
 * What a price in a unit no price is kept in reads as: a currency like any
 * other but for its name, so that the price is never taken for dollars. ISO
 * sets this code aside for tests.
 */
const UNREAD = "XTS";
const DOLLARS = String.raw`(?:[Dd]ollars?|DOLLARS?|[Cc]ents?|CENTS?)\b`;
const NUMBER_WORDS =
  "Zero One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve Thirteen Fourteen Fifteen Sixteen Seventeen Eighteen Nineteen Twenty Thirty Forty Fifty Sixty Seventy Eighty Ninety Hundred Thousand Million"
    .split(" ")
    .flatMap((word) => [word, word.toUpperCase()])
    .join("|");
/** Not "Ten Dollars", but "Ten Barbados Dollars". */
const COUNTRY_DOLLARS = String.raw`(?!(?:[A-Z]{3}|Whole|WHOLE|EVEN)\b|(?:(?:${NUMBER_WORDS})\s(?:and\s)?)+${DOLLARS})(?:(?:St\.|[A-Z][\w'\u2019]*)\s(?:and\s)?){1,3}${DOLLARS}`;
/** Hundredths of a currency, and the dollars or cents of a country not listed above: "in Trinidad and Tobago dollars". */
const UNREAD_NAMES = [
  /\b(?:(?:(?:British|Israeli) )?(?:[Pp]ence|PENCE|GBp|[Aa]gorot)|ZAc)(?![A-Za-z])|(?<=\d)p\b/g,
  /\b(?:(?:South|East) )?\w{3,}(?:ian|ean|can|ese) (?:dollars?|cents?)\b/gi,
  // Not "All dollar amounts are ..." at a sentence's start.
  new RegExp(String.raw`(?<=\b(?:[Ii]n|IN|with|using|for|an?) |[\d(] ?)${COUNTRY_DOLLARS}|(?<=[.:;] |^)${COUNTRY_DOLLARS}(?:(?=\.)|(?<=s)(?= price))`, "g"),
];
const FIGURE_CODES = new Set(["USD", ...CURRENCIES.map(([code]) => code)]);
/** The names with the code a note can put after one: 'New Israeli Shekels ("ILS")'. */
const NAMES = CURRENCIES.map(
  ([code, names]) => [code, new RegExp(String.raw`(?:${names.source})(?:\s*\(\s*["\u201c]?(?!USD)\w{3}["\u201d]?\s*\))?`, "gi")] as const,
);
/** "Zheng Yuan", "An-Yen Hu", "Yuan and Bliss", "Eric S. Yuan", "Dr. Rand": people, not a currency. */
const PEOPLE =
  /(?<=\b(?!(?:Japan|China|Chinese|Korea|Vietnam|African)\w*\b)([A-Z][a-z]+)[ -])(?:Yuan|Yen|Won|Rand|Dong)\b|\b(?<!\b(?:Japan(?:ese)?|Chin(?:a|ese)|[Ii]n)\s)(?:Yuan|Yen)(?= and [A-Z][a-z])|(?<=\b(?:[A-Z][a-z]+ [A-Z]|Mrs?|Ms|Dr)\. )(?:Yuan|Yen|Won|Rand|Dong)\b/g;
/** "Yuan 10.50", "Yen price": a currency, whatever is before it. */
const UNIT_AFTER = /^ (?:prices?|per|each|equivalent)\b/i;
/** Every code there is, but ALL and TOP, words in a Form 4, and XXX, a masked account. */
const ISO_CURRENCIES = new Set([UNREAD, ...Intl.supportedValuesOf("currency").filter((code) => !["ALL", "TOP", "XXX"].includes(code))]);
/** Codes in use that are not ISO's; GBX is pence. */
const OTHER_CODES: Record<string, string> = {
  NIS: "ILS",
  RMB: "CNY",
  CDN: "CAD",
  NTD: "TWD",
  GBX: UNREAD,
};
/** Words and names, "won the shares" and "the Rand Trust", but for a figure before them: "68,000 won", "25,000 dong". */
const UNITS: Record<string, string> = { won: "KRW", rand: "ZAR", dong: UNREAD };

/** What ends a number: no digit, decimals or thousands after it. */
const NUMBER_END = String.raw`(?!\d|\.\d|,\d{3}(?!\d))`;
const MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?`;
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?\b${NUMBER_END}`;
const YEAR = String.raw`(?:19|20)\d\d\b${NUMBER_END}`;
const PLACE = String.raw`\d\w*(?:[-\u2013]\w+)*(?:\s?\(\w+\))*${NUMBER_END}`;
const AND = String.raw`\s*(?:,\s*(?:and|or)|,|&|-|\u2013|and|or|to|through)\s*`;
const CURRENCY_NAMES = CURRENCIES.map(([, names]) => names.source).join("|");
/** Digits that are never an amount paid: dates, rules and sections, times, percentages, par values. */
const NOT_AMOUNTS = new RegExp(
  [
    // 2026-06-29, 6/29/2026, 6/29
    String.raw`(?<![\w.,$-])(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}([-/.])\d{1,2}\1\d{2,4}|\d{1,2}/\d{1,2})\b${NUMBER_END}`,
    // June 29 and 30, 2026; June 2026; 29 June 2026; in 2026
    String.raw`\b${MONTH}\s*(?:${DAY}(?:${AND}(?:${MONTH}\s*)?${DAY})*(?:,?\s*${YEAR})?|,?\s*${YEAR})`,
    String.raw`(?<![\w.,$])(?:${DAY}${AND})*${DAY}\s*${MONTH},?\s*${YEAR}`,
    String.raw`(?<=\b(?:in|the|during|since|fiscal|year)\s)${YEAR}`,
    // Rule 10b5-1(c), Sections 13(d) and 16, footnotes 2, 9 and 11; 16b-3, 401(k)
    String.raw`\b(?:(?:rule|section|item|column|form|schedule|table|note|footnote|paragraph|article|exhibit|series|class|number)s?|nos?\.)\s*#?${PLACE}(?:${AND}${PLACE})*`,
    String.raw`(?<![\w.,$])\d{1,3}(?:[a-z]{1,2}-?\d+(?:[-\u2013]\d+)*|\([a-z]\))(?:\(\w+\))*`,
    // 9:30 a.m., 4 pm, 10%
    String.raw`(?<![\w.,$])(?:\d{1,2}:\d\d(?::\d\d)?\b(?:\s*[ap]\.?m\b)?|\d{1,2}\s*[ap]\.?m\b|\d+(?:\.\d+)?\s*(?:%|per\s?cent\b))`,
    // $2.1 billion
    String.raw`(?:\b[A-Z]{1,3}\s?)?\$?\s?\d[\d,]*(?:\.\d+)?\s+(?:thousand|million|billion)\b`,
    // par value CHF 0.05, nominal value of 0.01 euros, shares of 10 pence each
    String.raw`\b(?:par|nominal)\s+value(?:\s+of)?\s*(?:(?:${CURRENCY_NAMES}|euros?|pounds?|[a-z]{1,3})\s*)?[$\u20ac\u00a3]?\s*\.?\d+(?:[.,]\d+)*(?:\s*(?:${CURRENCY_NAMES}|${CURRENCIES.map(([code]) => code).join("|")})\b)?`,
    String.raw`\bshares?\s+of\s+\d+(?:\.\d+)?\s?(?:pence|p|cents?)\b`,
  ].join("|"),
  "gi",
);
/** "In 2024 the reporting person bought at": a year alone tells of another time than the trade's. */
const YEAR_ALONE = new RegExp(String.raw`(?<=\b(?:in|during|since|fiscal|year)\s)${YEAR}`, "gi");
const SECURITIES = String.raw`(?:[Ss]hares?|SHARES?|[Ss]tock|AD[RS]s?|[Uu]nits?|[Oo]ptions?|[Ww]arrants?|[RP]SUs?|[Ss]ecurities)\b`;
/** A count of securities, "1,250 Class A ordinary shares", not a price "10.50 per share". */
const COUNT = String.raw`\d(?:,?\d)*(?:\.\d+)?\s+(?!A\s+(?:SHARE|UNIT)\b)(?:(?!(?:per|each|for|to|and|or|at|in|on|by|from|a|an|the|with|Per|Each|To|At|In|On|By|From|EACH|TO|OR|AT|IN|ON|BY|FROM|AN|WITH|[A-Z]{3})\b)[\w'\u2019-]+\s+){0,5}${SECURITIES}`;
const COUNTS = new RegExp(String.raw`(?<![\w.,$]|\b[A-Z]{3}\s?\$?\s?)${COUNT}`, "g");

/** "CAD 0.55" and "CAD $0.55", not "COP 2,000 shares", "the COP 2014 Omnibus Plan" or "KMF 2020 LLC". */
const FIGURE_AFTER = new RegExp(String.raw`^\s?(?:\$\s?\.?\d|(?!${COUNT}|(?:19|20)\d\d\s(?:[A-Z][a-z]|LLC|L\.?P))\.?\d)`);
/** "COP common stock", "500 COP shares", "COP's dividend". */
const COMPANY_AFTER = new RegExp(String.raw`^['\u2019]s\b|^\s+(?:(?:[Cc]lass\s+\w+|[Cc]ommon|[Oo]rdinary|[Pp]referred|[Rr]estricted)\s+)*${SECURITIES}`);
/** "Shares in COP", "an interest in the RMB": of a company, not a currency. */
const HELD_IN = /\b(?:shares?|stock|interests?|positions?|ownership|holdings?|investments?|stakes?|securities|units?|options?)\s+in\s+(?:the\s+)?$/i;
/** "A GBX price of 245", but "the closing GBX price was $55.20" is Greenbrier's. */
const PENCE_PRICE_AFTER = /^\s+prices?\b(?!(?:[^.;]|\.(?=\d))*\$)/i;
/** What shows that a company's ticker is the currency: COP is ConocoPhillips' too, and GBX Greenbrier's. */
const TICKERS: Record<string, RegExp> = {
  COP: /\bColombia|\bUSD\b|\brate\b/i,
  [UNREAD]: /\bLondon\b|\bpence\b|\bsterling\b|\bGBP\b|\bUSD\b|\brate\b/i,
};
const MONEY_WORDS = /\b(?:pric|amount|value|proceeds|currenc|denominat|convert|conversion|translat|exchange\s+rate|quoted|paid)/i;
/** "Denominated in", "currency is", "price:", "converted from USD to", right before a code. */
const CURRENCY_BEFORE =
  /\b(?:in|(?:sold|bought|purchased|acquired|disposed\s+of|paid|settled)\s+(?:for|using|with)|currency(?:\s+(?:is|was))?|(?:prices?|amounts?)(?:\s+(?:(?!(?:for|of|by)\b)\w+\s+){0,5}?(?:is|are|was|were))?)\s*:?\s*$/i;
const CONVERSION_BEFORE =
  /\b(?:(?:converted|translated|conversion|rate)\s+(?:\w+\s+){0,4}?(?:from|to|into|of|between)|USD\s+(?:to|into|per|for\s+each|and))\s+(?:the\s+)?$/i;
const CURRENCY_AFTER = /^\s+(?:(?:to|into|per|and)\s+(?:the\s+)?USD\b|(?:(?:exchange|conversion)\s+rate|currency|equivalent)\b)/i;
/** Capitals after a currency that begin no name, beside a trade's own words: "CLP Pesos", "Settled In HKD Through A Broker". */
const NO_NAME = /^(?:pesos?|euros?|pounds?|francs?|rupees?|shekels?|reais|through|before|after|under|with|net|plus|less|rounded|only)$/i;
/**
 * "Set forth in the SVC Award", "the Rand Family Trust": a name's first word,
 * unlike in "CAD Dollars" and, where one note's end runs into the next's
 * start, "Price in HKD Held by a trust".
 */
function startsName(sentence: string, after: string): boolean {
  const [, next] = /^\s+([A-Z][a-z]+)/.exec(after) ?? [];
  return !!next && !TRADE_WORDS.has(next.toLowerCase()) && !NO_NAME.test(next) && !(MONEY_WORDS.test(sentence) && CURRENCY_BEFORE.test(sentence));
}
/** The words of a sentence so far; "local currency price (HKD)" names it as "price HKD" does. */
const lastSentence = (before: string) =>
  before
    .split(/[.;](?!\d)/)
    .at(-1)!
    .replace(/\(\s*["\u201c]?$/, " ");

/**
 * Whether a three-letter code in a note is a currency: beside a figure, in a
 * pair, or in words that say so. COP is ConocoPhillips' ticker as well as
 * Colombia's peso, and GBX is Greenbrier's as well as pence: "sold for COP"
 * can be the company.
 */
function isCurrency(code: string, before: string, after: string): boolean {
  if (FIGURE_AFTER.test(after)) return true;
  if (COMPANY_AFTER.test(after)) return false;
  if (/(?:\d|\bone)\s?$/i.test(before)) return true;
  const pair = /^\s?\/\s?([A-Z]{3})\b/.exec(after) ?? /\b([A-Z]{3})\s?\/\s?$/.exec(before);
  if (pair) return ISO_CURRENCIES.has(pair[1]!);
  const sentence = lastSentence(before);
  // "CAD." and "Represents CAD." say no more than the currency.
  if (/^\s*(?:represents?\s*)?$/i.test(sentence) && /^\s*(?:[.;]|$)/.test(after)) return true;
  const money = TICKERS[code];
  const company = money && !money.test(before + after);
  if (
    startsName(sentence, after) ||
    (HELD_IN.test(sentence) &&
      !MONEY_WORDS.test(sentence) &&
      // "Sold the shares in CNY" is how it was paid for.
      (company || !(money || FIGURE_CODES.has(code)) || /\bthe\s*$/i.test(sentence)))
  )
    return false;
  return (
    // A fund's "(Non-Cdn) GP LP" is no currency.
    ((money || FIGURE_CODES.has(code)) && !company && !/-$/.test(before)) ||
    (CURRENCY_BEFORE.test(sentence) &&
      // "Sold at $10.50 for COP" is ConocoPhillips.
      !(company && /\bfor\s*$/i.test(sentence))) ||
    // "Converted into COP" can also be a merger's.
    (CONVERSION_BEFORE.test(sentence) && /\bUSD\b|\b(?:price|amount|exchange\s+rate)/i.test(sentence + after.split(/[.;](?!\d)/)[0])) ||
    CURRENCY_AFTER.test(after) ||
    (code === UNREAD && PENCE_PRICE_AFTER.test(after))
  );
}

/** What "denominated in" can name that is no currency: securities, cash, plain dollars. */
const NO_CURRENCY = String.raw`(?!(?:(?:an?|the|fixed|whole)\s+)*(?:USD|dollars?)\b|(?:(?!(?:per|for|at|to|and|by)\b)[\w'\u2019-]+\s+){0,6}?(?:shares?|stock|units?|common|options?|warrants?|AD[RS]s?|securities|cash)\b)`;
/**
 * A denomination that is not dollars, and that nothing in the note names.
 * "Reported in Column 4" and "expressed in the table" name places.
 */
const UNFAMILIAR = new RegExp(
  [
    String.raw`\b(?:local|foreign|domestic)\s+currenc(?:y|ies)\b`,
    String.raw`(?<=\b(?:currency|denomination)\s*(?:is|:|=)\s*)${NO_CURRENCY}[^\s:=]+`,
    String.raw`(?<=\bdenominated\s+in\s+)${NO_CURRENCY}\S+`,
    String.raw`\b(?:monetary\s+units?|francs?|rupees?|pesos?|riyals?|dirhams?|rubles?|roubles?|ringgit|baht|rupiah|kroner|krona|kronor|zloty|forints?|liras?|dinars?|naira|shillings?|korun[ay]|hryvnias?|tenge|Peruvian\s+sol(?:es)?|Romanian\s+lei)\b`,
  ].join("|"),
  "gi",
);
/**
 * Whatever else can name a currency, looked for only where nothing above finds
 * one: a listed code in small letters, "won" but for the verb, any sign. The
 * price is then in a currency nothing here can place, and never in dollars.
 */
const ANY_CURRENCY = new RegExp(
  [
    String.raw`(?<![\w'\u2019])(?:${[...FIGURE_CODES, ...Object.keys(OTHER_CODES)].filter((code) => code !== "USD").join("|")}|yen|yuan|euros?|pounds?|(?:vietnam(?:ese)? )?dong|rands?|krone|[crs](?=\$ ?\d)|(?:antigua|bahamas?|barbados|belize|bermuda|brunei|cayman(?: islands?)?|east caribbean|fiji|grenada|guyana|jamaica|liberia|namibia|solomon islands?|suriname|tobago|trinidad|zimbabwe) dollars?)(?![A-Za-z_'\u2019])`,
    // "Won the shares", "shares won in an auction", but "sold for won on the exchange".
    String.raw`(?<=^|[.;:] |\b(?:as|at|for|of|is|are|was|were|using|with|into|from|to|currency|prices?|represents?)[:,]? )won(?=\b|\d)(?! by\b)`,
    String.raw`(?<!\b(?:he|she|they|who|persons?|has|have|had|been) )\bwon(?=\b|\d)(?! (?:_|an?|the|his|her|its|their|by|through|under|at|on|from|during|after|in (?:an?|the))\b)`,
    String.raw`[^\P{Sc}$\u00a2]`,
  ].join("|"),
  "giu",
);
/** The currency each dollar sign is; in capitals and joined to it, unlike "a $10.00 price" and "Series A $25.00 preferred". */
const DOLLAR_SIGNS: Record<string, string> = {
  NT: "TWD",
  C: "CAD",
  CA: "CAD",
  CDN: "CAD",
  CAD: "CAD",
  A: "AUD",
  AU: "AUD",
  R: "BRL",
  HK: "HKD",
  S: "SGD",
  NZ: "NZD",
  MX: "MXN",
  AR: "ARS",
};
/** The other currencies a plain "$" can stand for beside their name. */
const DOLLAR_SIGNED = new Set([UNREAD, "CLP", "COP", ...Object.values(DOLLAR_SIGNS)]);

/** The other currencies than dollars that a `priceText` names. */
const currenciesIn = (text: string) => [...new Set(text.match(/\b[A-Z]{3}\b/g))].filter((code) => code !== "USD" && ISO_CURRENCIES.has(code));

/** "(CAD)" and "(weighted average)" belong to their sentence; "(The day's high was ...)" tells of something else. */
const ASIDE = /^[\W_]*(?:[A-Za-z]\S*[^A-Za-z]+){3}[A-Za-z]|^[\W_]*(?:currency|reported|stated|shown|expressed)\b/i;

/**
 * A note ready to be read for currencies: each one named, by its name, code
 * or dollar sign, as its code spaced from its figure, and no other capitals
 * that look like one; dollars as USD; no digits that are not an amount.
 */
function priceText(notes: string): string {
  // A central bank says whose rate it is, not whose price.
  const places = notes.replace(/\bBank of (?:China|Japan)\b/gi, "");
  const yen = /\byen\b|\bJPY\b|Japan|Tokyo/i.test(places);
  const yuan = /\byuan\b|renminbi|\b(?:RMB|CNY)\b|Chin[ae]|Shanghai/i.test(places);
  let text = notes
    .replace(/\s+/g, " ")
    // "R$ 5,7338 per US$1.00": a decimal comma.
    .replace(/(?<=\b\d{1,2}),(?=\d{4}\b)/g, ".")
    .replace(USD_TEXT, " USD ")
    // Not where a sentence ends.
    .replace(/\bU\.\s?S\.\s(?=Federal\b)/g, "")
    // VTMX's "EXERCISE PRICE REPREESNTS A PER ORDIANRY SHARE SALE PRICE", with no exercise.
    .replace(/\be?xercise price re\w+ a per ord\w+/i, "per ordinary")
    .replace(/[\u00a5\uffe5]/g, yen === yuan ? ` ${UNREAD} ` : yen ? " JPY " : " CNY ")
    .replace(/\bC(?:dn|DN|an|AN)\.?\$/g, "CDN$")
    .replace(/\bNT(?=\d)/gi, "NT$")
    // "NT $2,330", "hk$43.68": letters that are no word, in any case.
    .replace(/\b(NT|HK|NZ|AU|MX) ?\$/gi, (_, letters: string) => `${letters.toUpperCase()}$`)
    .replace(YEAR_ALONE, " YEARS_AGO ")
    .replace(NOT_AMOUNTS, " _ ")
    // "Price Yuan 10.50" and "Represents Yen" name no person.
    .replace(PEOPLE, (name, first: string = "", at: number, whole: string) => {
      const after = whole.slice(at + name.length);
      return FIGURE_AFTER.test(after) ||
        UNIT_AFTER.test(after) ||
        // An is a first name too.
        (whole[at - 1] === " " && first !== "An" && TRADE_WORDS.has(first.toLowerCase()))
        ? name
        : "_";
    })
    // "Rmb 10.50", "Cad $1.25", "43.68 Hkd"; GBp is pence.
    .replace(/\b(?!GBp)[A-Za-z]{3}(?=\$| ?\$? ?\.?\d)|(?<=\d ?)\b(?!GBp)[A-Za-z]{3}\b/g, (word) => {
      const code = word.toUpperCase();
      return FIGURE_CODES.has(code) || code in OTHER_CODES ? code : word;
    })
    // "GBP13.3054": the code reads as one only when spaced from its figure.
    .replace(/\b([A-Z]{3})(?=\d)/g, "$1 ");
  text = text.replace(/\b(?:[A-Z]{3}|Cdn)\b/g, (word, at: number) => {
    if (word === "USD" || text.startsWith("CDN$", at)) return word;
    const code = OTHER_CODES[word.toUpperCase()] ?? word;
    if (!ISO_CURRENCIES.has(code)) return word;
    return isCurrency(code, text.slice(0, at), text.slice(at + 3))
      ? code
      : // Marked, so that a ticker does not read as a code in small letters.
        `${word.toLowerCase()}_`;
  });
  for (const [code, names] of NAMES) text = text.replace(names, ` ${code} `);
  for (const names of UNREAD_NAMES) text = text.replace(names, ` ${UNREAD} `);
  text = text
    .replace(COUNTS, " _ ")
    .replace(/(?<=\d )(?:won|rand|dong)\b/gi, (unit) => ` ${UNITS[unit.toLowerCase()]} `)
    .replace(/(?<![\w'\u2019])([A-Z]{1,3})\$/g, (sign, letters: string) =>
      ISO_CURRENCIES.has(letters) ? ` ${letters} ` : DOLLAR_SIGNS[letters] ? ` ${DOLLAR_SIGNS[letters]} ` : sign,
    );
  if (!currenciesIn(text).length) text = text.replace(UNFAMILIAR, ` ${UNREAD} `);
  if (!currenciesIn(text).length)
    text = text.replace(ANY_CURRENCY, (word, at: number) => {
      const after = text.slice(at + word.length);
      const name = /^[A-Z]/.test(word) && startsName(lastSentence(text.slice(0, at)), after);
      return name || COMPANY_AFTER.test(after) ? word : ` ${UNREAD} `;
    });
  if (currenciesIn(text).length)
    // "At NZ$1.42 per dollar", "the dollar price": beside another currency, the US one.
    text = text.replace(/(?<=\b(?:per|one|to the) )dollars?\b(?! (?:amount|value))|\bdollar(?= (?:price|equivalent)\b)/gi, "USD");
  return (
    text
      .replace(/\(([^()]*)\)/g, (bracketed, inside: string) => (ASIDE.test(inside) ? bracketed : ` ${inside} `))
      .replace(/\(([^()]*)\)(?=\s*(?:[.;,(]|$|[A-Z]))/g, "; $1; ")
      .replace(/[()]/g, " ")
      .replace(/(?:\s*;)+(?=\s*[.;])/g, "")
      .replace(/\s+/g, " ")
      .replace(/\b([A-Z]{3}) \1\b(?!\s?\/)/g, "$1")
      .replace(/\b([A-Z]{3}) ?\$/g, (match, code: string) => (ISO_CURRENCIES.has(code) ? `${code} ` : match))
      // "17.5 MXN per USD", "one USD was HKD 7.8": one of it.
      .replace(
        /(?:\b(per|each|every|to the)|(\d ?\/)|\bone) ?([A-Z]{3})\b(?! ?(?:[\d$]|amount|price|value|equivalent))/gi,
        (match, link: string = "", slash: string = "", code: string) => (ISO_CURRENCIES.has(code) ? `${link}${slash} 1 ${code}` : match),
      )
  );
}

/**
 * Dollars per unit each currency has traded at since 2000, with room: a
 * stated rate outside its currency's range is a misread or a note that
 * inverts it ("CAD$1.00 = USD $1.3884").
 */
const RATE_RANGES: Record<string, readonly [number, number]> = {
  TWD: [0.025, 0.042],
  JPY: [0.004, 0.015],
  CNY: [0.1, 0.2],
  HKD: [0.12, 0.135],
  CAD: [0.55, 1.15],
  AUD: [0.42, 1.15],
  BRL: [0.1, 0.75],
  EUR: [0.75, 1.7],
  GBP: [0.95, 2.2],
  CHF: [0.5, 1.45],
  INR: [0.008, 0.03],
  KRW: [0.0005, 0.0013],
  ARS: [0.0003, 1.05],
  MXN: [0.03, 0.13],
  ZAR: [0.04, 0.2],
  ILS: [0.18, 0.37],
  CLP: [0.0007, 0.003],
  COP: [0.00015, 0.0007],
  SGD: [0.5, 0.9],
  NZD: [0.35, 0.95],
  SEK: [0.07, 0.19],
  NOK: [0.07, 0.21],
  DKK: [0.1, 0.22],
};

/** Whether a currency can have had that rate: any, when it has no range. */
function traded(rate: number, currency: string): boolean {
  const range = RATE_RANGES[currency];
  return !range || (rate >= range[0] && rate <= range[1]);
}

/** The words a sentence about the trade is written in, beside names, dates and figures. */
const TRADE_WORDS = new Set(
  `a an the these those this all each every of in on at for from to by and or per with as was were is are has have been being be its their such between it they
  share shares stock common ordinary class voting unit units security securities cdi cdis cpo cpos sdr sdrs bdr bdrs
  sold sell sale sales selling disposed disposal disposition purchased purchase purchases bought buy acquired acquisition executed effected transacted transaction transactions trade trades traded multiple several two three various block blocks lot lots open market reporting person persons
  price prices average averages weighted volume mean range ranges ranging ranged inclusive approximate approximately about equal equals equivalent represents representing represent reflects reflecting reflect original originally amount amounts presented represented stated shown shows listed given set forth expressed translated updated derived calculated computed determined published
  denominated currency reported column table note herein here above made converted conversion into used using based upon rate rates purposes usd dollars
  day days date dates respectively exchange tsx tsxv jse nyse`.split(/\s+/),
);
/**
 * Whether words tell of the trade and nothing else. A note can tell of any
 * number of other prices and conversions (a takeover offer, a rights issue,
 * the company's results): beside another currency named for the price, only
 * words without one of anything else are taken to be of the price paid.
 */
function tellsTheTrade(text: string): boolean {
  const mixed = /[a-z]{2}/.test(text);
  return (text.match(/[A-Za-z][\w'\u2019]*/g) ?? []).every(
    (word, index) =>
      TRADE_WORDS.has(word.toLowerCase().replace(/['\u2019]/g, "")) ||
      ISO_CURRENCIES.has(word) ||
      // A name: "of Kidoz Inc.", "on the Bolsa de Valores", "Class B".
      (mixed && index > 0 && /^[A-Z](?:[a-z]|$)/.test(word)),
  );
}
/** What an amount or a currency beside the trade's is most often of. */
const OF_ANOTHER =
  /\b(?:proceeds|aggregate|costs?|basis|tax(?:es|ation)?|dividends?(?! reinvest)|commission|fee|loans?|salary|bonus|principal|debentures?|vest\w*|grant\w*|award\w*|hurdle|target|tender|prior|previous\w*|earlier|subsequent\w*|future|YEARS_AGO|accounting|statements?|results|fund\w*|cash)\b/i;
/** A swap's own price: "from an initial price per Brazilian Depositary Receipt of BRL 126.33". */
const OF_THE_SWAP = /\binitial price per (?:\w+ ){1,8}(?:of|was|is) $/i;
const OF_AN_OPTION = /\b(?:exercis\w*|strike|options?|warrants?|convertible)\b/i;

/**
 * Sentence ends: "Kidoz Inc. at CAD 0.31" and "9.68 per share" go on. A stop
 * with a space before it follows a currency written as its code.
 */
const SENTENCE = /;\s+|(?<=\s)\.+\s+|\.+\s+(?=[A-Z_("'\u201c$])|\.+\s*$/;
const CLAUSE = /[;:]|,(?!\d)|\b(?:and|but|while|whereas|with|which|that|where)\b/i;
/** A clause without one of these goes on with what the one before it tells of: "and converted to USD". */
const SUBJECT =
  /\b(?:prices?|amounts?|values?|consideration|figures?|shares?|stock|units?|securities|AD[RS]s?|[CB]D[IR]s?|SDRs?|sales?|purchases?|transactions?|trades?|column)\b/i;

/** "It was converted to USD": of whatever the sentence before tells of. */
const PRONOUN = /^\W*(?:it|they|this|these|those|both|all)\b/i;

/** An amount of money a note gives. */
interface Amount {
  /** A currency code, "$" where it can be more than one, null for bare figures. */
  currency: string | null;
  low: number;
  high: number;
  /** The words before it say it is of something else than the trade. */
  other: boolean;
  /** Its sentence tells of the trade and nothing else, so it is the trade's price. */
  ofTrade: boolean;
  /** Its sentence. */
  at: number;
}

interface Reading {
  sentences: string[];
  /** The other currencies the note names. */
  foreign: string[];
  amounts: Amount[];
  /** Dollars per unit of each other currency, as the note's rates can be read, either way round. */
  rates: Map<string, number[]>;
  /** Whether one is named in words, rather than beside a figure, in a rate or as what was converted. */
  named: boolean;
  /** Those the trade is said to be in so, by sentence. */
  declared: Map<string, number>;
  /** Whether one is the price's own, "the price is in JPY" or just "Japanese yen", and not only how the trade was done. */
  own: boolean;
  /** The sentences that state a rate. */
  rated: Set<number>;
}

/** Between two figures, that one is worth the other: "C$1.38 = US$1", "US$1 to NIS 3.1". */
const WORTH =
  /^(?:=|:|-|\/|to(?:\s+the)?|into|per|for(?:\s+(?:each|every))?|(?:is|was|were|are)(?:\s+(?:worth|equal\s+to|equivalent\s+to))?|equals?|equal(?:l?ed|\s+to)|equivalent\s+to|buys|bought|and|against|or)$/i;
/** "At that rate, USD 0.67" tells of the price, not of the rate. */
const RATE_WORD = /\b(?<!\b(?:that|this|such) (?:\w+ )?)(?:rates?|FX)\b|\b[A-Z]{3}\s?\/\s?[A-Z]{3}\b/i;
/** What ends the figures of a rate: "0.80829 giving a USD price of $77.232". */
const RATE_END =
  /\b(?:pric\w*|amounts?|shares?|sold|sales?|bought|purchas\w*|acquired|giving|result\w*|equivalent|correspond\w*|proceeds|costs?|exercis\w*)\b/i;
const PER_UNIT_AFTER = /^\s*(?:per|a|each|\/)\s+(?:[\w'\u2019-]+\s+){0,5}?(?:shares?|units?|stock|AD[RS]s?|[BC]D[IR]s?|SDRs?|CPOs?)\b/i;
const PRICES_FROM = /\b(?:pric|denominated)\w*\b(?:[^.;]|\.(?=\d))*?\b(?:rang\w+(?:\s+(?:from|of|between))?|from|between|of)\s*$/i;
/** How far apart the ends of a range of prices are, where neither or one is marked as money. */
const PRICE_SPREAD = 1.25;
/** "Converted from EUR": what the price came from, not what it is in. */
const CONVERSION_OF = /\b(?:converted|translated|conversion)\b(?:(?!\b(?:into|to|in)\b|[;:]|\.\s|,\s*(?:and|but|while|whereas)\b).)*$/i;

function figure(text: string | undefined): number {
  return text ? Number(text.replaceAll(",", "")) : 0;
}

/**
 * What a `priceText` gives, sentence by sentence: amounts with their
 * currency, and ranges ("from HKD 43.68 to HKD 44.44", "$465 to $465.5
 * TWD"), which take the currency either end names; exchange rates, which are
 * no price; and the currencies named in words.
 */
function readNote(text: string): Reading {
  const sentences = text.split(SENTENCE);
  const foreign = currenciesIn(text);
  const amounts: Amount[] = [];
  const rates = new Map<string, number[]>();
  const declared = new Map<string, number>();
  const ratedAt = new Set<number>();
  let named = false;
  let own = false;
  const addRate = (currency: string | undefined, value: number) => {
    if (!currency) return;
    const known = rates.get(currency) ?? [];
    if (value) known.push(...[value, 1 / value].filter((one) => traded(one, currency)));
    rates.set(currency, known);
  };
  const signed = foreign.some((code) => DOLLAR_SIGNED.has(code));
  for (const [at, sentence] of sentences.entries()) {
    const here = currenciesIn(sentence);
    const ofTrade = tellsTheTrade(sentence);
    const found = [
      ...sentence.matchAll(/(?:([A-Z]{3}|\$)\s*)?(?<![\d.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+)(?:\s*([A-Z]{3})\b(?!\s*(?:\d|\/\s?[A-Z])))?/g),
    ].map((match) => {
      const code = [match[3], match[1]].find((code) => code === "USD" || (code && ISO_CURRENCIES.has(code)));
      return {
        value: figure(match[2]),
        currency: code ?? (match[1] === "$" ? (foreign.length && !signed ? "USD" : "$") : null),
        // "FOR EACH 1 CNY" and "in MXN (1 MXN = USD 0.05)": what is before the
        // one is no part of it.
        start: match.index + (match[1] && match[1] !== "$" && (match[1] !== code || match[3] === code) ? match[0].search(/[\d.]/) : 0),
        end: match.index + match[0].length - (match[3] && match[3] !== code ? match[3].length : 0),
      };
    });
    /** Where each figure read as money or a rate lies, to tell a currency named in words. */
    const spans: Array<[start: number, end: number]> = [];
    const rateWord = RATE_WORD.exec(sentence);
    const rateAt = rateWord ? rateWord.index + rateWord[0].length : Infinity;
    const currencyOf = (...codes: Array<string | null>) => codes.find((code) => code && code !== "$" && code !== "USD") ?? here[0] ?? foreign[0];
    let from = 0;
    /** Its rates are read: what is left are prices. */
    let rated = false;
    for (let index = 0; index < found.length; index++) {
      const one = found[index]!;
      const next = found[index + 1];
      const between = next ? sentence.slice(one.end, next.start).trim() : "";
      if (
        next &&
        one.currency !== next.currency &&
        (one.currency || next.currency) &&
        (one.value === 1 || next.value === 1) &&
        (WORTH.test(between)
          ? between === "=" || (one.currency && next.currency) || rateAt < next.start
          : one.value === 1 && one.currency && next.currency && /^[\w ]{1,30}$/.test(between) && !RATE_END.test(between))
      ) {
        const currency = currencyOf(one.currency, next.currency);
        const [unit, worth] = one.value === 1 ? [one, next] : [next, one];
        const ofDollars = unit.currency ? /USD|\$/.test(unit.currency) : worth.currency !== "USD";
        const rate = ofDollars ? Number((1 / worth.value).toPrecision(8)) : worth.value;
        addRate(currency, rate);
        ratedAt.add(at);
        spans.push([one.start, next.end]);
        from = next.end;
        rated = true;
        index += 1;
        continue;
      }
      // "Exchange rate of USD 0.7182", "at the rate of 1.3806".
      const currency = currencyOf(one.currency);
      if (
        !rated &&
        rateAt < one.end &&
        !RATE_END.test(sentence.slice(rateAt, one.start)) &&
        !PER_UNIT_AFTER.test(sentence.slice(one.end)) &&
        (one.value === 1 || !currency || (currency in RATE_RANGES && [one.value, 1 / one.value].some((rate) => traded(rate, currency))))
      ) {
        addRate(currency, one.value === 1 ? 0 : one.value);
        ratedAt.add(at);
        spans.push([one.start, one.end]);
        from = one.end;
        continue;
      }
      const before = sentence.slice(from, one.start);
      const range =
        next &&
        // Two currencies are a price and what it converts to, not a range.
        (one.currency === next.currency || [one.currency, next.currency].some((code) => !code || code === "$")) &&
        /^(?:to|and|through|-|\u2013)$/i.test(between) &&
        ((one.currency && next.currency) ||
          (Math.max(one.value, next.value) <= Math.min(one.value, next.value) * PRICE_SPREAD &&
            (one.currency || next.currency || PRICES_FROM.test(sentence.slice(0, one.start)))));
      const last = range ? next : one;
      const after = sentence.slice(last.end, found[index + (range ? 2 : 1)]?.start);
      const perUnit = PER_UNIT_AFTER.test(after);
      const alone = !range && !perUnit;
      // A bare figure is a price beside its currency only as "3.499 per share",
      // and one dollar beside another figure the unit of a rate not yet read.
      if (
        alone &&
        (!one.currency || (one.value === 1 && one.currency === "USD" && foreign.length && found.length > 1 && !rated && !/\b(?:pric|amount)/i.test(before)))
      )
        continue;
      const codes = [one.currency, last.currency].filter((code) => code);
      const ofTheSwap = /\bswap\b/i.test(sentence) && OF_THE_SWAP.test(before);
      amounts.push({
        currency: codes.find((code) => code !== "$") ?? codes[0] ?? (here.length === 1 ? here[0]! : null),
        low: Math.min(one.value, last.value),
        high: Math.max(one.value, last.value),
        other: !ofTheSwap && (OF_ANOTHER.test(before) || OF_AN_OPTION.test(before)),
        ofTrade: ofTrade || ofTheSwap,
        at,
      });
      spans.push([one.start, last.end]);
      from = last.end;
      rated ||= one.start >= rateAt;
      if (range) index += 1;
    }
    for (const { 0: code, index } of sentence.matchAll(/\b[A-Z]{3}\b/g)) {
      if (!foreign.includes(code)) continue;
      if (spans.some(([start, end]) => index >= start && index < end)) continue;
      const before = sentence.slice(0, index);
      const clause = before.split(CLAUSE).at(-1)!;
      if (
        /^.{3}(?:\s*\/|\s+(?:to\s+USD\s+)?(?:(?:foreign|exchange|conversion|FX)\s+)*rates?\b)/i.test(sentence.slice(index)) ||
        /\/\s*$|\b(?:rates?|FX)\b(?:(?!\b(?:pric\w*|sold|purchas\w*)\b).)*$/i.test(clause) ||
        CONVERSION_OF.test(before)
      )
        continue;
      named = true;
      const whole = clause + sentence.slice(index).split(CLAUSE)[0];
      if (OF_ANOTHER.test(whole) || OF_AN_OPTION.test(whole)) continue;
      if (!declared.has(code)) declared.set(code, at);
      own ||= !DONE_IN.test(sentence) || PRICE_IN.test(whole);
    }
  }
  return {
    sentences,
    foreign,
    amounts,
    rates,
    named,
    declared,
    own,
    rated: ratedAt,
  };
}

/** The code of another currency than dollars. */
const ANOTHER = String.raw`\b(?:${[...ISO_CURRENCIES].filter((code) => code !== "USD").join("|")})\b`;
const DESTINATION = String.raw`(?:into|to|in)\s+(?:(?:its|their|the|an?)\s+)?USD\b`;
const FOR_THIS_FORM = String.raw`(?:\s+(?:here|herein|above|below|for\s+convenience(?:\s+only)?|for\s+the\s+purposes?\s+of\s+this\s+\w+|in\s+(?:the|this)\s+\w+(?:\s+_)?))?`;
/** Up to 120 characters on the way to a destination, none of which names one. */
const SOURCE = String.raw`(?:(?!\b(?:to|into)\b).){1,120}?`;
/** Words that a price was put into dollars, in lower case but for the codes. */
const PUT_INTO_DOLLARS = [
  // "Converted into its USD equivalent", "expressed here in USD", "converted from AUD 60.34 to USD".
  String.raw`\b(?:converted|translated|expressed)\b${FOR_THIS_FORM}(?:\s+from\s+${SOURCE})?\s+${DESTINATION}`,
  // "A convenience conversion of the BRL price into USD", "conversion from MXN into USD".
  String.raw`\bconversion\s+(?:of|from)\s+${SOURCE}\s+(?:in)?to\s+USD\b`,
  // "The USD equivalent of ARS 1,494", "USD is the equivalent of the sales price".
  String.raw`\bUSD\s*(?:equivalent\s+of|(?:is|are)\s+the\s+equivalent\b)|\b(?:is|are|as|its|their)\s+(?:the\s+)?USD\s+equivalent\b`,
  // "The USD amount reported", "the USD price was derived from a CAD price of", "is based on the exchange rate".
  String.raw`\bUSD\s+(?:amounts?|prices?|values?)\s+(?:reported|shown|presented|stated|(?:is|are|was|were)\s+(?:based|calculated|derived))\b`,
  // "Translated from TWD", "converted from the sale price of CAD 0.80": on a
  // Form 4 only dollars can be what it was put into.
  String.raw`\b(?:converted|translated|conversion)\s+(?:(?!price\b)\w+\s+){0,2}?from\s+(?:(?!\b(?:to|into|at|USD)\b|,(?!\d)).){0,60}?${ANOTHER}(?!(?:(?!\b(?:to|into)\b|[.;,](?!\d)).)*\b(?:to|into)\s+(?:the\s+|its\s+|an?\s+)?${ANOTHER})`,
].map((source) => new RegExp(source, "g"));
/** Words that a price is in dollars: "presented in the table in USD", "share price denominated in USD". */
const REPORTED_IN_DOLLARS = [
  String.raw`\b(?:reported|presented|represented|stated|shown)\b${FOR_THIS_FORM}\s+in\s+USD\b`,
  String.raw`\b(?:prices?|amounts?)\b(?:\s+(?!(?:not|from|to|into)\b)[\w-]+){0,6}?\s+in\s+USD\b`,
].map((source) => new RegExp(source, "g"));
const THIS_FORM = String.raw`this\s+(?:_|form|report|filing|statement)\b(?:\s+filing\b)?`;
const PURPOSES = String.raw`for\s+(?:the\s+)?purposes?\s+of\s+(?:reporting\s+on\s+)?${THIS_FORM}`;
const TO_CONVERT = String.raw`to\s+(?:convert|calculate|compute|determine)\s+`;
const FOR_THIS = String.raw`(?:here(?:in)?\b|(?:in|for|on)\s+${THIS_FORM}|${PURPOSES}|${TO_CONVERT}(?:the\s+)?(?:reported\s+)?prices?\b)`;
const RATE_USED = String.raw`(?:\brate\b.{0,300}?\b(?:used|utilized|applied)\b|\bused\s+(?:the|an?)\s+(?:\w+\s+){0,5}?rate\b)`;
/**
 * Words that the price was converted at a rate, in a sentence that names
 * dollars and a rate: on a Form 4, only to dollars where it names nothing else.
 */
const CONVERTED_AT_RATE = [
  // "The price was converted using the exchange rate of CAD 1.3363 = USD 1.00".
  String.raw`\b(?:converted|translated)\b(?!(?:(?!\b(?:at|using|based|by)\b).)*\b(?:in)?to\b)`,
  String.raw`\bprices?\b.*?\b(?:calculated|computed|determined)\s+(?:using|at|by\s+applying)\s+(?:the|an?)\s+(?:\w+\s+){0,5}?rate\b`,
  // "For purposes of this Form 4, a conversion rate of BRL 5.08 for each USD 1 was used", "the exchange rate used here is".
  String.raw`\b${PURPOSES}.{0,300}?${RATE_USED}`,
  String.raw`${RATE_USED}\s+${FOR_THIS}`,
  // "The conversion price reflects the approximate conversion rate of ZAR 16.0548 per USD".
  String.raw`\bprices?\s+(?:\w+\s+)?reflects?\s+(?:the|an?)\s+(?:\w+\s+){0,3}rate\b`,
].map((source) => new RegExp(source));
/** Which rate it was, and that it was used for the form: words of no other amount. */
const OF_THE_RATE = new RegExp(
  [
    String.raw`\b(?:closing|daily|noon|spot|foreign|prevailing|applicable|official|published)\s+(?=(?:[\w'\u2019]+\s+){0,4}rates?\b)`,
    String.raw`\b(?:previous|prior|preceding)\s+(?:(?:business|trading)\s+)?day\b|\bclose\s+of\s+business\b|\bsettlement\s+(?=date)`,
    String.raw`\b(?:${PURPOSES}|(?:in|for|on)\s+${THIS_FORM}|${TO_CONVERT}(?=(?:the\s+)?(?:reported\s+)?price))`,
    String.raw`\b(?:utilized|applied|applying|been|before|immediately|only|preceding|relevant|solely|oanda)\b`,
  ].join("|"),
  "gi",
);
/** "At a purchase price of GBP 11.91276, which was converted to USD": the price it says so of. */
const PRICE_CONVERTED = new RegExp(String.raw`\bprice\s+of\s+(${ANOTHER})\s(\d[\d.,]*),?\s+(?:which|and)\s+(?:was|were|is|has\s+been)\s+$`);
const FOR_ANOTHER_USE = /\bfor\s+(?:tax|accounting|bookkeeping)\s+purposes\b/i;
const NOT_CONVERTED =
  /\b(?:not|never|no)\s+(?:\w+\s+){0,3}?(?:converted|conversion|translated|expressed|reported|stated|shown|presented|in\s+USD)\b|\b(?:will|would|may|might|should|could|can)\s+(?:be\s+)?(?:converted|translated|expressed)\b/i;
const SHOWN = "all|also|expressed|stated|reported|shown|given|presented|listed|here|herein|above";
const isIn = (more = "") =>
  String.raw`\b(?:prices?|amounts?|values?)\b(?:\s+(?!(?:not|from|to|into|denominated)\b)[\w-]+){0,8}?\s+(?:is|are)\b(?:\s+(?:${SHOWN}${more}))*\s+(?:in\s+)?${ANOTHER}(?!\s*[\d$])`;
/** "The price is in CAD", "all prices are expressed in CAD": the reported price itself, after any conversion. */
const PRICE_IS_IN = new RegExp(isIn());
/** So are "the price is denominated in CAD", "price in CAD" and "price reported in CAD" beside no more than a rate. */
const PRICE_IN = new RegExp(String.raw`${isIn("|denominated")}|(?<!\bat\s)\b(?:prices?|amounts?)(?:\s+(?:${SHOWN}))*\s+in\s+${ANOTHER}(?!\s*[\d$])`, "i");
/** "Carried out in MXN", "paid in ILS", "purchased using SEK": how the trade was done, not what its price is reported in. */
const DONE_IN =
  /\b(?:sold|sales?|bought|purchas\w*|acquired|dispos\w*|paid|settle(?:d|ment)|executed|effected|carried\s+out|payments?|transact\w*|trad(?:es?|ed))\b/i;
/** A conversion told of without what was converted, or into what: "a conversion rate of BRL 5.08 for each USD 1 was used". */
const SOME_CONVERSION = /\b(?:converted|translated)\b|\brate\b.*\bused\b|\bused\b.*\brate\b/;
/** What begins how, when or by whom something was done. */
const MANNER = /\b(?:at|using|based|by|on|for|per|as|from|in|only|solely)\b/i;
/** Where a foreign company's receipts trade in dollars: "the price of the ADSs is in USD". */
const US_MARKET = /\b(?:AD[RS]s?|New York|NYSE|Nasdaq)\b/i;

/** What a note says, in words, of the currency its price is reported in. */
interface Said {
  /** The price was converted to dollars. */
  converted: boolean;
  /** It was, or is reported in them. */
  dollars: boolean;
  /** Words of dollars that may be the price's, or another's. */
  unclear: boolean;
  /** The price has not been converted, or is in another currency as reported. */
  denied: boolean;
}

function statements({ sentences, amounts, named, declared, own, rated }: Reading, price: number | null): Said {
  const said: Said = {
    converted: false,
    dollars: false,
    unclear: false,
    denied: false,
  };
  const tradePriced = declared.size > 0 || amounts.some(({ currency, other }) => !other && currency && currency !== "$" && currency !== "USD");
  const otherDollars = amounts.some(({ currency, low, high, other }) => currency === "USD" && !other && price && !near(price, low, high, 0));
  /**
   * Whether the words up to `end` are of the price; null where that is not
   * clear. Beside another currency named in words, those of dollars can be of
   * anything: only a clause that tells of the trade alone is the price's, to
   * its verb's end ("a table of the prices in USD is available").
   */
  const ofPrice = (
    at: number,
    end: number,
    /** They are of a rate: all that is said of its use is to be of the trade. */
    ofRate = false,
  ): boolean | null => {
    const kept = (text: string) => (ofRate ? text.replace(OF_THE_RATE, "") : text);
    const clauses = kept(sentences[at]!.slice(0, end))
      .split(CLAUSE)
      .filter((clause) => /\w/.test(clause));
    const goesOn = kept(sentences[at]!.slice(end)).split(CLAUSE)[0]!;
    const rest = ofRate ? goesOn : goesOn.split(MANNER)[0]!;
    let clause = clauses.pop() ?? "";
    while (clauses.length && !SUBJECT.test(clause)) clause = `${clauses.pop()} ${clause}`;
    if (!SUBJECT.test(clause) && PRONOUN.test(clause)) clause = `${sentences[at - 1] ?? ""} ${clause}`;
    clause += rest;
    // An option line's price is its exercise price, where the trade has no other.
    if (!tradePriced) clause = clause.replace(new RegExp(OF_AN_OPTION, "gi"), "");
    if (OF_ANOTHER.test(clause) || OF_AN_OPTION.test(clause)) return false;
    const plain = tellsTheTrade(clause) && (ofRate || !(named && US_MARKET.test(clause)));
    if (plain || (!named && !ofRate && SUBJECT.test(clause) && tellsTheTrade(rest))) return true;
    return ofRate || /\b(?:pric|amount)/i.test(clause) ? null : false;
  };
  for (const [at, original] of sentences.entries()) {
    const sentence = original.replace(/[A-Za-z]+/g, (word) => (ISO_CURRENCIES.has(word) ? word : word.toLowerCase()));
    if (FOR_ANOTHER_USE.test(sentence)) continue;
    const denial = NOT_CONVERTED.exec(sentence) ?? PRICE_IS_IN.exec(sentence);
    if (denial && ofPrice(at, denial.index + denial[0].length)) said.denied = true;
    if (NOT_CONVERTED.test(sentence)) continue;
    // "Converted to USD 7.25", beside another price: what the price comes to.
    const dollars = amounts.filter((amount) => amount.at === at && amount.currency === "USD");
    if (price && dollars.length && !dollars.some(({ low, high }) => near(price, low, high, 0))) continue;
    const says = (patterns: RegExp[]) =>
      patterns.some((pattern) =>
        [...sentence.matchAll(pattern)].some(({ 0: words, index }) => {
          const [, from, figures] = PRICE_CONVERTED.exec(sentence.slice(0, index)) ?? [];
          const its =
            ofPrice(at, index + words.length) ??
            // Whatever else is in the sentence, that price comes to this one.
            ((from && price && traded(price / figure(figures), from)) || null);
          said.unclear ||= its === null;
          return its;
        }),
      );
    said.converted ||= says(PUT_INTO_DOLLARS);
    if (!said.converted && (/\bUSD\b/.test(sentence) ? rated.has(at) || RATE_WORD.test(sentence) : rated.has(at) && sentence.includes("$")))
      for (const pattern of CONVERTED_AT_RATE) {
        const words = pattern.exec(sentence);
        if (!words) continue;
        const its = ofPrice(at, words.index + words[0].length, true);
        // "The price is in JPY", or comes to other dollars than the reported
        // ones, and yet a rate was used: it can be in either.
        if (its && !own && !otherDollars) said.converted = true;
        else said.unclear ||= its !== false;
      }
    said.dollars ||= said.converted || says(REPORTED_IN_DOLLARS);
    const some = /\bUSD\b/.test(sentence) && SOME_CONVERSION.exec(sentence);
    said.unclear ||= !said.denied && !!some && ofPrice(at, some.index + some[0].length) !== false;
  }
  return said;
}

/**
 * Whether an amount a note gives is the reported price, but for its rounding:
 * half a unit of the last digit both have, or the slack given.
 */
function near(price: number, low: number, high: number, slack = 0.005): boolean {
  const digits = Math.min(...[price, low].map((x) => Math.max(2, `${x}`.split(".")[1]?.length ?? 0)));
  const room = Math.max(price * slack, 0.5000001 * 10 ** -digits);
  return price >= low - room && price <= high + room;
}
const states = ({ low, high }: Pick<Amount, "low" | "high">, price: number) => near(price, low, high);

/** This close to the trade's own prices, a price is one of them or their average, and no conversion at an unstated rate. */
const APART = 0.1;

/** The currency of a reported price, and what in its note settles it. */
function settle({ sentences, foreign, amounts, rates, declared }: Reading, said: Said, price: number): { currency: string; evidence: PriceEvidence } {
  const UNSETTLED = { currency: UNREAD, evidence: "unsettled" } as const;
  const USD = (evidence: PriceEvidence) => ({ currency: "USD", evidence });
  const [named] = declared.keys();
  const only = declared.size === 1 && !said.dollars ? named! : null;
  // "The price of $120.68 is in NZD": a plain "$" can be the one named.
  const own = (amount: Amount) => (amount.currency === "$" ? (only && DOLLAR_SIGNED.has(only) && !amount.other ? only : null) : amount.currency);
  const equal = amounts.filter((amount) => states(amount, price));
  // At a rate near one, a price and what it converts to are close, not equal.
  const exact = ({ low, high }: Amount) => near(price, low, high, 0);
  const inDollars = equal.filter((amount) => amount.currency === "USD" && exact(amount));
  const inOther = equal.filter((amount) => foreign.includes(own(amount) ?? ""));
  // The same figure in both does not say which is the price.
  if (inDollars.length && inOther.some(exact)) return UNSETTLED;
  if (inDollars.length)
    // A dollar exercise price beside a sale in euros is not the sale's.
    return said.denied || (declared.size && !said.dollars && inDollars.every(({ other }) => other)) ? UNSETTLED : USD("usd-amount");
  /** What the trade's own prices in a currency make of the reported one. */
  const readings = ["USD", ...foreign].map((currency) => {
    const known = rates.get(currency) ?? [];
    const trade = amounts.filter(({ other, ofTrade }) => !other && (ofTrade || !declared.size));
    const its = trade.filter((amount) => own(amount) === currency);
    const low = Math.min(...its.map((amount) => amount.low));
    const high = Math.max(...its.map((amount) => amount.high));
    // At the note's own rate, a plain "$" can be the currency's too.
    const from = DOLLAR_SIGNED.has(currency) ? [{ low, high }, ...trade.filter((amount) => amount.currency === "$")] : [{ low, high }];
    const [least, most] = RATE_RANGES[currency] ?? [Infinity, 0];
    return {
      currency,
      priced: its.length > 0,
      ofTrade: its.every(({ ofTrade }) => ofTrade),
      /** Between several of them, as an average is. */
      among: its.length > 1 && near(price, low, high),
      /** The one the note says was converted to dollars, at its rate: "the price of CAD 13.90 is converted to USD". */
      putIntoDollars: amounts.some(
        (amount) =>
          own(amount) === currency &&
          PUT_INTO_DOLLARS.some((words) => sentences[amount.at]!.search(words) >= 0) &&
          !OF_ANOTHER.test(sentences[amount.at]!) &&
          known.some((rate) => near(price, amount.low * rate, amount.high * rate, 0)),
      ),
      /** Them, at a rate the note states. */
      converted: known.some((rate) => from.some(({ low, high }) => near(price, low * rate, high * rate, 0.015))),
      /** Them, at a rate the currency has traded at, where the note states none. */
      plausible:
        !known.length &&
        its.every(({ ofTrade }) => ofTrade) &&
        (price < low * (1 - APART) || price > high * (1 + APART)) &&
        price >= low * least &&
        price <= high * most &&
        // Named in another sentence, the currency is the reported price's own.
        (!declared.has(currency) || its.some(({ at }) => at === declared.get(currency))),
    };
  });
  const [dollars, ...others] = readings;
  const converted = others.find(({ converted, plausible }) => converted || plausible);
  if (inOther.length && (inOther.some(exact) || !(said.dollars || converted)))
    return said.dollars ? UNSETTLED : { currency: own(inOther[0]!)!, evidence: "currency" };
  // Among the trade's own prices in the other currency, as their average is;
  // or its price in dollars is another than the one reported, and the note's
  // rate does not make it that.
  const average = others.find(({ among, putIntoDollars }) => among && !putIntoDollars);
  const against = said.denied || average || (dollars!.priced && !dollars!.among && !converted?.converted);
  if (said.dollars) return against ? UNSETTLED : USD("said-converted");
  if (converted) return against || [...declared.keys()].some((code) => code !== converted.currency) ? UNSETTLED : USD("price-converted");
  if (average) return average.ofTrade ? { currency: average.currency, evidence: "currency" } : UNSETTLED;
  // It is neither the trade's price nor what that converts to.
  const strays = others.some(({ priced }) => priced) && !inOther.length;
  return only && !said.unclear && (said.denied || !strays) ? { currency: only, evidence: "currency" } : UNSETTLED;
}

/** The currency a line's price is in by its price notes, null when they do not settle it, and what in them says so. */
export function readFiledPrice(notes: string, price: number): { currency: string | null; evidence: PriceEvidence } {
  const reading = readNote(priceText(notes));
  const said = statements(reading, price);
  if (!reading.foreign.length) return { currency: FORM4_CURRENCY, evidence: said.converted ? "said-converted" : null };
  const { currency, evidence } = settle(reading, said, price);
  return { currency: currency === UNREAD ? null : currency, evidence };
}

/** The currency a line's price is in; null when its notes do not settle it. */
export const filedPriceCurrency = (notes: string, price: number) => readFiledPrice(notes, price).currency;

/** The amounts a note gives, whatever they are of. */
export const notedAmounts = (notes: string) => readNote(priceText(notes)).amounts;
/** Whether an amount a note gives is the reported price. */
export const statesPrice = states;
