/**
 * The currency a Form 4 price is in, read from the notes it cites. The form
 * has no field for it: a foreign company's insiders write that a price is in
 * New Taiwan dollars, or was converted from Hong Kong ones.
 *
 * Once a note names another currency for the price, that currency stands. It
 * gives way to US dollars only on evidence (`PriceEvidence`), never because
 * the note states an exchange rate, or another amount that would convert.
 */

/** A Form 4 states its prices and values in US dollars unless its notes say otherwise. */
export const FORM4_CURRENCY = "USD";

/**
 * What settles a price's currency where a note names another than dollars:
 * - "usd-amount": the note gives the reported price in US dollars;
 * - "said-converted": it says the price was put into US dollars, or is
 *   reported in them;
 * - "price-converted": it gives the sale or purchase price itself in the
 *   other currency, and the reported price is that amount at the note's rate,
 *   or at one the currency has traded at when it states none;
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
const USD_TEXT = /\bU\.?\s*S\.?\s*(?:dollars?|\$|currency)|\bUSD(?![A-Za-z])(?:\s*\$)?|\bUnited States dollars?\b/gi;
/** Each currency's code and how a note names it, in any case. */
const CURRENCIES: Array<[code: string, names: RegExp]> = [
  ["TWD", /\b(?:New Taiwan|Taiwan) dollars?\b/gi],
  ["JPY", /\b(?:Japanese )?yen\b/gi],
  ["CNY", /\b(?:Chinese )?(?:yuan|renminbi)\b/gi],
  ["HKD", /\bHong Kong dollars?\b/gi],
  [
    "CAD",
    /\bCanadian (?:dollars?|currency|funds|(?=\$)|(?=(?:(?:average|closing|exchange|exercise|market|per share|purchase|sales?|selling|weighted) )*price\b))/gi,
  ],
  ["AUD", /\bAustralian (?:dollars?|currency|(?=\$))/gi],
  ["BRL", /\bBrazilian reals?\b|\b(?:Brazilian )?reais\b/gi],
  ["EUR", /\beuros?\b|\u20ac/gi],
  ["GBP", /\b(?:British )?pounds?(?: sterling)?\b|\u00a3/gi],
  ["CHF", /\bSwiss francs?\b/gi],
  ["INR", /\bIndian rupees?\b|\bRs\.?(?=\s?\d)/gi],
  ["KRW", /\b(?:South )?Korean won\b/gi],
  ["ARS", /\bArgentin(?:e|ian) pesos?\b/gi],
  ["MXN", /\bMexican pesos?\b/gi],
  ["ZAR", /\bSouth African rands?\b|(?<=\bin )rands?\b|\brand(?=\s?\d)/gi],
  ["ILS", /\b(?:New )?(?:Israeli )?(?:new )?shekels?\b/gi],
  ["CLP", /\bChilean pesos?\b/gi],
  ["COP", /\bColombian pesos?\b/gi],
  ["SGD", /\bSingapore dollars?\b/gi],
  ["NZD", /\bNew Zealand dollars?\b/gi],
  ["SEK", /\bSwedish kron(?:a|or)\b/gi],
  ["NOK", /\bNorwegian kron(?:e|er)\b/gi],
  ["DKK", /\bDanish kron(?:e|er)\b/gi],
];
const FIGURE_CODES = new Set(["USD", ...CURRENCIES.map(([code]) => code)]);
/** The names with the code a note can put after one: 'New Israeli Shekels ("ILS")'. */
const NAMES = CURRENCIES.map(
  ([code, names]) => [code, new RegExp(String.raw`(?:${names.source})(?:\s*\(\s*["\u201c]?(?!USD)\w{3}["\u201d]?\s*\))?`, "gi")] as const,
);
/** "Zheng Yuan", "An-Yen Hu", "Yuan and Bliss": people, not a currency. */
const PEOPLE = /(?<=\b(?!(?:Japanese|Chinese|In|Of|The)\b)[A-Z][a-z]+[ -])(?:Yuan|Yen)\b|\b(?<!(?:Japanese|Chinese)\s)(?:Yuan|Yen)(?= and [A-Z][a-z])/g;
/** Every code there is, but ALL and TOP, words in a Form 4, and XXX, a masked account. */
const ISO_CURRENCIES = new Set(Intl.supportedValuesOf("currency").filter((code) => !["ALL", "TOP", "XXX"].includes(code)));
/** Codes in use that are not ISO's. */
const OTHER_CODES: Record<string, string> = {
  NIS: "ILS",
  RMB: "CNY",
  CDN: "CAD",
  NTD: "TWD",
};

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
    // par value CHF 0.05, nominal value of 0.01 euros
    String.raw`\b(?:par|nominal)\s+value(?:\s+of)?\s*(?:(?:${CURRENCY_NAMES}|[a-z]{1,3})\s*)?[$\u20ac\u00a3]?\s*\.?\d+(?:[.,]\d+)*(?:\s*(?:${CURRENCY_NAMES}))?`,
  ].join("|"),
  "gi",
);
/** "In 2024 the reporting person bought at": a year alone tells of another time than the trade's. */
const YEAR_ALONE = new RegExp(String.raw`(?<=\b(?:in|during|since|fiscal|year)\s)${YEAR}`, "gi");
const SECURITIES = String.raw`(?:[Ss]hares?|SHARES?|[Ss]tock|AD[RS]s?|[Uu]nits?|[Oo]ptions?|[Ww]arrants?|[RP]SUs?|[Ss]ecurities)\b`;
/** A count of securities, "1,250 Class A ordinary shares", not a price "10.50 per share". */
const COUNT = String.raw`\d[\d,]*(?:\.\d+)?\s+(?!A\s+(?:SHARE|UNIT)\b)(?:(?!(?:per|each|for|to|and|or|at|in|on|by|from|a|an|the|with|EACH|TO|OR|AT|IN|ON|BY|FROM|AN|WITH|[A-Z]{3})\b)[\w'\u2019-]+\s+){0,5}${SECURITIES}`;
const COUNTS = new RegExp(String.raw`(?<![\w.,$]|\b[A-Z]{3}\s?\$?\s?)${COUNT}`, "g");

/** "CAD 0.55" and "CAD $0.55", not "COP 2,000 shares", "the COP 2014 Omnibus Plan" or "KMF 2020 LLC". */
const FIGURE_AFTER = new RegExp(String.raw`^\s?(?:\$\s?\.?\d|(?!${COUNT}|(?:19|20)\d\d\s(?:[A-Z][a-z]|LLC|L\.?P))\.?\d)`);
/** "COP common stock", "500 COP shares", "COP's dividend". */
const COMPANY_AFTER = new RegExp(String.raw`^['\u2019]s\b|^\s+(?:(?:[Cc]lass\s+\w+|[Cc]ommon|[Oo]rdinary|[Pp]referred|[Rr]estricted)\s+)*${SECURITIES}`);
/** "Set forth in the SVC Award": the code is a name's first word, unlike in "CAD Dollars". */
const NAME_AFTER = /^\s+[A-Z][a-z]/;
const PRICE_WORD_AFTER =
  /^\s+(?:dollars?|pesos?|euros?|pounds?|francs?|rupees?|shekels?|reais|currency|equivalent|exchange|conversion|per|to|into|and|or|on|at|for|using|based)\b/i;
/** "Shares in COP", "an interest in the RMB": of a company, not a currency. */
const HELD_IN = /\b(?:shares?|stock|interests?|positions?|ownership|holdings?|investments?|stakes?|securities|units?|options?)\s+in\s+(?:the\s+)?$/i;
const MONEY_WORDS = /\b(?:pric|amount|value|proceeds|currenc|denominat|convert|conversion|translat|exchange\s+rate|quoted|paid)/i;
/** "Denominated in", "currency is", "price:", "converted from USD to", right before a code. */
const CURRENCY_BEFORE =
  /\b(?:in|(?:sold|bought|purchased|acquired|disposed\s+of|paid|settled)\s+for|currency(?:\s+(?:is|was))?|(?:prices?|amounts?)(?:\s+(?:(?!(?:for|of|by)\b)\w+\s+){0,5}?(?:is|are|was|were))?)\s*:?\s*$/i;
const CONVERSION_BEFORE =
  /\b(?:(?:converted|translated|conversion|rate)\s+(?:\w+\s+){0,4}?(?:from|to|into|of|between)|USD\s+(?:to|into|per|for\s+each|and))\s+(?:the\s+)?$/i;
const CURRENCY_AFTER = /^\s+(?:(?:to|into|per|and)\s+(?:the\s+)?USD\b|(?:(?:exchange|conversion)\s+rate|currency|equivalent)\b)/i;

/**
 * Whether a three-letter code in a note is a currency: beside a figure, in a
 * pair, or in words that say so. COP is ConocoPhillips' ticker as well as
 * Colombia's peso, and "sold for COP" can be the company.
 */
function isCurrency(code: string, before: string, after: string): boolean {
  if (FIGURE_AFTER.test(after)) return true;
  if (COMPANY_AFTER.test(after)) return false;
  if (/(?:\d|\bone)\s?$/i.test(before)) return true;
  const pair = /^\s?\/\s?([A-Z]{3})\b/.exec(after) ?? /\b([A-Z]{3})\s?\/\s?$/.exec(before);
  if (pair) return ISO_CURRENCIES.has(pair[1]!);
  // "Local currency price (HKD)" names it as "price HKD" does.
  const sentence = before
    .split(/[.;](?!\d)/)
    .at(-1)!
    .replace(/\(\s*["\u201c]?$/, " ");
  // "CAD." and "Represents CAD." say no more than the currency.
  if (/^\s*(?:represents?\s*)?$/i.test(sentence) && /^\s*(?:[.;]|$)/.test(after)) return true;
  if ((NAME_AFTER.test(after) && !PRICE_WORD_AFTER.test(after)) || (HELD_IN.test(sentence) && !MONEY_WORDS.test(sentence))) return false;
  return (
    (CURRENCY_BEFORE.test(sentence) &&
      // "Sold at $10.50 for COP" is ConocoPhillips.
      (code !== "COP" || !/\bfor\s*$/i.test(sentence) || /\bColombia/i.test(before + after))) ||
    // "Converted into COP" can also be a merger's.
    (CONVERSION_BEFORE.test(sentence) && /\bUSD\b|\b(?:price|amount|exchange\s+rate)/i.test(sentence + after.split(/[.;](?!\d)/)[0])) ||
    CURRENCY_AFTER.test(after)
  );
}

/**
 * A note ready to be read for currencies: each named one as its code, and no
 * other capitals that look like one; dollars as USD; no digits that are not
 * an amount. A dollar sign keeps its letters (HK$43.68): `coded` reads those.
 */
function priceText(notes: string): string {
  let text = notes
    .replace(USD_TEXT, " USD ")
    .replace(PEOPLE, "_")
    .replace(/\bC(?:dn|DN|an|AN)\.?\$/g, "CDN$")
    .replace(/\b[A-Za-z]{3}(?=\$)/g, (code) => (FIGURE_CODES.has(code.toUpperCase()) ? code.toUpperCase() : code))
    .replace(YEAR_ALONE, " YEARS_AGO ")
    .replace(NOT_AMOUNTS, " _ ")
    // "GBP13.3054": the code reads as one only when spaced from its figure.
    .replace(/\b([A-Z]{3})(?=\d)/g, "$1 ");
  text = text.replace(/\b(?:[A-Z]{3}|Cdn)\b/g, (word, at: number) => {
    if (word === "USD" || text.startsWith("CDN$", at)) return word;
    const code = OTHER_CODES[word.toUpperCase()] ?? word;
    if (!ISO_CURRENCIES.has(code)) return word;
    return isCurrency(code, text.slice(0, at), text.slice(at + 3)) ? code : word.toLowerCase();
  });
  for (const [code, names] of NAMES) text = text.replace(names, ` ${code} `);
  return text.replace(COUNTS, " _ ").replace(/\s+/g, " ");
}

/** What "denominated in" can name that is no currency: securities, cash, plain dollars. */
const NO_CURRENCY = String.raw`(?!USD\b|(?:(?!(?:per|for|at|to|and|by)\b)[\w'\u2019-]+\s+){0,6}?(?:shares?|stock|units?|common|options?|warrants?|AD[RS]s?|securities|cash|dollars)\b)`;
const UNFAMILIAR = new RegExp(
  [
    String.raw`\b(?:local|foreign|domestic)\s+currenc(?:y|ies)\b`,
    String.raw`\b(?:currency|denomination)\s*(?:is|:|=)\s*${NO_CURRENCY}\S+`,
    String.raw`\bdenominated\s+in\s+${NO_CURRENCY}\S+`,
    String.raw`\b(?:monetary\s+units?|francs?|rupees?|pesos?|riyals?|dirhams?|rubles?|roubles?|ringgit|baht|rupiah|kroner|krona|kronor|zloty|forints?|Vietnamese\s+dong)\b`,
  ].join("|"),
  "i",
);

/** The currencies a `coded` text names, in the order of `CURRENCIES`, then others by their code. */
function currenciesIn(text: string): string[] {
  const codes = new Set(text.match(/\b[A-Z]{3}\b/g));
  return [
    ...CURRENCIES.map(([code]) => code).filter((code) => codes.has(code)),
    ...[...codes].filter((code) => code !== "USD" && !FIGURE_CODES.has(code) && ISO_CURRENCIES.has(code)),
  ];
}

/** The currency a `priceText` names, or UNKNOWN for one it does not name. */
function namedCurrency(text: string): string | null {
  // A Taiwan company's note may name it by the sign alone.
  const [known] = currenciesIn(text.replaceAll("NT$", " TWD "));
  // A declared non-dollar denomination must not become dollars merely
  // because its name or code is unfamiliar. Require monetary evidence:
  // "reported in Column 4" and "expressed in the table" name locations,
  // not currencies. Retain the exact denomination words in the footnotes.
  return known ?? (UNFAMILIAR.test(text) ? "UNKNOWN" : null);
}

/**
 * A dollar sign of another currency, written as one (C$0.80, A$33.56,
 * CDN$1.00). In capitals and joined to the sign: "a $10.00 price", "Series A
 * $25.00 preferred" and "the Issuer's $12.00 offering" are plain dollars.
 */
const FOREIGN_DOLLAR_SIGN = /(?<![\w'\u2019])(?:NT|C|CA|CDN|CAD|A|AU|R|HK|S|NZ|MX|AR)\$/;
/** The currency each foreign dollar sign is. */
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
const DOLLAR_SIGNED = new Set([...Object.values(DOLLAR_SIGNS), "CLP", "COP"]);

/** Another currency than dollars that a `priceText` gives, by name, code or dollar sign. */
function foreignCurrency(text: string): string | null {
  const named = namedCurrency(text);
  if (named !== null) return named;
  const sign = FOREIGN_DOLLAR_SIGN.exec(text)?.[0];
  return sign ? (DOLLAR_SIGNS[sign.slice(0, -1)] ?? "UNKNOWN") : null;
}

const ASIDE_SENTENCE = /^[\W_]*(?:[A-Za-z]\S*[^A-Za-z]+){3}[A-Za-z]|^[\W_]*(?:currency|reported|stated|shown|expressed)\b/i;
/** "At NZ$1.42 per dollar", "one dollar bought": beside another currency, the US one. */
const RATE_DOLLAR = /(?<=\b(?:per|one|to the) )dollars?\b(?! (?:amount|value))/gi;
/** A `priceText` with the dollar signs of other currencies as codes too, each spaced from its figure. */
function coded(price: string): string {
  const text = foreignCurrency(price) ? price.replace(RATE_DOLLAR, "USD") : price;
  return (
    text
      .replace(new RegExp(FOREIGN_DOLLAR_SIGN, "g"), (sign) => ` ${DOLLAR_SIGNS[sign.slice(0, -1)]} `)
      // "(CAD)" and "(weighted average)" belong to their sentence; "(The
      // day's high was ...)" at its end tells of something else.
      .replace(/\(([^()]*)\)/g, (bracketed, inside: string) => (ASIDE_SENTENCE.test(inside) ? bracketed : ` ${inside} `))
      .replace(/\(([^()]*)\)(?=\s*(?:[.;,(]|$|[A-Z]))/g, "; $1; ")
      .replace(/[()]/g, " ")
      .replace(/(?:\s*;)+(?=\s*[.;])/g, "")
      .replace(/\s+/g, " ")
      .replace(/\b([A-Z]{3}) \1\b(?!\s?\/)/g, "$1")
      .replace(/\b([A-Z]{3}) ?\$/g, (match, code: string) => (ISO_CURRENCIES.has(code) ? `${code} ` : match))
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

/** An amount of money a note gives. */
interface Amount {
  /** A currency code, "$" for a plain dollar sign, null for bare figures. */
  currency: string | null;
  low: number;
  high: number;
  /**
   * What the words beside it say it is: the sale or purchase price itself, a
   * price of something else (an exercise, a cost, an earlier offering), or
   * nothing.
   */
  role: "price" | "other" | null;
  /** Of a price: whether the shares were sold or bought at it. */
  trade: "sale" | "purchase" | null;
  /** Its sentence tells of the trade and nothing else (`tellsTheTrade`), so its price is the trade's. */
  plain: boolean;
}

type Role = Pick<Amount, "role" | "trade">;

/** The words a sentence about the trade is written in, beside names, dates and figures. */
const TRADE_WORDS = new Set(
  `a an the these those this all each of in on at for from to by and or per with as was were is are has have been being be its their such which that between through via
  share shares stock common ordinary class subordinate voting restricted limited unit units security securities ads adss adr adrs cdi cdis cpo cpos sdr sdrs bdr bdrs receipt receipts depositary american interests
  sold sell sale sales selling disposed disposition disposal purchased purchase purchases bought buy acquired acquisition executed effected transacted transaction transactions trade trades traded multiple several single one two separate various block blocks lot lots open market broker brokers private placement public offering issuer issuers company companys
  price prices average averages weighted volume mean range ranges ranging ranged inclusive approximately about equal equals represents representing represent reflects reflecting paid received given originally amount amounts figure figures consideration presented represented stated shown shows given expressed translated derived calculated filing
  denominated currency reported column table note herein here above reporting person persons by through trust exclusive excluding any fees commissions commission
  made carried out conducted settled filled converted into using based upon rate rates conversion equivalent foreign bank noon daily
  day days date dates respectively exchange toronto tsx tsxv venture london euronext paris hong kong tokyo australian asx jse tel aviv oslo bors stockholm copenhagen nasdaq nyse six swiss mexican taiwan korea singapore shanghai
  usd dollars`.split(/\s+/),
);
/** VTMX's notes: "EXERCISE PRICE REPREESNTS A PER ORDIANRY SHARE SALE PRICE OF MXN$60.52", with no exercise. */
const PER_SHARE_SALE = /^\W*(?:_\s*)?e?xercise\s+price\s+re\w+\s+a\s+per\s+ord\w+/i;

/**
 * Whether a sentence tells of the trade and nothing else. A note can tell of
 * any number of other prices (a takeover offer, a rights issue, the day's
 * high): only a sentence without a word of anything else is taken to give the
 * price paid.
 */
function tellsTheTrade(sentence: string): boolean {
  const words = sentence.replace(PER_SHARE_SALE, "").match(/[A-Za-z][\w'\u2019]*/g);
  const mixed = /[a-z]{2}/.test(sentence);
  return (words ?? []).every(
    (word, index) =>
      TRADE_WORDS.has(word.toLowerCase().replace(/['\u2019]/g, "")) ||
      ISO_CURRENCIES.has(word) ||
      // A name: "of Kidoz Inc.", "on the Bolsa de Valores".
      (mixed && index > 0 && /^[A-Z]/.test(word) && word !== "YEARS_AGO"),
  );
}

interface Reading {
  amounts: Amount[];
  /** Dollars per unit of each other currency, as the note's rates can be read; empty for a rate without a figure. */
  rates: Map<string, number[]>;
  /** The other currencies named for the price itself, in words rather than beside a figure. */
  pricedIn: Set<string>;
  /** Whether a currency is named so for anything at all, a dividend or a cost too. */
  named: boolean;
}

/**
 * Sentence ends: "Kidoz Inc. at CAD 0.31" and "9.68 per share" go on. A stop
 * with a space before it follows a currency written as its code.
 */
const SENTENCE = /;\s+|(?<=\s)\.+\s+|\.+\s+(?=[A-Z_("'\u201c$])|\.+\s*$/;

/**
 * Words that give an amount to something other than the price the shares went
 * for. The first kind holds for the rest of the sentence: "the closing price
 * on the day the shares were sold", "had previously sold shares at".
 */
const ELSEWHERE = String.raw`aggregate\s+of|(?:aggregate|total|gross|net)\s+(?:\w+\s+){0,2}?(?:pric|consideration|amount|value)\w*|(?:clos|open)(?:ed|ing)\b(?:\s+(?:\w+\s+)?pric\w*)?|(?:market|reference|benchmark|listing|record|book|quoted|tender|redemption|target|limit|grant)\s+(?:market\s+)?(?:pric|valu)\w*|hurdle|floor|ceiling|trigger|threshold|quoted|valued|worth|fair\s+value|costs?(?:\s+bas[ie]s)?|tax\s+basis|tranche|(?:prior|previous|earlier|subsequent|future|later|historic\w*)\b(?!\s+to\b)|(?:last|next)\s+(?:reported|traded|sales?|offering|placement|round|tranche|price)|initial\s+(?:public\s+)?offering|IPO|YEARS_AGO|(?:previously|originally|initially|formerly)\b(?!\s+(?:disclosed|reported|announced|filed|denominated|stated|expressed))|had\s+(?:been\s+)?(?:purchased|bought|acquired|sold|paid)|exceed\w*|reach\w*|at\s+least|would|could|might|may|will|shall|if`;
const EXERCISE = String.raw`(?:exercise|strike|conver(?:sion|ted)|warrant|option)\s+pric\w*|exercisable|convertible`;
const ASIDE = String.raw`proceeds|exercis\w*|vest\w*|dividends?|commissions?|fees?|tax(?:es)?|loans?|salary|bonus|principal|debentures?|notes?|warrants?|options?|grant\w*|award\w*`;
const TRADE_WORD = String.raw`sold|disposed\s+of|sells?|selling|sales?|bought|buys?|purchas\w*|repurchas\w*|acqui\w*|subscri\w*|executed|transact\w*|effected|traded|paid|withheld|released`;
/** "The CHF price in the prior month was". */
const PRICE_ELSEWHERE = new RegExp(String.raw`^\s*prices?\s(?:.*\s)?(?:${ELSEWHERE})\b`, "i");
const CUES = new RegExp(
  String.raw`\b(?:(?<phrase>(?:sold|bought|purchased|acquired|executed)\b(?:(?!\bat\b)[^.;,]){0,80}\bat\s+(?:the|an?|its)\s+(?:then\s+)?(?:closing|market|prevailing|offering|issue|placing|subscription)\s+(?:market\s+)?pric\w*|(?:sales?|selling|purchase|disposal|disposition|share|transaction|execution)\s+prices?)|(?<elsewhere>${ELSEWHERE})|(?<exercise>${EXERCISE})|(?<aside>${ASIDE})|(?<trade>${TRADE_WORD})|(?:(?<before>[\w-]+)\s+)?prices?|(?<says>weighted\s+average|rang(?:ed|es|ing)|equals?|equivalent|represent\w*|reflects?))\b`,
  "gi",
);
/** "The price", "at a price", "EUR price": another word before it makes it a price of its own kind. */
const PLAIN_PRICE =
  /^(?:the|an?|at|this|that|such|each|its|their|of|and|or|in|same|following|for|with|which|average|weighted|reported|actual|unit|stock|trade|trading|exchange|acquisition|initial|single|original|approximate|[A-Z]{3})$/i;
const SOLD = /^(?:sold|sell|sale|dispos)/i;
const BOUGHT = /^(?:bought|buy|purchas|repurchas|acqui|subscri)/i;

/** What the words before an amount say it is, or null when they say nothing of it. */
function cueOf(text: string): Role | null {
  let held = 0;
  let role: Amount["role"] = null;
  let trade: Amount["trade"] = null;
  for (const { 0: words, groups } of text.matchAll(CUES)) {
    const { phrase, elsewhere, exercise, aside, before } = groups!;
    const other = elsewhere ? 3 : exercise ? 2 : aside ? 1 : 0;
    if (other) {
      held = Math.max(held, other);
      role = "other";
      continue;
    }
    trade = SOLD.test(words) ? "sale" : BOUGHT.test(words) ? "purchase" : trade;
    // "Vested shares were sold at" is the sale's price; "the exercise price
    // represents a per share sale price of" gives one too.
    if (phrase ? held > 2 : groups!.trade ? held > 1 : held > 0) continue;
    if (phrase || groups!.trade || groups!.says || !before || PLAIN_PRICE.test(before)) {
      held = 0;
      role = "price";
    }
  }
  return role && { role, trade: role === "price" ? trade : null };
}

const CLAUSE = /[,;:]|\b(?:and|but|while|whereas|with|which|that|where)\b/i;
/** What a clause is about, by its first noun: "the proceeds of the sale were converted" is no price. */
const SUBJECTS =
  /\b(?:(?<other>(?:(?:sales?|net|gross|aggregate|total)\s+)*proceeds|(?:aggregate|total)\s+(?:\w+\s+){0,2}?(?:prices?|amounts?|values?|consideration)|(?:prior|previous|earlier|subsequent|future|later|other)\s+(?:sales?|purchases?|transactions?|trades?|offerings?|placements?|prices?)|(?:average\s+|total\s+|aggregate\s+)*costs?|(?:cost|tax)\s+basis|(?:financial\s+)?(?:statements?|results|accounts)|salary|compensation|bonus|funds|cash|dividends?\b(?!\s+(?:were\s+)?reinvest)|loans?|(?<!\bplease\s)notes?|debentures?|commissions?|fees?|taxes|market\s+(?:value|capitali[sz]ation)|tranche|hurdle)|(?<exercise>(?:options?\s+|warrants?\s+)?(?:exercise|strike|conversion|warrant)\s+prices?|exercis\w+|warrants?|(?:stock\s+)?options?)|(?:\w+\s+)?prices?|amounts?|values?|consideration|figures?|shares?|stock|units?|securities|AD[RS]s?|CDIs?|SDRs?|sales?|purchases?|transactions?|trades?)\b/i;

/** "The award value", "the bid price": a word of something else than the trade beside the noun. */
function isOfAnother(clause: string, { 0: noun, index }: RegExpExecArray) {
  const words = clause.slice(0, index + noun.length).match(/[\w'\u2019-]+/g);
  const word = words?.at(-2) ?? "";
  return /^(?!closing$|market$)[a-z]/.test(word) && !tellsTheTrade(word);
}

function subjectOf(text: string, strict = true): "price" | "exercise" | "other" | null {
  for (const clause of text.split(CLAUSE).reverse()) {
    const match = SUBJECTS.exec(clause);
    if (!match) continue;
    if (match.groups!.exercise) return "exercise";
    return match.groups!.other || (strict && isOfAnother(clause, match)) ? "other" : "price";
  }
  return null;
}

const CONVERSION_OF = /\b(?:converted|translated|conversion)\b(?:(?!\b(?:into|to|in)\b|[;:]|\.\s|,\s*(?:and|but|while|whereas)\b).)*$/i;
const PER_UNIT_AFTER = /^\s*(?:per|a|each|\/)\s+(?:[\w'\u2019-]+\s+){0,5}?(?:shares?|units?|stock|AD[RS]s?|[BC]D[IR]s?|SDRs?|CPOs?)\b/i;
const OTHER_AFTER = /^\s*(?:per\s+(?:warrant|option)|(?:exercise|strike|conversion|warrant|hurdle|cost|principal)\b)/i;
/** What ends the figures of a rate: "0.80829 giving a USD price of $77.232". */
const RATE_END = new RegExp(String.raw`\b(?:pric\w*|${TRADE_WORD}|giving|resulting|equivalent|correspond\w*|proceeds|cost|exercis\w*|was\s+used)\b`, "i");
/** Between two figures, that one is worth the other: "C$1.38 = US$1", "US$1 to NIS 3.1". */
const WORTH =
  /^(?:=|:|-|\/|to|into|per|for(?:\s+(?:each|every|one))?|(?:is|was|were|are)(?:\s+(?:worth|equal\s+to|equivalent\s+to))?|equals?|equal(?:l?ed|\s+to)|equivalent\s+to|buys|bought|and|against|or)$/i;
/** "An exchange rate", "USD/CAD was", "one CLP bought". */
const USD_PRICE_OF = /\bUSD\s+(?:price|amount|equivalent|value)\b(?:\s+per\s+\w+)?(?:\s+(?:of|is|was))?\s*$/;
const RATE_WORD = /\b(?:rates?|FX)\b|\b[A-Z]{3}\s?\/\s?[A-Z]{3}\b(?=\W*(?:was|is|at|of|_|\d))|\b(?:[Oo]ne|ONE)\s+[A-Z]{3}\s+[A-Za-z]+\b/;
const PRICES_FROM = /\b(?:pric|denominated)\w*\b(?:[^.;]|\.(?=\d))*?\b(?:rang\w+(?:\s+(?:from|of|between))?|from|between|of)\s*$/i;
/** How far apart the ends of a range of prices are, where neither or one is marked as money. */
const PRICE_SPREAD = 1.25;

/** Whether a figure is one a currency's rate against the dollar could be, either way round. */
const rateSized = (value: number, currency: string | undefined) => !currency || traded(value, currency) || traded(1 / value, currency);

/**
 * The amounts a `coded` text states, sentence by sentence: single figures
 * with their currency, and ranges ("from HKD 43.68 to HKD 44.44", "$465 to
 * $465.5 TWD"), which take the currency either end names. Two figures
 * without one are a range only where the words say prices and they lie close
 * together. The figures of an exchange rate are kept apart: they are no price.
 */
function readNote(text: string): Reading {
  const foreign = currenciesIn(text);
  const amounts: Amount[] = [];
  const rates = new Map<string, number[]>();
  const pricedIn = new Set<string>();
  // "Local currency price": in another one, whichever it is.
  let named = UNFAMILIAR.test(text);
  const trades = new RegExp(String.raw`\b(?:${TRADE_WORD})\b`, "i").test(text);
  const rate = (currency: string, value: number | null) => {
    const known = rates.get(currency) ?? [];
    // A note can invert its rate ("USD 1.00 = CAD 0.705"): both ways are read.
    if (value) known.push(...[value, 1 / value].filter((one) => traded(one, currency)));
    rates.set(currency, known);
  };
  for (const sentence of text.split(SENTENCE)) {
    const here = currenciesIn(sentence);
    const plain = tellsTheTrade(sentence);
    const found = [...sentence.matchAll(/(?:([A-Z]{3}|\$)\s*)?(?<![\d.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+)(?:\s*([A-Z]{3})\b(?!\s*\d))?/g)].map(
      (match) => {
        const money = (code: string | undefined) => (code && (code === "$" || code === "USD" || ISO_CURRENCIES.has(code)) ? code : null);
        const before = money(match[1]);
        const after = money(match[3]);
        return {
          value: figure(match[2]),
          currency: before === "$" ? (after ?? before) : (before ?? after),
          start: match.index,
          end: match.index + (match[3] && !after ? match[0].lastIndexOf(match[3]) : match[0].length),
        };
      },
    );
    /** Where each figure read as money or a rate lies, to tell a currency named in words. */
    const spans: Array<[start: number, end: number]> = [];
    let last: Role | null = null;
    let from = 0;
    const rateWord = RATE_WORD.exec(sentence);
    const rateAt = rateWord ? rateWord.index + rateWord[0].length : -1;
    for (let at = 0; at < found.length; at++) {
      const one = found[at]!;
      const next = found[at + 1];
      const between = next ? sentence.slice(one.end, next.start).trim() : "";
      const other = (code: string | null) => (code && code !== "$" && code !== "USD" ? code : null);
      if (
        next &&
        one.currency !== next.currency &&
        (one.currency || next.currency) &&
        (one.value === 1 || next.value === 1) &&
        WORTH.test(between) &&
        (between === "=" || (one.currency && next.currency) || rateAt >= 0)
      ) {
        const currency = other(one.currency) ?? other(next.currency);
        if (currency) rate(currency, one.value === 1 ? next.value : one.value);
        spans.push([one.start, next.end]);
        from = next.end;
        at += 1;
        continue;
      }
      // "17.5 MXN per USD", "USD 0.00067 per ARS".
      const against =
        one.currency && /^\s*(?:per|for(?:\s+(?:each|every|one))?|=)\s*(?:the\s+|an?\s+)?([A-Z]{3})\b(?!\s*\d)/.exec(sentence.slice(one.end))?.[1];
      if (against && against !== one.currency && (against === "USD" || foreign.includes(against))) {
        const currency = other(one.currency) ?? other(against);
        if (currency) rate(currency, one.value);
        spans.push([one.start, one.end]);
        from = one.end;
        continue;
      }
      // "Exchange rate of USD 0.7182", "at the rate of 1.3806".
      const currency = other(one.currency) ?? here[0] ?? foreign[0];
      if (rateAt >= 0 && rateAt <= one.start && !RATE_END.test(sentence.slice(rateAt, one.start)) && (one.value === 1 || rateSized(one.value, currency))) {
        if (currency) rate(currency, one.value === 1 ? null : one.value);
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
      const end = range ? next.end : one.end;
      const after = sentence.slice(end, found[at + (range ? 2 : 1)]?.start);
      // "In euros at an average of 3.499 per share": a bare figure said to be
      // the price, beside its currency.
      const bare = !range && !one.currency;
      if (bare && !(here.length && PER_UNIT_AFTER.test(after))) continue;
      const cue = cueOf(before);
      // One dollar beside another currency is the unit of a rate, however it
      // is worded, unless the words say it is the price.
      if (one.value === 1 && !range && one.currency === "USD" && foreign.length && cue?.role !== "price" && !PER_UNIT_AFTER.test(after)) {
        spans.push([one.start, end]);
        continue;
      }
      const read: Role = OTHER_AFTER.test(after)
        ? { role: "other", trade: null }
        : (cue ??
          last ??
          (PER_UNIT_AFTER.test(after) || !/\w/.test(before + after)
            ? {
                role: cueOf(after)?.role === "other" ? "other" : "price",
                trade: null,
              }
            : { role: null, trade: null }));
      if (bare && read.role !== "price") continue;
      last = read;
      // "Giving a USD price of $77.232".
      if (one.currency === "$" && USD_PRICE_OF.test(before)) one.currency = "USD";
      const named = range ? [one.currency, next.currency].filter((code) => code) : [one.currency];
      amounts.push({
        currency: named.find((code) => code !== "$") ?? named[0] ?? null,
        low: range ? Math.min(one.value, next.value) : one.value,
        high: range ? Math.max(one.value, next.value) : one.value,
        plain,
        ...read,
      });
      spans.push([one.start, end]);
      from = end;
      if (range) at += 1;
    }
    for (const { 0: code, index } of sentence.matchAll(/\b[A-Z]{3}\b/g)) {
      if (!foreign.includes(code)) continue;
      if (spans.some(([start, end]) => index >= start && index < end)) continue;
      const before = sentence.slice(0, index);
      if (
        /^\s*\/\s*[A-Z]{3}\b|^\s*(?:to\s+USD\s+)?(?:(?:foreign|exchange|conversion|FX)\s+)*rates?\b/i.test(sentence.slice(index + 3)) ||
        /(?:\b[A-Z]{3}\s?\/|\bone)\s*$/i.test(before) ||
        /\brates?\b(?:(?!\b(?:pric\w*|sold|purchas\w*)\b).)*$/i.test(before.split(CLAUSE).at(-1)!)
      )
        rate(code, null);
      // "The conversion of EUR to USD" names what the price came from.
      else if (!CONVERSION_OF.test(before)) {
        named = true;
        const subject = subjectOf(before);
        const after = sentence.slice(index + 3).split(CLAUSE)[0]!;
        // An option line's only price is its exercise price.
        if (subject !== "other" && !(subject === "exercise" && trades) && !PRICE_ELSEWHERE.test(after)) pricedIn.add(code);
      }
    }
  }
  return { amounts, rates, pricedIn, named };
}

/** Up to 120 characters on the way to a destination, none of which names one. */
const SOURCE = String.raw`(?:(?!\b(?:to|into)\b).){1,120}?`;
const INTO = String.raw`(?:into|to|in)\s+(?:(?:its|their|the|an?)\s+)?`;
const FOR_THIS_FORM = String.raw`(?:\s+(?:here|herein|above|below|for\s+convenience(?:\s+only)?|for\s+the\s+purposes?\s+of\s+this\s+\w+|in\s+(?:the|this)\s+\w+(?:\s+_)?))?`;
/**
 * A note that says the price was put into dollars, or is reported in them
 * ("translated from New Taiwan dollars, NT$2,330, at the rate of NT$32.592 to US$1"). Matched on `coded` sentences.
 */
const PUT_INTO_DOLLARS = [
  // "Converted into its USD equivalent", "translated for convenience only
  // into USD", "expressed here in USD", "converted from AUD 60.34 to USD".
  String.raw`\b(?:converted|translated|expressed)\b${FOR_THIS_FORM}(?:\s+from\s+${SOURCE})?\s+${INTO}USD\b`,
  // "A convenience conversion of the BRL price into USD", "conversion from MXN into USD".
  String.raw`\bconversion\s+(?:of|from)\s+${SOURCE}\s+(?:in)?to\s+USD\b`,
  // "The USD equivalent of ARS 1,494", "USD is the equivalent of the sales price".
  String.raw`\bUSD\s*(?:equivalent\s+of|(?:is|are)\s+the\s+equivalent\b)|\b(?:is|are|as|its|their)\s+(?:the\s+)?USD\s+equivalent\b`,
  // "The USD amount reported", "the USD price was derived from a CAD price of".
  String.raw`\bUSD\s+(?:amounts?|prices?|values?)\s+(?:reported|shown|presented|stated|(?:is|are|was|were)\s+(?:derived|calculated|converted|translated))\b`,
].map((source) => new RegExp(source, "gi"));
/** Said with another currency named beside it, a price reported in dollars was put into them. */
const REPORTED_IN_DOLLARS = [
  // "Presented in the table in USD", "represented here in USD".
  String.raw`\b(?:reported|presented|represented|stated|shown)\b${FOR_THIS_FORM}\s+in\s+USD\b`,
  // "This represents the price in USD", "share price denominated in USD".
  String.raw`\b(?:prices?|amounts?)\b(?:\s+(?!(?:not|from|to|into)\b)[\w-]+){0,6}?\s+in\s+USD\b`,
].map((source) => new RegExp(source, "gi"));
/** A rate said to be the one applied to the price, whichever way round it is written. */
const RATE_APPLIED = [
  // "For purposes of this Form 4, a conversion rate of BRL 5.4 for each USD 1 was used".
  /^(?=.*(?:\bpurposes?\s+of\b|\bhere(?:in)?\b|\breport(?:ed|ing)?\b|\bpric|\bappl))(?=.*(?:\bUSD\b|\$)).*\b(?:conversion|exchange|FX)\s+rate\b.*\b(?:used|applied)\b/i,
  // "Converted based on the exchange rate (CDN$1.36=US$1)", "converted from a price of $0.88 using a rate".
  /\bconverted\b(?:\s+from\b.{1,80}?)?\s+(?:based\s+(?:up)?on|using|at|by)\b(?=.*\brates?\b)(?=.*(?:\bUSD\b))/i,
];
/** All a note says of a price: "Based upon the exchange rate of 1.00 GBP to 1.26 USD". */
const BASED_ON_RATE =
  /^\W*(?:(?:[\w-]+\s+){0,5}prices?\s+)?(?:(?:is|are|was|were)\s+)?(?:based\s+(?:up)?on|calculated\s+using|using|reflects?)\s+(?:the|an?)\s+(?:[\w-]+\s+){0,4}?(?:exchange|conversion)\s+rate\b(?=.*\bUSD\b)/i;
/**
 * "Translated from TWD", "converted from the sale price of CAD 0.80 using":
 * from a currency, which only dollars can be put into on a Form 4. A
 * "conversion price from" is a convertible's, not a currency's.
 */
const CONVERTED_FROM = /\b(?:converted|translated|conversion)\s+(?:(?!price\b)\w+\s+){0,2}?from\s+/gi;
/** Where the currency after "from" ends: at its destination, the rate, a comma, or the sentence's end. */
const FROM_END = /,(?!\d{3})|[.;](?!\d)|\b(?:to|into|at)\b/i;
const NO_CURRENCY_SOURCE = /\b(?:denominated|loans?|notes?|debentures?|warrants?|preferred)\b/i;
const FOR_TAX = /\bfor\s+(?:tax|accounting|bookkeeping)\s+purposes\b/i;
const NOT_CONVERTED =
  /\b(?:not|never)\s+(?:\w+\s+){0,2}?(?:converted|translated|expressed|reported|stated|shown|presented|in\s+USD)\b|\b(?:will|would|may|might|should|could|can)\s+(?:be\s+)?(?:converted|translated|expressed)\b/i;
/** "Converted from USD to CAD", "converted to a CAD amount". */
const INTO_ANOTHER =
  /\b(?:converted|translated|expressed|conversion)\b(?:\s+(?!(?:rate|price)\b)[\w.,-]+){0,8}?\s+(?:into|to|in)\s+(?:(?:its|their|the|an?)\s+)?(?!USD\b)([A-Z]{3})\b(?!\s*1(?:\.0+)?\b)/gi;
/** "The price is in CAD", "represents CAD", "all prices are expressed in CAD": of the reported price itself. */
const PRICE_IS_IN =
  /(?:\b(?:prices?|amounts?|values?)\b(?:\s+(?!(?:not|from|to|into|denominated)\b)[\w-]+){0,8}?\s+(?:is|are|was|were|reflects?)\b(?:\s+(?:all|also|expressed|stated|reported|shown|given|presented|listed|here|herein|above))*\s+(?:in\s+)?|\brepresents?\s+(?:a\s+price\s+in\s+)?|\b(?:reported|stated|expressed|shown|presented)\s+in\s+)([A-Z]{3})\b(?!\s*[\d$])/gi;

interface Statements {
  /** The price was put into dollars. */
  converted: boolean;
  /** It was, or is reported in them. */
  dollars: boolean;
  /** Words of dollars that may be the price's, or another's. */
  unclear: boolean;
  /** The price has not been converted. */
  denied: boolean;
  /** The reported price is in another currency, in so many words, or was put into one. */
  another: boolean;
  /** The currency the price was converted from, where the note says so. */
  from: string | null;
}

/** Where a foreign company's receipts trade in dollars: "the price of the ADSs is in USD". */
const US_MARKET = /\b(?:AD[RS]s?|New York|NYSE|Nasdaq)\b/i;

/** "It was", "these have then been": of whatever the sentence before tells of. */
const PRONOUN_ALONE = /^\W*(?:it|they|this|these|both|all)(?:\s+(?:is|are|was|were|has|have|had|been|being|then|also|each|all|both))*\W*$/i;

/** What a note says, in words, of the currency its price is reported in. */
function statements(text: string, reported: number | null, { amounts, pricedIn, named }: Reading): Statements {
  const said: Statements = {
    converted: false,
    dollars: false,
    unclear: false,
    denied: false,
    another: false,
    from: null,
  };
  // An option line's price is its exercise price, where nothing else is named.
  const ofTrade =
    pricedIn.size > 0 ||
    text.split(SENTENCE).some((sentence) => currenciesIn(sentence).length > 0 && !/\b(?:exercis\w*|strike|rates?)\b/i.test(sentence)) ||
    amounts.some(({ role, currency }) => role === "price" && currency && currency !== "$" && currency !== "USD");
  // Beside a currency named for the price, a conversion of anything else is
  // not the price's: "the warrants", "the advance".
  const about = (text: string) => {
    const subject = subjectOf(text, named);
    return subject === "other" || (subject === "exercise" && ofTrade) ? false : subject;
  };
  /** The sentence before the one read. */
  let previous = "";
  /** Null where the words are of a price, but the clause tells of more than the trade: "prices on earlier forms". */
  const ofPrice = (before: string, match = ""): boolean | null => {
    const subject = about(before + match);
    if (subject === false) return false;
    if (subject === "exercise" || (!named && (!ofTrade || subject === "price"))) return true;
    const clauses = (before + match).split(CLAUSE).filter((clause) => /\w/.test(clause));
    const clause = clauses.at(-1) ?? "";
    if (clauses.length === 1 && previous && PRONOUN_ALONE.test(clause)) return tellsTheTrade(previous) && !US_MARKET.test(previous) ? true : null;
    if (tellsTheTrade(clause) && !US_MARKET.test(clause)) return true;
    return subject === "price" ? null : false;
  };
  const isAnother = (code: string | undefined) => !!code && code !== "USD" && ISO_CURRENCIES.has(code);
  let rateApplied = false;
  let onlyRate = false;
  const sentences = text.split(SENTENCE);
  for (const [at, sentence] of sentences.entries()) {
    previous = sentences[at - 1] ?? "";
    if (FOR_TAX.test(sentence)) continue;
    if (NOT_CONVERTED.test(sentence)) {
      const at = NOT_CONVERTED.exec(sentence)!.index;
      if (ofPrice(sentence.slice(0, at))) said.denied = true;
      continue;
    }
    for (const match of sentence.matchAll(INTO_ANOTHER)) if (isAnother(match[1]) && ofPrice(sentence.slice(0, match.index))) said.another = true;
    for (const match of sentence.matchAll(PRICE_IS_IN)) if (isAnother(match[1]) && ofPrice(sentence.slice(0, match.index), match[0])) said.another = true;
    const inDollars = (patterns: RegExp[], ofItself: boolean) =>
      patterns.some((pattern) =>
        [...sentence.matchAll(pattern)].some(({ 0: words, index }) => {
          if (givesOther(sentence.slice(index + words.length), reported)) return false;
          const its = ofPrice(sentence.slice(0, index), ofItself ? words : "");
          said.unclear ||= its === null;
          return its;
        }),
      );
    if (inDollars(PUT_INTO_DOLLARS, false)) said.converted = true;
    if (inDollars(REPORTED_IN_DOLLARS, true)) said.dollars = true;
    for (const match of sentence.matchAll(CONVERTED_FROM)) {
      const rest = sentence.slice(match.index + match[0].length).slice(0, 120);
      const end = FROM_END.exec(rest);
      const words = rest.slice(0, end?.index ?? 60);
      const [source] = currenciesIn(words);
      const unnamed = !source && namedCurrency(words);
      if (!source && !unnamed) continue;
      if (NO_CURRENCY_SOURCE.test(words)) continue;
      const its = ofPrice(sentence.slice(0, match.index));
      said.unclear ||= its === null;
      if (!its) continue;
      if (end && /^(?:to|into)$/i.test(end[0])) {
        const after = rest.slice(end.index + end[0].length).trimStart();
        // Into another currency, or a price moved within one.
        if (!/^USD\b/.test(after) && !/^(?:the\s+|its\s+|an?\s+)?USD\b/.test(after))
          if (namedCurrency(after.slice(0, FROM_END.exec(after)?.index ?? 40))) continue;
      }
      said.from ??= source ?? null;
      said.converted = true;
    }
    if (RATE_APPLIED.some((pattern) => pattern.test(sentence)) && sentence.split(CLAUSE).every((clause) => about(clause) !== false)) {
      const at = sentence.search(/\bconverted\b/i);
      const its = at < 0 || ofPrice(sentence.slice(0, at));
      said.unclear ||= its === null;
      rateApplied ||= its === true;
    }
    if (BASED_ON_RATE.test(sentence)) onlyRate = true;
  }
  // A rate can also have put a dollar price into the other currency.
  if ((rateApplied && !said.another) || (onlyRate && !pricedIn.size)) said.converted = true;
  said.dollars ||= said.converted;
  return said;
}

/** Whether dollars after "converted to USD" are another amount than the reported price: "converted to USD 7.25" beside 10. */
function givesOther(after: string, reported: number | null): boolean {
  const match =
    /^(?:\s+(?:equivalent|is|was|were|are|be|been|would|approximately|about|roughly|equal|equals|to|of|at|rang\w+|from|per|share))*\s*[:=]?\s*(?:USD\s*)?\$?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)(?:\s*(?:to|-|\u2013|and)\s*(?:USD\s*)?\$?\s*(\d[\d,]*(?:\.\d+)?))?/.exec(
      after,
    );
  if (!match || reported === null) return false;
  const low = figure(match[1]);
  const high = match[2] ? figure(match[2]) : low;
  return low !== 1 && !near(reported, Math.min(low, high), Math.max(low, high));
}

function figure(text: string | undefined): number {
  return text ? Number(text.replaceAll(",", "")) : 0;
}

/**
 * Whether an amount a note gives is the reported price, but for its rounding:
 * half a unit of the price's last digit, half a percent.
 */
function near(price: number, low: number, high: number, slack = 0.005): boolean {
  const digits = `${price}`.split(".")[1]?.length ?? 0;
  const room = Math.max(price * slack, 0.5000001 * 10 ** -Math.max(digits, 2));
  return price >= low - room && price <= high + room;
}
const states = ({ low, high }: Pick<Amount, "low" | "high">, price: number) => near(price, low, high);

/**
 * Below this distance from the note's amount, a price that is not quite it is
 * no conversion at an unstated rate: it can be the same price less a fee.
 */
const APART = 0.03;

/**
 * Whether the reported price is this foreign amount put into dollars: at a
 * rate the note states, or, when it states none, at one the currency has
 * traded at.
 */
function converts({ low, high }: Amount, currency: string, price: number, rates: readonly number[] | undefined): number | "plausible" | null {
  if (low <= 0) return null;
  if (rates?.length) return rates.find((rate) => near(price, low * rate, high * rate, 0.015)) ?? null;
  const range = RATE_RANGES[currency];
  if (!range || (price >= low * (1 - APART) && price <= high * (1 + APART))) return null;
  return price / high <= range[1] && price / low >= range[0] ? "plausible" : null;
}

/** The currency of a reported price, and what in its note settles it. */
function settle(text: string, price: number, said: Statements, reading: Reading): { currency: string; evidence: PriceEvidence } {
  const { amounts, rates, pricedIn } = reading;
  const foreign = currenciesIn(text);
  const UNSETTLED = { currency: "UNKNOWN", evidence: "unsettled" } as const;
  // "Pesos" alone are some country's, and written "$" too.
  const dollarSigned = !foreign.length || foreign.some((code) => DOLLAR_SIGNED.has(code));
  const equal = amounts.filter((amount) => states(amount, price));
  const known = [...rates.values()].flat();
  const usd = equal.filter(
    ({ currency, role, low }) =>
      (currency === "USD" || (currency === "$" && !dollarSigned)) &&
      // The note's exchange rate, given again: "one GBP fetched USD 1.47".
      (role || !known.includes(low)),
  );
  // "The price of $120.68 is in New Zealand dollars."
  const [named] = pricedIn;
  const signed = pricedIn.size === 1 && !said.dollars && DOLLAR_SIGNED.has(named!) ? named! : null;
  const own = equal.flatMap((amount) => {
    const code = amount.currency === "$" && amount.role !== "other" ? signed : amount.currency;
    return code && foreign.includes(code) ? [{ ...amount, currency: code }] : [];
  });
  /** The price itself in another currency: a bare range, or a plain "$" at a stated rate, is in the one named. */
  const given = amounts.flatMap((amount) => {
    const { currency } = amount;
    // Beside a currency named for the price, only a sentence that tells of
    // the trade alone can give the price that was put into dollars.
    if (amount.role !== "price" || currency === "USD" || (reading.named && !amount.plain)) return [];
    const codes = currency && currency !== "$" ? [currency] : foreign.filter((code) => !currency || (DOLLAR_SIGNED.has(code) && rates.get(code)?.length));
    return codes.map((code) => ({ ...amount, currency: code }));
  });
  const converted = given.flatMap((amount) => {
    const rate = converts(amount, amount.currency, price, rates.get(amount.currency));
    return rate && (rate !== "plausible" || amount.plain) ? [{ ...amount, rate }] : [];
  });
  const atRate = converted.filter(({ rate }) => rate !== "plausible");
  if (usd.length && own.length) {
    // The same figure in both says nothing; the price's own decides otherwise.
    const inUsd = usd.some(({ role }) => role !== "other");
    const inOwn = own.find(({ role }) => role !== "other");
    if (inUsd === !!inOwn || usd.some(({ low }) => own.some((amount) => amount.low === low))) return UNSETTLED;
    return inOwn ? { currency: inOwn.currency, evidence: "currency" } : { currency: "USD", evidence: "usd-amount" };
  }
  // Near a rate of one an amount and what it converts to look alike.
  const nearer =
    !own.some(({ low, high }) => near(price, low, high, 0)) && atRate.some(({ rate, low, high }) => near(price, low * Number(rate), high * Number(rate), 0));
  if (own.length && !nearer) {
    const itself = own.find(({ role }) => role === "price");
    const exact = own.some(({ low, high }) => near(price, low, high, 0));
    // Words that say dollars, beside a figure that says the other currency.
    if (said.dollars ? exact : !itself && converted.length) return UNSETTLED;
    if (!said.dollars) return { currency: (itself ?? own[0]!).currency, evidence: "currency" };
  }
  if (usd.length)
    // A dollar exercise price beside a sale in euros is not the sale's.
    return pricedIn.size && usd.every(({ role }) => role === "other") && !said.dollars ? UNSETTLED : { currency: "USD", evidence: "usd-amount" };
  // "The price is in yen", and one in euros that was put into dollars.
  const elsewhere = (code: string | null) => !!code && pricedIn.size > 0 && !pricedIn.has(code);
  if (said.dollars) return (said.another && !said.from) || elsewhere(said.from) ? UNSETTLED : { currency: "USD", evidence: "said-converted" };
  // Shares sold at one price and bought at another: a figure that only might
  // convert can be either's.
  const trades = new Set(amounts.flatMap(({ trade }) => trade ?? []));
  if (atRate.length || (converted.length && trades.size < 2))
    return said.denied || (said.another && !atRate.length) || converted.every(({ currency }) => elsewhere(currency))
      ? UNSETTLED
      : { currency: "USD", evidence: "price-converted" };
  // A price and a rate whose product is not the reported price: total
  // proceeds in the price column.
  if (said.unclear || given.some(({ currency }) => currency && rates.get(currency)?.length)) return UNSETTLED;
  return named && pricedIn.size === 1 ? { currency: named, evidence: "currency" } : UNSETTLED;
}

/** What a line's price notes say of the currency its price is in (null when they do not settle it), and what in them says so. */
export function readFiledPrice(note: string, price: number): { currency: string | null; evidence: PriceEvidence } {
  const plain = priceText(note);
  const text = coded(plain);
  const reading = readNote(text);
  const said = statements(text, price, reading);
  if (!foreignCurrency(plain)) return { currency: FORM4_CURRENCY, evidence: said.converted ? "said-converted" : null };
  const { currency, evidence } = settle(text, price, said, reading);
  return { currency: currency === "UNKNOWN" ? null : currency, evidence };
}

/** The currency a line's price is in; null when its notes do not settle it. */
export const filedPriceCurrency = (note: string, price: number) => readFiledPrice(note, price).currency;

/** The amounts a note gives, whatever they are of. */
export const notedAmounts = (notes: string) => readNote(coded(priceText(notes))).amounts;
/** Whether an amount a note gives is the reported price. */
export const statesPrice = states;
