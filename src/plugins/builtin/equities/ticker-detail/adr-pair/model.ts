import { MISSING_VALUE } from "../../../../../utils/format";
import type { DepositaryPair, Quote, TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../../../../utils/exchanges";
import { listingSuffixCandidate, listingSuffixVenue } from "../../../../../sources/listing-symbols";
import { formatMarketPriceWithCurrency, liveQuoteFormatOptions, type MarketFormatOptions } from "../../../../../market-data/market/format";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import { adrRatioText } from "../../../../../utils/depositary-receipt";
import {
  compareDepositaryPair, dollarPairLabel, formatPairRate, isReceiptSide, issuerDepositaryPair, listingDepositaryPair, pairListingKey, pairPriceInput,
  premiumText, ratioCount, spotRateKind, type DepositaryPairComparison, type PairPriceInput, type PairSpotInput,
} from "../../../../../market-data/depositary-pair";
import {
  AH_SPOT_LABEL, D_A_SPOT_LABEL, D_H_SPOT_LABEL, ahListingKey,
  type AhComparison, type DShareComparison,
} from "../../../../../market-data/ah-pair";
import { formatReaderDayTime } from "../../../../../utils/utc-time";

/** The DES tab a listing with a known receipt pair gets, and the function that opens DES on it. */
export const ADR_PAIR_TAB_ID = "adr-vs-home";
export const ADR_PAIR_TEMPLATE_ID = "adr-pair-pane";

/** The two listings a pair compares, from one side's records: the listing itself and the other line. */
export interface AdrPairLegs {
  pair: DepositaryPair;
  /** The listing is the receipt (else one of the home lines). */
  receiptSide: boolean;
  receiptKey: string;
  homeKey: string;
  /** The line to quote besides the listing's own. */
  otherKey: string;
}

/** Whether a home line of the pair is the listing (GGAL.BA for GGAL on BYMA). */
function sameListing(line: string, symbol: string, exchange: string | undefined): boolean {
  const own = parsePublicTickerKey(symbol);
  const ownSuffix = listingSuffixVenue(own.symbol, exchange);
  const ownSymbol = ownSuffix?.symbol ?? own.symbol;
  const ownVenue = canonicalExchange(ownSuffix?.exchange ?? own.exchange ?? exchange);
  if (line.toUpperCase() === symbol.toUpperCase()) return true;
  if (line === pairListingKey(ownSymbol, ownVenue)) return true;
  // A served line's suffix names its venue, a one-letter one too (GSK.L is GSK on LSE).
  const venue = listingSuffixCandidate(line);
  return !!venue && venue.symbol === ownSymbol && canonicalExchange(venue.exchange) === ownVenue;
}

export function adrPairLegs(
  financials: Pick<TickerFinancials, "quote" | "fundamentals"> | null | undefined,
  ticker: Pick<TickerRecord, "metadata"> | null | undefined,
  symbol: string | null | undefined,
  directory?: ReturnType<typeof issuerDepositaryPair>,
): AdrPairLegs | null {
  const reported = listingDepositaryPair(financials);
  const pair = reported ?? directory?.pair;
  if (!pair) return null;
  const receiptSide = reported ? isReceiptSide(financials) : directory?.receiptSide === true;
  const ownSymbol = ticker?.metadata.ticker ?? symbol ?? "";
  const ownExchange = ticker?.metadata.exchange || financials?.quote?.listingExchangeName || undefined;
  if (receiptSide) return { pair, receiptSide, receiptKey: pair.receipt, homeKey: pair.ordinary[0]!, otherKey: pair.ordinary[0]! };
  const home = pair.ordinary.find((line) => sameListing(line, ownSymbol, ownExchange))
    ?? (ownExchange && !parsePublicTickerKey(ownSymbol).exchange ? publicTickerKey(ownSymbol, ownExchange) : ownSymbol);
  return { pair, receiptSide, receiptKey: pair.receipt, homeKey: home, otherKey: pair.receipt };
}

/**
 * Each leg's quote: the other line's from its own read, and the listing's own from its read or, while
 * that has none (a read that failed), the quote its pane already shows.
 */
export function adrPairQuotes(
  legs: AdrPairLegs,
  read: { own: Quote | null | undefined; other: Quote | null | undefined },
  paneQuote: Quote | null | undefined,
): { receipt: Quote | null; home: Quote | null } {
  const own = read.own ?? paneQuote ?? null;
  const other = read.other ?? null;
  return legs.receiptSide ? { receipt: own, home: other } : { receipt: other, home: own };
}

/** The comparison from the two quotes and the home currency's USD value (as exchange rates are served). */
export function adrPairComparison(
  legs: AdrPairLegs,
  quotes: { receipt: Quote | null | undefined; home: Quote | null | undefined },
  spot: PairSpotInput | null,
  now = Date.now(),
): DepositaryPairComparison | null {
  // Each leg named as every other listing is (SHEL:LSE, SHEL:NYSE), not as its source writes it (SHEL.L).
  const receiptKey = pairListingKey(legs.receiptKey, quotes.receipt?.listingExchangeName || quotes.receipt?.exchangeName);
  return compareDepositaryPair(legs.pair.ratio, pairPriceInput(receiptKey, quotes.receipt), pairPriceInput(pairListingKey(legs.homeKey), quotes.home), spot, now);
}

export interface AdrPairFigure {
  id: string;
  label: string;
  value: string;
  detail?: string;
}

/** The figures the tab heads with: the implied rate, spot, the premium and the ratio. */
export function adrPairFigures(comparison: DepositaryPairComparison): AdrPairFigure[] {
  const currency = comparison.home.currency;
  const pairLabel = dollarPairLabel(currency);
  const kind = spotRateKind(currency);
  return [
    {
      id: "implied", label: `Implied ${pairLabel}`, value: formatPairRate(comparison.impliedFx),
      // Through a receipt the peso rate is the CCL rate traders quote.
      detail: currency === "ARS" ? "CCL" : `home × ${ratioCount(comparison.ratio)} / ADR`,
    },
    {
      id: "spot", label: `Spot ${pairLabel}`, value: comparison.spot ? formatPairRate(comparison.spot.rate) : MISSING_VALUE,
      ...(kind ? { detail: kind } : {}),
    },
    {
      id: "premium", label: "ADR vs home",
      value: comparison.premiumPercent == null ? MISSING_VALUE : premiumText(comparison.premiumPercent),
      ...(comparison.premiumPercent == null ? {} : { detail: "at spot" }),
    },
    { id: "ratio", label: "Ratio", value: adrRatioText(comparison.ratio, comparison.home.symbol) ?? `1:${ratioCount(comparison.ratio)}` },
  ];
}

export interface AdrPairInputRow {
  id: "home" | "receipt" | "spot" | "h-share" | "a-share" | "d-share" | "ah-spot" | "d-a-spot" | "d-h-spot";
  listing: string;
  role: string;
  price: string;
  /** When the row's price was set, on the reader's clock. */
  asOf: string;
  /** That instant in ISO, as an export writes it; null when the price has no time. */
  asOfAt: string | null;
  session: string;
  /** The listing a row opens, none for the spot rate. */
  opens: string | null;
}

/** A leg's time: `asOf` on the reader's clock for the tab and the text report, `asOfAt` the instant an export writes. */
function legStamp(value: number | null, now: number): Pick<AdrPairInputRow, "asOf" | "asOfAt"> {
  return value == null || !Number.isFinite(value) ? { asOf: MISSING_VALUE, asOfAt: null }
    : { asOf: formatReaderDayTime({ time: value, dateOnly: false }, now), asOfAt: new Date(value).toISOString() };
}

function sessionText(input: PairPriceInput): string {
  return input.open ? "Open" : "Closed";
}

/**
 * A leg's price written as the quote monitor writes the listing's: its
 * instrument's own decimals (cents on a dollar price, $419.50 and never
 * $419.5). The comparison reads a minor unit (GBp) in its currency, so the
 * session prices the decimals come from are read in it too.
 */
function legPriceOptions(input: PairPriceInput, quote: Quote | null | undefined): MarketFormatOptions {
  const divisor = quote?.currency ? heldCurrencyUnit(quote.currency).divisor : 1;
  const inCurrency = (value: number | undefined) => value == null ? value : value / divisor;
  return liveQuoteFormatOptions(
    quote ? { ...quote, previousClose: inCurrency(quote.previousClose), regularClose: inCurrency(quote.regularClose), open: inCurrency(quote.open) } : null,
    input.currency,
  );
}

/** The inputs the figures come from, each with when it was set. */
export function adrPairInputRows(
  comparison: DepositaryPairComparison,
  quotes: { receipt: Quote | null | undefined; home: Quote | null | undefined },
  now = Date.now(),
): AdrPairInputRow[] {
  const { home, receipt, spot, ratio } = comparison;
  const kind = spotRateKind(home.currency);
  return [
    {
      id: "home", listing: home.symbol, role: `Home, ${ratioCount(ratio)} per ADR`,
      price: formatMarketPriceWithCurrency(home.price, home.currency, { ...legPriceOptions(home, quotes.home), currencyCode: true }),
      ...legStamp(home.observedAt, now), session: sessionText(home), opens: home.symbol,
    },
    {
      id: "receipt", listing: receipt.symbol, role: "ADR",
      price: formatMarketPriceWithCurrency(receipt.price, receipt.currency, legPriceOptions(receipt, quotes.receipt)), ...legStamp(receipt.observedAt, now),
      session: sessionText(receipt), opens: receipt.symbol,
    },
    ...spot ? [{
      id: "spot" as const, listing: dollarPairLabel(home.currency), role: kind ? `Spot, ${kind}` : "Spot",
      price: formatPairRate(spot.rate), ...legStamp(spot.observedAt, now), session: "", opens: null,
    }] : [],
  ];
}

/**
 * The figures an A+H company's two lines add: the H price over the A price at
 * spot, the A price in Hong Kong dollars (to the decimals of `hQuote`, the H
 * line's), and the spot rate it is read at.
 */
export function ahPairFigures(comparison: AhComparison, hQuote?: Quote | null): AdrPairFigure[] {
  const { premiumPercent, aInHkd, spot } = comparison;
  return [
    {
      id: "ah-premium", label: "H vs A",
      value: premiumPercent == null ? MISSING_VALUE : premiumText(premiumPercent),
      ...(premiumPercent == null ? {} : { detail: "at spot" }),
    },
    {
      id: "ah-a-in-hkd", label: "A in HKD",
      // To the H price's own decimals, which it is read beside.
      value: aInHkd == null ? MISSING_VALUE
        : formatMarketPriceWithCurrency(aInHkd, "HKD", { ...legPriceOptions(comparison.h, hQuote), currencyCode: true }),
      ...(aInHkd == null ? {} : { detail: "A × spot" }),
    },
    { id: "ah-spot", label: `Spot ${AH_SPOT_LABEL}`, value: spot ? formatPairRate(spot.rate) : MISSING_VALUE },
  ];
}

/**
 * The A+H prices, each in its own currency and dated, and the spot rate,
 * leaving out a line `listed` already holds (the H line that is a receipt's
 * home line).
 */
export function ahPairInputRows(
  comparison: AhComparison,
  quotes: { h: Quote | null | undefined; a: Quote | null | undefined },
  listed: readonly string[] = [],
  now = Date.now(),
): AdrPairInputRow[] {
  const { h, a, spot } = comparison;
  const leg = (id: "h-share" | "a-share", role: string, input: PairPriceInput, quote: Quote | null | undefined): AdrPairInputRow => ({
    id, listing: input.symbol, role,
    price: formatMarketPriceWithCurrency(input.price, input.currency, { ...legPriceOptions(input, quote), currencyCode: true }),
    ...legStamp(input.observedAt, now), session: sessionText(input), opens: input.symbol,
  });
  return [
    ...listed.some((key) => ahListingKey(key) === h.symbol) ? [] : [leg("h-share", "H share", h, quotes.h)],
    ...listed.some((key) => ahListingKey(key) === a.symbol) ? [] : [leg("a-share", "A share", a, quotes.a)],
    ...spot ? [{ id: "ah-spot" as const, listing: AH_SPOT_LABEL, role: "Spot", price: formatPairRate(spot.rate), ...legStamp(spot.observedAt, now), session: "", opens: null }] : [],
  ];
}

/** Figures for a Frankfurt CEINEX D share against its A share (and optional H share) at spot FX. */
export function dShareFigures(
  comparison: DShareComparison,
  quotes: { a?: Quote | null; h?: Quote | null } = {},
): AdrPairFigure[] {
  const { vsAPercent, vsHPercent, dInCny, eurCny } = comparison;
  return [
    {
      id: "d-vs-a", label: "D vs A",
      value: vsAPercent == null ? MISSING_VALUE : premiumText(vsAPercent),
      ...(vsAPercent == null ? {} : { detail: "at spot" }),
    },
    ...comparison.h ? [{
      id: "d-vs-h", label: "D vs H",
      value: vsHPercent == null ? MISSING_VALUE : premiumText(vsHPercent),
      ...(vsHPercent == null ? {} : { detail: "at spot" }),
    }] : [],
    {
      id: "d-in-cny", label: "D in CNY",
      value: dInCny == null ? MISSING_VALUE
        : formatMarketPriceWithCurrency(dInCny, "CNY", { ...legPriceOptions(comparison.a, quotes.a), currencyCode: true }),
      ...(dInCny == null ? {} : { detail: "D × spot" }),
    },
    { id: "d-a-spot", label: `Spot ${D_A_SPOT_LABEL}`, value: eurCny ? formatPairRate(eurCny.rate) : MISSING_VALUE },
  ];
}

/** Input rows for a D share comparison, omitting any listing already present in `listed`. */
export function dShareInputRows(
  comparison: DShareComparison,
  quotes: { d: Quote | null | undefined; a: Quote | null | undefined; h?: Quote | null | undefined },
  listed: readonly string[] = [],
  now = Date.now(),
): AdrPairInputRow[] {
  const { d, a, h, eurCny, eurHkd } = comparison;
  const hasListed = (symbol: string) => listed.some((key) => ahListingKey(key) === symbol);
  const leg = (id: "d-share" | "a-share" | "h-share", role: string, input: PairPriceInput, quote: Quote | null | undefined): AdrPairInputRow => ({
    id, listing: input.symbol, role,
    price: formatMarketPriceWithCurrency(input.price, input.currency, { ...legPriceOptions(input, quote), currencyCode: true }),
    ...legStamp(input.observedAt, now), session: sessionText(input), opens: input.symbol,
  });
  return [
    ...hasListed(d.symbol) ? [] : [leg("d-share", "D share", d, quotes.d)],
    ...h && !hasListed(h.symbol) ? [leg("h-share", "H share", h, quotes.h)] : [],
    ...hasListed(a.symbol) ? [] : [leg("a-share", "A share", a, quotes.a)],
    ...eurCny ? [{ id: "d-a-spot" as const, listing: D_A_SPOT_LABEL, role: "Spot", price: formatPairRate(eurCny.rate), ...legStamp(eurCny.observedAt, now), session: "", opens: null }] : [],
    ...eurHkd ? [{ id: "d-h-spot" as const, listing: D_H_SPOT_LABEL, role: "Spot", price: formatPairRate(eurHkd.rate), ...legStamp(eurHkd.observedAt, now), session: "", opens: null }] : [],
  ];
}
