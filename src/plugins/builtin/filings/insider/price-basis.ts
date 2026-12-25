/**
 * What a Form 4 line's price is of, read from the notes its price cites. A
 * Form 4 has no field for a currency or for depositary receipts, so a foreign
 * company's insiders say in a note that a price is in New Taiwan dollars, was
 * converted from Hong Kong ones, or is a receipt's beside ordinary shares.
 */

/** A Form 4 states its prices and values in US dollars unless its notes say otherwise. */
export const FORM4_CURRENCY = "USD";

/** Why a line has no value though it has shares and a price. */
const RECEIPT_PRICE_NOTE = "The price is for a depositary receipt and the shares are ordinary shares, so shares times price is not the value.";
const UNKNOWN_CURRENCY_NOTE = "The filing does not settle which currency the price is in, so no value is given.";

/** The currencies the notes name, how they spell them, and the dollars one unit has been worth since 2000, with room. */
const CURRENCIES: ReadonlyArray<readonly [code: string, spelling: RegExp, low: number, high: number]> = [
  ["TWD", /\b(?:New Taiwan|Taiwan) dollars?\b|\bNT\s*\$/gi, 0.025, 0.042],
  ["JPY", /\b(?:Japanese )?yen\b/gi, 0.004, 0.015],
  ["CNY", /\b(?:Chinese )?(?:yuan|renminbi)\b|\bRMB\b/gi, 0.1, 0.2],
  ["HKD", /\bHong Kong dollars?\b|\bHK\s*\$/gi, 0.12, 0.135],
  ["CAD", /\bCanadian dollars?\b|\b(?:CDN|CAD|C)\s*\$/gi, 0.55, 1.15],
  ["AUD", /\bAustralian dollars?\b|\b(?:AU|A)\s*\$/gi, 0.42, 1.15],
  ["BRL", /\bBrazilian rea(?:l|is)\b|\bR\s*\$/gi, 0.1, 0.75],
  ["EUR", /\beuros?\b|€/gi, 0.75, 1.7],
  ["GBP", /\b(?:British )?pounds?(?: sterling)?\b|£/gi, 0.95, 2.2],
  ["CHF", /\bSwiss francs?\b/gi, 0.5, 1.45],
  ["INR", /\bIndian rupees?\b/gi, 0.008, 0.03],
  ["KRW", /\b(?:South )?Korean won\b/gi, 0.0005, 0.0013],
  ["ARS", /\bArgentin(?:e|ian) pesos?\b/gi, 0.0003, 1.05],
  ["MXN", /\bMexican pesos?\b/gi, 0.03, 0.13],
  ["ZAR", /\bSouth African rand\b/gi, 0.04, 0.2],
  ["ILS", /\b(?:New )?Israeli (?:new )?shekels?\b|\bNIS\b/gi, 0.18, 0.37],
  ["CLP", /\bChilean pesos?\b/gi, 0.0007, 0.003],
  ["COP", /\bColombian pesos?\b/gi, 0.00015, 0.0007],
  ["SGD", /\bSingapore dollars?\b|\bS\s*\$/gi, 0.5, 0.9],
  ["NZD", /\bNew Zealand dollars?\b|\bNZ\s*\$/gi, 0.35, 0.95],
  ["SEK", /\bSwedish kron(?:a|or)\b/gi, 0.07, 0.19],
  ["NOK", /\bNorwegian kron(?:e|er)\b/gi, 0.07, 0.21],
  ["DKK", /\bDanish kron(?:e|er)\b/gi, 0.1, 0.22],
];
const DOLLARS = /\bU\.?\s*S\.?\s*(?:dollars?|\$|currency)|\bUSD(?![A-Za-z])(?:\s*\$)?|\bUnited States dollars?\b/gi;
const CODES = new Set(["USD", ...CURRENCIES.map(([code]) => code)]);
/** The other currencies a plain "$" beside their name can stand for. */
const DOLLAR_SIGNED = new Set(["TWD", "HKD", "CAD", "AUD", "BRL", "SGD", "NZD", "MXN", "ARS", "CLP", "COP"]);
/** A price put into dollars: "converted to USD", "the USD equivalent", "reported in USD". */
const INTO_DOLLARS = /\b(?:convert|translat|conversion|equivalent|exchange rate)|\b(?:reported|presented|stated|shown|expressed|denominated)\s+(?:here\s+|herein\s+)?in\s+USD\b/i;
const NOT_CONVERTED = /\b(?:not|never)\s+(?:been\s+)?(?:converted|translated|expressed)\b/i;

/** A note with every currency as its code, spaced from the figures beside it: "HK$43.68" reads "HKD 43.68". */
function withCodes(note: string): string {
  let text = note.replace(DOLLARS, " USD ");
  for (const [code, spelling] of CURRENCIES) text = text.replace(spelling, ` ${code} `);
  return text
    .replace(/\b([A-Z]{3})(?=[\d$])/g, (code) => (CODES.has(code) ? `${code} ` : code))
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b([A-Z]{3}) (?:\1\b|\$)/g, (match, code: string) => (CODES.has(code) ? code : match));
}

/** An amount or a range a note states; its currency is a code, "$" for a plain sign, or null for a bare range. */
interface NotedAmount {
  currency: string | null;
  low: number;
  high: number;
}

/** The amounts a note (`withCodes`) states. One against 1 of another currency is an exchange rate, which `rate` says it gave. */
function notedAmounts(text: string): { amounts: NotedAmount[]; rate: boolean } {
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
      && (one.currency === next.currency || [one.currency, next.currency].some((code) => !code || code === "$"))) {
      const named = [one.currency, next.currency].filter((code) => code != null);
      amounts.push({ currency: named.find((code) => code !== "$") ?? named[0] ?? null, low: Math.min(one.value, next.value), high: Math.max(one.value, next.value) });
      index += 1;
    } else if (one.currency) {
      amounts.push({ currency: one.currency, low: one.value, high: one.value });
    }
  }
  return { amounts, rate };
}

/** Whether an amount a note gives is the reported price, but for its rounding. */
function states({ low, high }: NotedAmount, price: number): boolean {
  const slack = Math.max(price * 0.005, Math.min(0.005, price * 0.02));
  return price >= low - slack && price <= high + slack;
}

/**
 * The currency a reported price is in, by the notes it cites; null when they
 * do not settle it. A note can name the currency the shares traded in without
 * saying that the price was converted ("sold at prices denominated in Hong
 * Kong dollars ranging from HK$43.68 to HK$44.44", beside 5.63), so the note's
 * figures decide before its words do.
 */
function filedPriceCurrency(note: string, price: number): string | null {
  const text = withCodes(note);
  const foreign = CURRENCIES.map(([code, , low, high]) => ({ code, low, high, at: text.search(new RegExp(`\\b${code}\\b`)) }))
    .filter(({ at }) => at >= 0).sort((a, b) => a.at - b.at)[0];
  if (!foreign) return /\b(?:local|foreign|domestic)\s+currenc(?:y|ies)\b/i.test(text) && !/\bUSD\b/.test(text) ? null : FORM4_CURRENCY;
  const { amounts, rate } = notedAmounts(text);
  const of = (currency: string | null) => amounts.filter((amount) => amount.currency === currency);
  const given = (amount: NotedAmount) => states(amount, price);
  const converts = ({ low, high }: NotedAmount) => low > 0 && price / high <= foreign.high && price / low >= foreign.low;
  const own = of(foreign.code);
  if (of(FORM4_CURRENCY).some(given)) return FORM4_CURRENCY;
  if (own.some(given)) return foreign.code;
  if (own.some(converts)) return FORM4_CURRENCY;
  if (of("$").some(given)) return DOLLAR_SIGNED.has(foreign.code) ? foreign.code : FORM4_CURRENCY;
  if (of(null).some(given)) return foreign.code;
  if (of(null).some(converts)) return FORM4_CURRENCY;
  // An amount and a rate that do not make the price: total proceeds in the price column.
  if (rate && own.length) return null;
  if (rate || (/\bUSD\b/.test(text) && INTO_DOLLARS.test(text) && !NOT_CONVERTED.test(text))) return FORM4_CURRENCY;
  return foreign.code;
}

const RECEIPT_TITLE = /\bdeposit[ao]ry\b|\bAD[RS]s?\b/i;
/** "Price per American Depositary Share", not "ten ordinary shares per 1 ADS". */
const PER_RECEIPT = /\bper\s+(?:AD[RS]s?\b|(?:American|Global)\s+Deposit[ao]ry\b)/i;
/** "Multiplied by 25, the rate of common shares to one ADR": a share's price put in receipt terms. */
const IN_RECEIPT_TERMS = /\bmultiplied\s+by\b[^.;]*(?:\bAD[RS]s?\b|\bDeposit[ao]ry\b)/i;
/** The same note can give both: "US$0.4112 per Ordinary Share, or US$2.06 per ADS". */
const PER_SHARE = /\bper\s+(?:class\s+\w+\s+)?(?:ordinary|common|underlying)\s+share/i;

/** Whether a title names a company's ordinary or common shares, rather than receipts for them or another security. */
export function isOrdinaryShareTitle(title: string): boolean {
  return /\b(?:common|ordinary)\b/i.test(title) && !isReceiptTitle(title) && !/\bprefer(?:red|ence)\b/i.test(title);
}

/** Whether a title names depositary receipts (ADS, ADR). */
export function isReceiptTitle(title: string): boolean {
  return RECEIPT_TITLE.test(title);
}

/** Whether a note prices a receipt at the reported price, beside a count of ordinary shares. */
function pricesReceipt(title: string, note: string, price: number): boolean {
  if (!isOrdinaryShareTitle(title)) return false;
  if (IN_RECEIPT_TERMS.test(note)) return true;
  if (!PER_RECEIPT.test(note) || PER_SHARE.test(note)) return false;
  const { amounts } = notedAmounts(withCodes(note));
  return !amounts.length || amounts.some((amount) => states(amount, price));
}

/** What a line's price is of: `currency` when it is not dollars (null when unsettled), and why shares times price is no value. */
export interface PriceBasis {
  priceCurrency?: string | null;
  valueNote?: string;
}

/** The currency a line's price and value are in: dollars, unless the filing's notes name another; null when they do not settle it. */
export function insiderCurrency(line: Pick<PriceBasis, "priceCurrency"> | null): string | null {
  return line?.priceCurrency === undefined ? FORM4_CURRENCY : line.priceCurrency;
}

/** Reads the notes a line's price cites (`note`, joined); empty for a dollar price of the shares themselves, as nearly every line is. */
export function readPriceBasis(title: string, note: string, price: number | null): PriceBasis {
  if (!price || !note) return {};
  const currency = filedPriceCurrency(note, price);
  const valueNote = pricesReceipt(title, note, price) ? RECEIPT_PRICE_NOTE : currency == null ? UNKNOWN_CURRENCY_NOTE : null;
  return {
    ...(currency !== FORM4_CURRENCY ? { priceCurrency: currency } : {}),
    ...(valueNote ? { valueNote } : {}),
  };
}
