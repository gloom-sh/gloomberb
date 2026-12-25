/**
 * The currency a Form 4 price is in, read from the notes it cites. The form
 * has no field for it: a foreign company's insiders write that a price is in
 * New Taiwan dollars, or was converted from Hong Kong ones.
 */

/** A Form 4 states its prices and values in US dollars unless its notes say otherwise. */
export const FORM4_CURRENCY = "USD";

/** Each currency, how a note names it in any case, and the dollars one unit has been worth since 2000, with room. */
const CURRENCIES: ReadonlyArray<readonly [code: string, names: RegExp, low: number, high: number]> = [
  ["TWD", /\b(?:New Taiwan|Taiwan) dollars?\b/, 0.025, 0.042],
  ["JPY", /\b(?:Japanese )?yen\b/, 0.004, 0.015],
  ["CNY", /\b(?:Chinese )?(?:yuan|renminbi)\b/, 0.1, 0.2],
  ["HKD", /\bHong Kong dollars?\b/, 0.12, 0.135],
  ["CAD", /\bCanadian dollars?\b/, 0.55, 1.15],
  ["AUD", /\bAustralian dollars?\b/, 0.42, 1.15],
  ["BRL", /\bBrazilian rea(?:ls?|is)\b/, 0.1, 0.75],
  ["EUR", /\beuros?\b|€/, 0.75, 1.7],
  ["GBP", /\b(?:British )?pounds?(?: sterling)?\b|£/, 0.95, 2.2],
  ["CHF", /\bSwiss francs?\b/, 0.5, 1.45],
  ["INR", /\bIndian rupees?\b/, 0.008, 0.03],
  ["KRW", /\b(?:South )?Korean won\b/, 0.0005, 0.0013],
  ["ARS", /\bArgentin(?:e|ian) pesos?\b/, 0.0003, 1.05],
  ["MXN", /\bMexican pesos?\b/, 0.03, 0.13],
  ["ZAR", /\bSouth African rand\b/, 0.04, 0.2],
  ["ILS", /\b(?:New )?Israeli (?:new )?shekels?\b/, 0.18, 0.37],
  ["CLP", /\bChilean pesos?\b/, 0.0007, 0.003],
  ["COP", /\bColombian pesos?\b/, 0.00015, 0.0007],
  ["SGD", /\bSingapore dollars?\b/, 0.5, 0.9],
  ["NZD", /\bNew Zealand dollars?\b/, 0.35, 0.95],
  ["SEK", /\bSwedish kron(?:a|or)\b/, 0.07, 0.19],
  ["NOK", /\bNorwegian kron(?:e|er)\b/, 0.07, 0.21],
  ["DKK", /\bDanish kron(?:e|er)\b/, 0.1, 0.22],
];
const CODES = new Set(["USD", ...CURRENCIES.map(([code]) => code)]);
/** The names, with the code a note can put after one: 'New Israeli Shekels ("ILS")'. */
const NAMES = CURRENCIES.map(([code, names]) =>
  [code, new RegExp(String.raw`(?:${names.source})(?:\s*\(\s*["\u201c]?(?!USD)\w{3}["\u201d]?\s*\))?`, "gi")] as const);
const DOLLARS = /\bU\.?\s*S\.?\s*(?:dollars?|\$|currency)|\bUSD(?![A-Za-z])(?:\s*\$)?|\bUnited States dollars?\b/gi;

/**
 * Another currency's dollar sign: capitals joined to it. "A $10.00 price",
 * "Series A $25.00 preferred" and "the Issuer's $12.00 offering" are dollars.
 */
const DOLLAR_SIGN = /(?<![\w'\u2019])(?:NT|C|CDN|CAD|A|AU|R|HK|S|NZ)\$/;
const DOLLAR_SIGNS: Record<string, string> = {
  NT: "TWD", C: "CAD", CDN: "CAD", CAD: "CAD", A: "AUD", AU: "AUD", R: "BRL", HK: "HKD", S: "SGD", NZ: "NZD",
};
/** The other currencies a plain "$" beside their name can stand for. */
const DOLLAR_SIGNED = new Set([...Object.values(DOLLAR_SIGNS), "MXN", "ARS", "CLP", "COP"]);

/** "Zheng Yuan", "An-Yen Hu", "Yuan and Bliss": people, not a currency. */
const PEOPLE = /(?<=\b(?!(?:Japanese|Chinese|In|Of|The)\b)[A-Z][a-z]+[ -])(?:Yuan|Yen)\b|\b(?<!(?:Japanese|Chinese)\s)(?:Yuan|Yen)(?= and [A-Z][a-z])/g;
/** Every code there is, but ALL and TOP, words in a Form 4, and XXX, a masked account. */
const ISO_CODES = new Set(Intl.supportedValuesOf("currency").filter((code) => !["ALL", "TOP", "XXX"].includes(code)));
/** Codes in use that are not ISO's. */
const OTHER_CODES: Record<string, string> = { NIS: "ILS", RMB: "CNY", CDN: "CAD" };

/** What ends a number: no digit, decimals or thousands after it. */
const NUMBER_END = String.raw`(?!\d|\.\d|,\d{3}(?!\d))`;
const MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?`;
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?\b${NUMBER_END}`;
const YEAR = String.raw`(?:19|20)\d\d\b${NUMBER_END}`;
const PLACE = String.raw`\d\w*(?:[-\u2013]\w+)*(?:\s?\(\w+\))*${NUMBER_END}`;
const AND = String.raw`\s*(?:,\s*(?:and|or)|,|&|-|\u2013|and|or|to|through)\s*`;
const CURRENCY_NAMES = CURRENCIES.map(([, names]) => names.source).join("|");
/** Digits that are never an amount paid: dates, rules and sections, times, percentages, par values. */
const NOT_AMOUNTS = new RegExp([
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
  // par value CHF 0.05, nominal value of 0.01 euros
  String.raw`\b(?:par|nominal)\s+value(?:\s+of)?\s*(?:(?:${CURRENCY_NAMES}|[a-z]{1,3})\s*)?[$\u20ac\u00a3]?\s*\.?\d+(?:[.,]\d+)*(?:\s*(?:${CURRENCY_NAMES}))?`,
].join("|"), "gi");
const SECURITIES = String.raw`(?:[Ss]hares?|SHARES?|[Ss]tock|AD[RS]s?|[Uu]nits?|[Oo]ptions?|[Ww]arrants?|[RP]SUs?|[Ss]ecurities)\b`;
/** A count of securities, "1,250 Class A ordinary shares", not a price "10.50 per share". */
const COUNT = String.raw`\d[\d,]*(?:\.\d+)?\s+(?:(?!(?:per|each|for|to|and|or|at|in|on|by|from|a|an|the|with|[A-Z]{3})\b)[\w'\u2019-]+\s+){0,5}${SECURITIES}`;
const COUNTS = new RegExp(String.raw`(?<![\w.,$]|\b[A-Z]{3}\s?\$?\s?)${COUNT}`, "g");

/** "CAD 0.55" and "CAD $0.55", not "COP 2,000 shares", "the COP 2014 Omnibus Plan" or "KMF 2020 LLC". */
const FIGURE_AFTER = new RegExp(String.raw`^\s?(?:\$\s?\.?\d|(?!${COUNT}|(?:19|20)\d\d\s(?:[A-Z][a-z]|LLC|L\.?P))\.?\d)`);
/** "COP common stock", "500 COP shares", "COP's dividend". */
const COMPANY_AFTER = new RegExp(String.raw`^['\u2019]s\b|^\s+(?:(?:[Cc]lass\s+\w+|[Cc]ommon|[Oo]rdinary|[Pp]referred|[Rr]estricted)\s+)*${SECURITIES}`);
/** "Set forth in the SVC Award": the code is a name's first word, unlike in "CAD Dollars". */
const NAME_AFTER = /^\s+[A-Z][a-z]/;
const PRICE_WORD_AFTER = /^\s+(?:dollars?|pesos?|euros?|pounds?|francs?|rupees?|shekels?|reais|currency|equivalent|exchange|conversion|per|to|into|and|or|on|at|for|using|based)\b/i;
/** "Shares in COP", "an interest in the RMB": of a company, not a currency. */
const HELD_IN = /\b(?:shares?|stock|interests?|positions?|ownership|holdings?|investments?|stakes?|securities|units?|options?)\s+in\s+(?:the\s+)?$/i;
const MONEY_WORDS = /\b(?:pric|amount|value|proceeds|currenc|denominat|convert|conversion|translat|exchange\s+rate|quoted|paid)/i;
/** "Denominated in", "currency is", "price:", "converted from USD to", right before a code. */
const CURRENCY_BEFORE = /\b(?:in|currency(?:\s+(?:is|was))?|prices?(?:\s+(?:is|are|was|were))?|amounts?(?:\s+(?:is|are|was|were))?)\s*:?\s*$/i;
const CONVERSION_BEFORE = /\b(?:(?:converted|translated|conversion|rate)\s+(?:\w+\s+){0,4}?(?:from|to|into|of|between)|USD\s+(?:to|into|per|for\s+each|and))\s+(?:the\s+)?$/i;
const CURRENCY_AFTER = /^\s+(?:(?:to|into|per|and)\s+(?:the\s+)?USD\b|(?:(?:exchange|conversion)\s+rate|currency|equivalent)\b)/i;

/**
 * Whether a three-letter code in a note is a currency: beside a figure, in a
 * pair, or in words that say so. COP is ConocoPhillips' ticker as well as
 * Colombia's peso, and "sold for COP" can be the company.
 */
function isCurrency(before: string, after: string): boolean {
  if (FIGURE_AFTER.test(after)) return true;
  if (COMPANY_AFTER.test(after)) return false;
  if (/\d\s?$/.test(before)) return true;
  const pair = /^\s?\/\s?([A-Z]{3})\b/.exec(after) ?? /\b([A-Z]{3})\s?\/\s?$/.exec(before);
  if (pair) return ISO_CODES.has(pair[1]!);
  const sentence = before.split(/[.;](?!\d)/).at(-1)!;
  // "CAD." and "Represents CAD." say no more than the currency.
  if (/^\s*(?:represents?\s*)?$/i.test(sentence) && /^\s*(?:[.;]|$)/.test(after)) return true;
  if ((NAME_AFTER.test(after) && !PRICE_WORD_AFTER.test(after)) || (HELD_IN.test(sentence) && !MONEY_WORDS.test(sentence))) return false;
  return CURRENCY_BEFORE.test(sentence)
    // "Converted into COP" can also be a merger's.
    || (CONVERSION_BEFORE.test(sentence) && /\bUSD\b|\b(?:price|amount|exchange\s+rate)/i.test(sentence + after.split(/[.;](?!\d)/)[0]))
    || CURRENCY_AFTER.test(after);
}

/**
 * A note ready to be read for currencies: each named one as its code, and no
 * other capitals that look like one; dollars as USD; no digits that are not
 * an amount. A dollar sign keeps its letters (HK$43.68): `withCodes` reads those.
 */
function priceText(note: string): string {
  let text = note
    .replace(DOLLARS, " USD ")
    .replace(PEOPLE, "_")
    .replace(/\bC(?:dn|DN)\.?\$/g, "CDN$")
    .replace(/\b[A-Za-z]{3}(?=\$)/g, (code) => (CODES.has(code.toUpperCase()) ? code.toUpperCase() : code))
    .replace(NOT_AMOUNTS, " _ ")
    // "GBP13.3054": the code reads as one only when spaced from its figure.
    .replace(/\b([A-Z]{3})(?=\d)/g, "$1 ");
  text = text.replace(/\b(?:[A-Z]{3}|Cdn)\b/g, (word, at: number) => {
    if (word === "USD" || text.startsWith("CDN$", at)) return word;
    const code = OTHER_CODES[word.toUpperCase()] ?? word;
    if (!ISO_CODES.has(code)) return word;
    return isCurrency(text.slice(0, at), text.slice(at + 3)) ? code : word.toLowerCase();
  });
  for (const [code, names] of NAMES) text = text.replace(names, ` ${code} `);
  return text.replace(COUNTS, " _ ").replace(/\s+/g, " ");
}

/** The currency a `priceText` names; UNKNOWN when it names none we know but says that it is not dollars. */
function namedCurrency(text: string): string | null {
  const codes = new Set(text.match(/\b[A-Z]{3}\b/g));
  if (text.includes("NT$")) codes.add("TWD");
  const known = CURRENCIES.find(([code]) => codes.has(code))?.[0];
  if (known) return known;
  for (const code of codes) if (code !== "USD" && ISO_CODES.has(code)) return code;
  return /\b(?:local|foreign|domestic)\s+currenc(?:y|ies)\b|\b(?:currency|denomination)\s*(?:is|:|=)\s*(?!USD\b)\S+|\bdenominated\s+in\s+(?!USD\b|(?:\w+\s+)?(?:shares?|units?|common|stock)\b)\S+|\b(?:monetary\s+units?|francs?|rupees?|pesos?|riyals?|dirhams?|rubles?|roubles?|ringgit|baht|rupiah|kroner|krona|kronor|shekels?|zloty|forints?|Vietnamese\s+dong)\b/i
    .test(text) ? "UNKNOWN" : null;
}

/** Another currency than dollars that a `priceText` gives, by name, code or dollar sign. */
function foreignCurrency(text: string): string | null {
  const sign = DOLLAR_SIGN.exec(text)?.[0];
  return namedCurrency(text) ?? (sign ? DOLLAR_SIGNS[sign.slice(0, -1)]! : null);
}

/** Up to 120 characters of one sentence; a decimal point does not end it. */
const SPAN = String.raw`(?:[^.;]|\.(?=\d)){1,120}?`;
/** A price put into dollars, on a `priceText`. */
const CONVERTED = [
  // "Converted into its USD equivalent", "translated for convenience only into USD".
  String.raw`\b(?:converted|translated|expressed)\b(?:\s+(?:here|herein|for\s+convenience(?:\s+only)?|for\s+the\s+purposes?\s+of\s+this\s+\w+))?(?:\s+from\s+${SPAN})?\s+(?:into|to|in)\s+(?:(?:its|their|the|an?)\s+)?USD\b`,
  // "A conversion of the BRL price into USD".
  String.raw`\bconversion\s+(?:of|from)\s+${SPAN}\s+(?:in)?to\s+USD\b`,
  // "The USD equivalent of Argentine pesos".
  String.raw`\bUSD\s*(?:\(\s*USD\s*\)\s*)?(?:equivalent\s+of|(?:is|are)\s+the\s+equivalent\b)`,
  // "A conversion rate of BRL 5.4 for each USD 1 was used".
  String.raw`\b(?:conversion|exchange)\s+rate\b${SPAN}\bUSD\b${SPAN}\b(?:was|is|has\s+been)\s+used\b|\b(?:conversion|exchange)\s+rate\s+used\b${SPAN}\bUSD\b`,
  // "The USD amount reported reflects the exchange rate".
  String.raw`\bUSD\s+(?:amounts?|prices?|values?)\s+(?:reported|shown|presented|stated)\b`,
].map((source) => new RegExp(source, "i"));
/** Said with another currency beside it: "sold in INR and the price is reported in USD". */
const REPORTED_IN_USD = /\b(?:reported|presented|stated|shown)\b(?:\s+(?:here|herein|above|in\s+the\s+table))?\s+in\s+USD\b/i;
/** "Converted based on the exchange rate (CDN$1.36=US$1)", with dollars named. */
const CONVERTED_AT = /\bconverted\s+(?:based\s+(?:up)?on|using|at|by)\b/i;
const NOT_CONVERTED = /\b(?:not|never)\s+(?:(?:been|yet|actually|already)\s+){0,2}(?:converted|translated|expressed)\b|\b(?:will|would|may|might|should|could)\s+(?:be\s+)?(?:converted|translated|expressed)\b/i;
/** "Translated from New Taiwan dollars", "conversion from Mexican pesos"; a "conversion price from" is a convertible's. */
const CONVERTED_FROM = /\b(?:converted|translated|conversion)\s+(?:(?!price\b)\w+\s+){0,2}?from\s+/gi;
/** Where the currency after "from" ends: "converted from U.S. dollars into Canadian dollars" names the dollars. */
const FROM_END = /,(?!\d{3})|[.;](?!\d)|\b(?:to|into|at)\b/i;

/** Whether a `priceText` says the price was converted from another currency, and not into one. */
function convertedFromForeign(text: string): boolean {
  for (const match of text.matchAll(CONVERTED_FROM)) {
    const rest = text.slice(match.index + match[0].length).slice(0, 120);
    const end = FROM_END.exec(rest);
    if (!foreignCurrency(rest.slice(0, end?.index ?? 60))) continue;
    if (end && /^(?:to|into)$/i.test(end[0])) {
      const after = rest.slice(end.index + end[0].length).trimStart();
      if (!/^USD\b/.test(after) && foreignCurrency(after.slice(0, FROM_END.exec(after)?.index ?? 40))) continue;
    }
    return true;
  }
  return false;
}

/** A `priceText` with the dollar signs of other currencies as codes too, each spaced from its figure. */
function withCodes(text: string): string {
  return text
    .replace(new RegExp(DOLLAR_SIGN, "g"), (sign) => ` ${DOLLAR_SIGNS[sign.slice(0, -1)]} `)
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b([A-Z]{3}) \1\b/g, "$1")
    .replace(/\b([A-Z]{3}) ?\$/g, (match, code: string) => (CODES.has(code) ? `${code} ` : match));
}

/** An amount or a range a note states; its currency is a code, "$" for a plain sign, or null for a bare range. */
export interface NotedAmount {
  currency: string | null;
  low: number;
  high: number;
}

/** Right before a bare range that is one of prices: "at prices ranging from". */
const PRICES_FROM = /\b(?:pric|denominated)\w*\b(?:[^.;]|\.(?=\d))*?\b(?:rang\w+(?:\s+(?:from|of|between))?|from|between|of)\s*$/i;
/** How far apart the ends of a range of prices are, where neither or one is marked as money. */
const PRICE_SPREAD = 1.25;

/**
 * The amounts a note states. Two figures without a currency are a range only
 * where the words say prices and they lie close together; one against 1 of
 * another currency is an exchange rate, which `rate` says the note gave.
 */
function amountsIn(priceNote: string): { amounts: NotedAmount[]; rate: boolean } {
  const text = withCodes(priceNote);
  const known = (code: string | undefined) => (code && (code === "$" || CODES.has(code)) ? code : null);
  const figures = [...text.matchAll(/(?:([A-Z]{3}|\$)\s*)?(?<![\d.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+)(?:\s*([A-Z]{3})\b(?!\s*\d))?/g)].map((match) => {
    const [before, after] = [known(match[1]), known(match[3])];
    return {
      value: Number(match[2]!.replaceAll(",", "")),
      currency: before === "$" ? after ?? before : before ?? after,
      start: match.index,
      end: match.index + match[0].length,
    };
  });
  const amounts: NotedAmount[] = [];
  let rate = false;
  for (let index = 0; index < figures.length; index += 1) {
    const one = figures[index]!;
    const next = figures[index + 1];
    const between = next ? text.slice(one.end, next.start).trim() : "";
    if (next && one.currency && next.currency && one.currency !== next.currency && (one.value === 1 || next.value === 1)
      && /^(?:=|to|per|for(?: each)?|is|equals?|:)$/i.test(between)) {
      rate = true;
      index += 1;
    } else if (one.currency && /^\s*(?:per|to(?: the| one)?|=)\s*USD\b(?!\s*\d)/.test(text.slice(one.end))) {
      rate = true;
    } else if (next && /^(?:to|and|through|-|\u2013)$/i.test(between)
      && (one.currency === next.currency || [one.currency, next.currency].some((code) => !code || code === "$"))
      && ((one.currency && next.currency)
        || (Math.max(one.value, next.value) <= Math.min(one.value, next.value) * PRICE_SPREAD
          && (one.currency || next.currency || PRICES_FROM.test(text.slice(0, one.start)))))) {
      const named = [one.currency, next.currency].filter((code) => code != null);
      amounts.push({ currency: named.find((code) => code !== "$") ?? named[0] ?? null, low: Math.min(one.value, next.value), high: Math.max(one.value, next.value) });
      index += 1;
    } else if (one.currency) {
      amounts.push({ currency: one.currency, low: one.value, high: one.value });
    }
  }
  return { amounts, rate };
}

/** The amounts a note states, as written. */
export function notedAmounts(note: string): NotedAmount[] {
  return amountsIn(priceText(note)).amounts;
}

/** Whether an amount a note gives is the reported price, but for its rounding. */
export function statesPrice({ low, high }: NotedAmount, price: number): boolean {
  const slack = Math.max(price * 0.005, Math.min(0.005, price * 0.02));
  return price >= low - slack && price <= high + slack;
}

/** A sentence that says no more than the price's currency: "Represents Canadian dollars (C$)." */
function declares(text: string, currency: string): boolean {
  return withCodes(text).split(/[.;]/).some((sentence) => sentence.trim().endsWith(currency)
    && /\b(?:prices?|amounts?|represents?|denominated|reported|stated|expressed)\b/i.test(sentence)
    && !/\b(?:sold|bought|purchased|acquired|executed|traded)\b|[\d_]/i.test(sentence));
}

/**
 * What a note's figures say a price is in: "stated", the other currency, when
 * they give the price in it; "implied", the same from a plain "$", a bare
 * range or a sentence that declares the currency; "dollars", when they give
 * the price at a rate the currency has traded at, or a rate stands alone;
 * "neither", when an amount and a rate do not make the price (total proceeds
 * in the price column), or the same figure is given in both; null when they do
 * not say.
 */
function pricedIn(text: string, price: number, currency: string): "stated" | "implied" | "dollars" | "neither" | null {
  const { amounts, rate } = amountsIn(text);
  const of = (code: string | null) => amounts.filter((amount) => amount.currency === code);
  const gives = (amount: NotedAmount) => statesPrice(amount, price);
  const traded = CURRENCIES.find(([code]) => code === currency);
  const converts = ({ low, high }: NotedAmount) => !!traded && low > 0 && price / high <= traded[3] && price / low >= traded[2];
  const own = of(currency);
  const dollars = of(FORM4_CURRENCY).filter(gives);
  // "$0.10 CDN per share with one warrant ... at $0.10 USD" gives two amounts, and not which is the price.
  if (dollars.some((usd) => own.some((amount) => amount.low === usd.low))) return "neither";
  if (dollars.length) return "dollars";
  if (own.some(gives)) return "stated";
  if (declares(text, currency)) return "implied";
  if (own.some(converts)) return "dollars";
  if (of("$").some(gives)) return DOLLAR_SIGNED.has(currency) ? "implied" : "dollars";
  if (of(null).some(gives)) return "implied";
  if (of(null).some(converts)) return "dollars";
  if (rate) return own.length ? "neither" : "dollars";
  return null;
}

/**
 * The currency a reported price is in, by the notes it cites; null when they
 * do not settle it. A note can name the currency the shares traded in without
 * saying that the price was converted ("sold at prices denominated in Hong
 * Kong dollars ranging from HK$43.68 to HK$44.44", beside 5.63), so the note's
 * figures are read as well as its words.
 */
export function filedPriceCurrency(note: string, price: number): string | null {
  const text = priceText(note);
  const foreign = foreignCurrency(text);
  if (!foreign) return FORM4_CURRENCY;
  const named = namedCurrency(text);
  const denied = NOT_CONVERTED.test(text);
  const converted = !denied && (CONVERTED.some((pattern) => pattern.test(text)) || convertedFromForeign(text)
    || REPORTED_IN_USD.test(text) || (CONVERTED_AT.test(text) && /\bUSD\b/.test(text)));
  const figures = foreign === "UNKNOWN" ? null : pricedIn(text, price, foreign);
  if (figures === "stated" && (converted || !named)) return foreign;
  if (figures === "neither" && !converted) return null;
  // A note that gives another currency by its dollar sign alone ("Equals C$1.44") leaves the price in dollars.
  if (converted || (figures === "dollars" && !denied) || !named) return FORM4_CURRENCY;
  return named === "UNKNOWN" ? null : named;
}
