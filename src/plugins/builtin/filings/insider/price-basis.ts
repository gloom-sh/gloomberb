import { FORM4_CURRENCY, filedPriceCurrency, notedAmounts, statesPrice } from "./price-currency";

/**
 * What a Form 4 line's price is of, read from the notes its price cites: a
 * currency other than dollars, or a depositary receipt beside a count of
 * ordinary shares. The form has a field for neither.
 */

/** Why a line has no value though it has shares and a price. */
const RECEIPT_PRICE_NOTE = "The price is for a depositary receipt and the shares are ordinary shares, so shares times price is not the value.";
const UNKNOWN_CURRENCY_NOTE = "The filing does not settle which currency the price is in, so no value is given.";

const RECEIPT_TITLE = /\bdeposit[ao]ry\b|\bAD[RS]s?\b/i;
/** "Ordinary Shares (represented by American Depositary Shares)": the shares are what is counted. */
const SHARES_BEHIND = /^(?:(?!\bdeposit[ao]ry\b|\bAD[RS]s?\b).)*\b(?:shares?|stock)\b\W*(?:(?:which|that)\s+)?(?:(?:are|is)\s+)?(?:represented\s+by|evidenced\s+by|underlying|(?:held\s+)?in\s+the\s+form\s+of|held\s+(?:as|through))\b/i;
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
  return RECEIPT_TITLE.test(title) && !SHARES_BEHIND.test(title);
}

/** Whether a note prices a receipt at the reported price, beside a count of ordinary shares. */
function pricesReceipt(title: string, note: string, price: number): boolean {
  if (!isOrdinaryShareTitle(title)) return false;
  if (IN_RECEIPT_TERMS.test(note)) return true;
  if (!PER_RECEIPT.test(note) || PER_SHARE.test(note)) return false;
  const amounts = notedAmounts(note);
  return !amounts.length || amounts.some((amount) => statesPrice(amount, price));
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
