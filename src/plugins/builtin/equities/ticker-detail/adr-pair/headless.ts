import type { HeadlessPaneDefinition, HeadlessPaneRow } from "../../../../../types/headless";
import type { Quote } from "../../../../../types/financials";
import { dollarPairLabel, issuerDepositaryPair, listingDepositaryPair, spotFromUsdValue, spotRateKind, pairPriceInput } from "../../../../../market-data/depositary-pair";
import { loadHeadlessFinancials, resolveHeadlessInstrument } from "../../../shared/headless-market-data";
import { quoteObservation } from "../../../shared/report-freshness";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import { canonicalExchange, displayTickerKey, isUsListingExchange, parsePublicTickerKey } from "../../../../../utils/exchanges";
import { listingSuffixCandidate } from "../../../../../sources/listing-symbols";
import { companyLinesName } from "../../../../../tickers/company-name";
import { logFailure } from "../../../../../utils/log-failure";
import {
  adrPairComparison, adrPairFigures, adrPairInputRows, adrPairLegs,
  ahPairFigures, ahPairInputRows, dShareFigures, dShareInputRows, ADR_PAIR_TEMPLATE_ID,
  type AdrPairInputRow,
} from "./model";
import {
  ahPairOf, ahPairSide, compareAhPair, compareDSharePair,
  type AhComparison, type AhPair, type AhSpot, type DShareComparison,
} from "../../../../../market-data/ah-pair";
import { mayBeAhLine } from "./ah";
import { errorMessage } from "../../../../../utils/errors";
import { formatReaderDayTime, parseInstant } from "../../../../../utils/utc-time";
import { MISSING_VALUE } from "../../../../../utils/format";

/** Words that ask for this report's figures without being its code: `fn CCL` answers with ADR. */
export const ADR_PAIR_KEYWORDS = [
  "adr", "adrs", "adr vs home", "adr ratio", "adr premium", "adr discount", "depositary receipt", "depositary receipts",
  "home listing", "home line", "implied fx", "implied exchange rate", "implied dollar", "ccl", "contado con liquidacion",
  "dolar ccl", "mep", "dolar mep", "dolar bolsa", "blue chip swap", "cross listing", "cross listings", "cross-listings",
  "dual listing", "share class", "a/h premium", "ah premium", "a+h premium", "d-share", "d share", "ceinex",
];

type LoadContext = Parameters<HeadlessPaneDefinition["load"]>[1];

/** The currency's dollar rate, dated when the cached query says when it was observed (as `fx` dates it). */
async function readSpot(currency: string, ctx: LoadContext) {
  if (currency === "USD") return { rate: 1, observedAt: null };
  const { marketData } = ctx;
  if (marketData.getCachedQuery) {
    const entry = await marketData.getCachedQuery("getExchangeRate", [currency]).load({ background: marketData.revalidatesInBackground });
    return spotFromUsdValue(entry.value, entry.asOf ?? null);
  }
  return spotFromUsdValue(await marketData.getExchangeRate(currency));
}

/** A leg's quote through the standard quote path, so both legs are read alike. */
async function readQuote(key: string, ctx: LoadContext, failed: (error: unknown) => null): Promise<Quote | null> {
  const instrument = await resolveHeadlessInstrument(ctx, key);
  return ctx.marketData.getQuote(instrument.symbol, instrument.exchange ?? "").catch(failed);
}

/** The company's other lines a note names before it counts the rest ("and 2 more"). */
const OTHER_LINES_NAMED = 3;

/**
 * The company's lines on venues other than the pair's, as their listings
 * (Hong Kong's 0005:HKEX for HSBC beside its London home line), with the
 * issuer's name. Null when the service cannot say.
 */
async function otherLines(receiptKey: string, homeKey: string, ctx: LoadContext): Promise<{ issuer: string; lines: string[] } | null> {
  const { getIssuerListings } = ctx.marketData;
  if (!getIssuerListings) return null;
  const [receipt, home] = await Promise.all([resolveHeadlessInstrument(ctx, receiptKey), resolveHeadlessInstrument(ctx, homeKey)]);
  const homeVenue = canonicalExchange(home.exchange || listingSuffixCandidate(home.symbol)?.exchange || parsePublicTickerKey(homeKey).exchange);
  const issuer = await Promise.resolve().then(() => getIssuerListings.call(ctx.marketData, receipt.symbol, receipt.exchange || undefined))
    .catch(logFailure("plugins.adr-pair", "Reading the company's listings failed", null));
  if (!issuer) return null;
  // The receipt is the company's US line; another US line or the home venue's is no line abroad to add.
  const lines = issuer.listings.filter((line) => {
    const venue = canonicalExchange(line.exchange);
    return venue && venue !== homeVenue && !isUsListingExchange(venue);
  }).map((line) => parsePublicTickerKey(line.symbol).exchange ? displayTickerKey(line.symbol) : `${line.symbol}:${canonicalExchange(line.exchange)}`);
  return { issuer: issuer.name, lines: [...new Set(lines)] };
}

/**
 * "HSBC Holdings plc also lists 0005:HKEX.", the company named as the
 * not-traded message names it (`companyLinesName`, by its home line's name),
 * the first few lines and how many more. Null when it has no other line.
 */
function otherLinesNote(other: { issuer: string; lines: string[] } | null, home: Quote | null): string | null {
  if (!other || other.lines.length === 0) return null;
  const named = other.lines.slice(0, OTHER_LINES_NAMED);
  const more = other.lines.length - named.length;
  const list = more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
  return `${companyLinesName(home?.name, other.issuer)} also lists ${list}.`;
}

/** China share-class (A/H/D) comparisons with the quotes read; null for listings outside that structure. */
interface AhRead {
  pair: AhPair;
  side: "h" | "a" | "d";
  quotes: { h: Quote | null; a: Quote | null; d: Quote | null };
  comparison: AhComparison | null;
  dComparison: DShareComparison | null;
}

/** Cross rate (`quote` units per 1 `base` unit) from two units-per-USD spot reads (`readSpot`). */
function crossSpotFromUnitsPerUsd(
  basePerUsd: { rate: number; observedAt: number | null } | null,
  quotePerUsd: { rate: number; observedAt: number | null } | null,
): AhSpot | null {
  if (!basePerUsd || !quotePerUsd || !(basePerUsd.rate > 0) || !(quotePerUsd.rate > 0)) return null;
  return {
    rate: quotePerUsd.rate / basePerUsd.rate,
    observedAt: basePerUsd.observedAt != null && quotePerUsd.observedAt != null
      ? Math.min(basePerUsd.observedAt, quotePerUsd.observedAt)
      : null,
  };
}

/**
 * The A+H (and optional CEINEX D-share) lines of `key`, read through the
 * quote path with cross FX rates from USD spot reads. Null for listings off
 * HKEX, SSE, SZSE, and XETRA or issuers without a China share-class pair.
 */
async function readAhPair(key: string, ctx: LoadContext, failed: (label: string) => (error: unknown) => null): Promise<AhRead | null> {
  const { getIssuerListings } = ctx.marketData;
  const instrument = await resolveHeadlessInstrument(ctx, key);
  if (!getIssuerListings || !mayBeAhLine(instrument.symbol, instrument.exchange)) return null;
  const issuer = await Promise.resolve().then(() => getIssuerListings.call(ctx.marketData, instrument.symbol, instrument.exchange || undefined))
    .catch(logFailure("plugins.adr-pair", "Reading the company's listings failed", null));
  const pair = ahPairOf(issuer);
  const side = pair ? ahPairSide(pair, instrument.symbol, instrument.exchange) : null;
  if (!pair || !side) return null;
  const [h, a, d, cny, hkd, eur] = await Promise.all([
    pair.h ? readQuote(pair.h, ctx, failed(pair.h)) : Promise.resolve(null),
    readQuote(pair.a, ctx, failed(pair.a)),
    pair.d ? readQuote(pair.d, ctx, failed(pair.d)) : Promise.resolve(null),
    readSpot("CNY", ctx).catch(failed(dollarPairLabel("CNY"))),
    pair.h ? readSpot("HKD", ctx).catch(failed(dollarPairLabel("HKD"))) : Promise.resolve(null),
    pair.d ? readSpot("EUR", ctx).catch(failed(dollarPairLabel("EUR"))) : Promise.resolve(null),
  ]);
  const hInput = pair.h ? pairPriceInput(pair.h, h) : null;
  const aInput = pairPriceInput(pair.a, a);
  const dInput = pair.d ? pairPriceInput(pair.d, d) : null;
  const ahSpot = crossSpotFromUnitsPerUsd(cny, hkd);
  const comparison = pair.h ? compareAhPair(hInput, aInput, ahSpot) : null;
  const dComparison = pair.d
    ? compareDSharePair(dInput, aInput, hInput, {
      eurCny: crossSpotFromUnitsPerUsd(eur, cny),
      eurHkd: pair.h ? crossSpotFromUnitsPerUsd(eur, hkd) : null,
    })
    : null;
  return { pair, side, quotes: { h, a, d }, comparison, dComparison };
}

const INPUT_COLUMNS = [
  { key: "listing", header: "Listing" },
  { key: "role", header: "Role" },
  { key: "price", header: "Price", align: "right" as const },
  // The text reads the time on the reader's clock, as the tab draws it; exports keep the UTC instant.
  { key: "asOf", header: "As of (UTC)", clockHeader: "As of", textFormat: inputTimeText },
  { key: "session", header: "Session" },
];

/** An input's time as the tab draws it (its `asOf`), from the instant the row exports. */
function inputTimeText(value: unknown): string {
  const time = typeof value === "string" ? parseInstant(value) : Number.NaN;
  return Number.isFinite(time) ? formatReaderDayTime({ time, dateOnly: false }) : MISSING_VALUE;
}

/** Input rows as a report table's rows: `asOf` is the instant in ISO UTC, so an export writes UTC under `As of (UTC)`. */
function inputTableRows(rows: readonly AdrPairInputRow[]): HeadlessPaneRow[] {
  return rows.map(({ opens: _opens, asOf: _shown, asOfAt, ...row }) => ({ ...row, asOf: asOfAt }));
}

/** The A+H and/or D-share figures and inputs as report sections, omitting listings already in `listed`. */
function ahSections(read: AhRead, listed: readonly string[] = []) {
  const sections = [];
  const dSection = read.dComparison ? {
    title: read.pair.h ? `${read.pair.d} vs ${read.pair.a} & ${read.pair.h}` : `${read.pair.d} vs ${read.pair.a}`,
    entries: dShareFigures(read.dComparison, read.quotes).map((figure) => ({
      key: figure.id, label: figure.label,
      value: figure.id === "d-vs-a" ? read.dComparison!.vsAPercent
        : figure.id === "d-vs-h" ? read.dComparison!.vsHPercent
        : figure.id === "d-in-cny" ? read.dComparison!.dInCny
        : read.dComparison!.eurCny?.rate ?? null,
      formatted: figure.detail ? `${figure.value} (${figure.detail})` : figure.value,
    })),
  } : null;
  const ahSection = read.comparison && read.pair.h ? {
    title: `${read.pair.h} vs ${read.pair.a}`,
    entries: ahPairFigures(read.comparison, read.quotes.h).map((figure) => ({
      key: figure.id, label: figure.label,
      value: figure.id === "ah-premium" ? read.comparison!.premiumPercent
        : figure.id === "ah-a-in-hkd" ? read.comparison!.aInHkd
        : read.comparison!.spot?.rate ?? null,
      formatted: figure.detail ? `${figure.value} (${figure.detail})` : figure.value,
    })),
  } : null;

  const seen = [...listed];
  let inputRows: ReturnType<typeof ahPairInputRows> = [];
  if (read.side === "d") {
    if (dSection) sections.push(dSection);
    if (ahSection) sections.push(ahSection);
    if (read.dComparison) {
      const dRows = dShareInputRows(read.dComparison, read.quotes, seen);
      inputRows = [...inputRows, ...dRows];
      seen.push(...dRows.map((row) => row.listing));
    }
    if (read.comparison) {
      inputRows = [...inputRows, ...ahPairInputRows(read.comparison, read.quotes, seen)];
    }
  } else {
    if (ahSection) sections.push(ahSection);
    if (dSection) sections.push(dSection);
    if (read.comparison) {
      const ahRows = ahPairInputRows(read.comparison, read.quotes, seen);
      inputRows = [...inputRows, ...ahRows];
      seen.push(...ahRows.map((row) => row.listing));
    }
    if (read.dComparison) {
      inputRows = [...inputRows, ...dShareInputRows(read.dComparison, read.quotes, seen)];
    }
  }

  if (inputRows.length > 0) {
    sections.push({
      title: read.dComparison ? "Share-class inputs" : "A+H inputs",
      columns: INPUT_COLUMNS,
      rows: inputTableRows(inputRows),
    });
  }
  return sections;
}

/** What the report's metadata says of China share-class spreads (A/H/D). */
function ahMetadata(read: AhRead) {
  const { comparison, dComparison } = read;
  return {
    ...(comparison && read.pair.h ? {
      hShare: read.pair.h, aShare: read.pair.a, ahPremiumPercent: comparison.premiumPercent, aInHkd: comparison.aInHkd,
      hPrice: comparison.h.price, hObservedAt: comparison.h.observedAt, aPrice: comparison.a.price, aObservedAt: comparison.a.observedAt,
      cnyHkd: comparison.spot?.rate ?? null, cnyHkdObservedAt: comparison.spot?.observedAt ?? null,
    } : {}),
    ...(dComparison && read.pair.d ? {
      dShare: read.pair.d, aShare: read.pair.a, ...(read.pair.h ? { hShare: read.pair.h } : {}),
      dVsAPercent: dComparison.vsAPercent, dVsHPercent: dComparison.vsHPercent,
      dInCny: dComparison.dInCny, dInHkd: dComparison.dInHkd,
      dPrice: dComparison.d.price, dObservedAt: dComparison.d.observedAt,
      eurCny: dComparison.eurCny?.rate ?? null, eurHkd: dComparison.eurHkd?.rate ?? null,
    } : {}),
  };
}

const hasComparison = (
  read: AhRead | null,
): read is AhRead & ({ comparison: AhComparison } | { dComparison: DShareComparison }) =>
  !!(read && (read.comparison || read.dComparison));

export const adrPairHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  argument: { kind: "ticker", description: "A depositary receipt (GGAL, TSM), its home listing (GGAL.BA, 2330.TW), or a China A/H/D share line (1088:HKEX, 601088:SSE, 690D:XETRA)" },
  options: [],
  discovery: {
    // CCL is also a ticker (Carnival), so neither word opens ADR: `fn CCL` and `catalog ccl` point to it.
    suggestFor: ["CCL", "MEP"],
    screenshotReadiness: "ready",
    limitations: [
      "Listings Gloom Cloud pairs with a depositary receipt, or China A/H/D multi-class issuers, only; ADR ratios are checked against both lines' prices.",
    ],
  },
  description: "Cross-listing spreads at spot FX: a depositary receipt beside its home listing (ratio, implied FX/CCL rate, premium or discount) and China multi-class shares (A/H and Frankfurt CEINEX D-share spreads vs A and H at spot).",
  describe: ({ symbols }) => `Cross-Listings | ${symbols[0] ?? ""}`,
  async load({ symbols }, ctx) {
    const key = symbols[0]!;
    const financials = await loadHeadlessFinancials(ctx, key);
    ctx.signal.throwIfAborted();
    const instrument = await resolveHeadlessInstrument(ctx, key);
    const directory = listingDepositaryPair(financials) ? null : await ctx.marketData.getIssuerListings?.(
      instrument.symbol, instrument.exchange, { related: true, signal: ctx.signal },
    ).catch(logFailure("plugins.adr-pair", "Reading the company's listings failed", null));
    const legs = adrPairLegs(financials, null, key, issuerDepositaryPair(directory));
    const errors: string[] = [];
    const failed = (label: string) => (error: unknown) => {
      errors.push(`${label}: ${errorMessage(error)}`);
      return null;
    };
    if (!legs) {
      // A line of a China A/H/D company with no receipt: its share-class spreads alone.
      const ah = await readAhPair(key, ctx, failed);
      ctx.signal.throwIfAborted();
      if (hasComparison(ah)) {
        const notes = [...new Set([ah.comparison?.timingNote, ah.dComparison?.timingNote].filter((note): note is string => !!note))];
        return {
          sections: ahSections(ah),
          ...(notes.length > 0 ? { notes } : {}),
          ...(errors.length > 0 ? { errors } : {}),
          freshness: {
            observations: [ah.quotes.d, ah.quotes.h, ah.quotes.a].filter((quote): quote is Quote => !!quote).map((quote) => ({ ...quoteObservation(quote) })),
          },
          metadata: { ...ahMetadata(ah), template: ADR_PAIR_TEMPLATE_ID },
        };
      }
      if (ah) {
        const missing = !ah.quotes.a ? ah.pair.a : ah.pair.h && !ah.quotes.h ? ah.pair.h : ah.pair.d ?? ah.pair.a;
        return { sections: [], empty: `No price for ${missing}, so the cross-listing spread cannot be compared.`, unavailableSymbols: [missing], errors };
      }
      return {
        sections: [],
        empty: `${key} has no depositary receipt or A/H/D share-class pair on record. ADR takes a receipt (GGAL, TSM), its home listing (GGAL.BA, 2330.TW), or a China A/H/D share (1088:HKEX, 601088:SSE, 690D:XETRA).`,
        unavailableSymbols: [key],
      };
    }
    const [receipt, home, other, ah] = await Promise.all([
      readQuote(legs.receiptKey, ctx, failed(legs.receiptKey)),
      readQuote(legs.homeKey, ctx, failed(legs.homeKey)),
      otherLines(legs.receiptKey, legs.homeKey, ctx),
      readAhPair(key, ctx, failed),
    ]);
    ctx.signal.throwIfAborted();
    const quotes = { receipt, home };
    const otherLinesText = otherLinesNote(other, home);
    // A minor unit (GBp) is read as its currency, as the comparison reads the price.
    const homeCurrency = quotes.home?.currency ? heldCurrencyUnit(quotes.home.currency).currency : "";
    const spot = homeCurrency ? await readSpot(homeCurrency, ctx).catch(failed(dollarPairLabel(homeCurrency))) : null;
    const comparison = adrPairComparison(legs, quotes, spot);
    if (!comparison) {
      const missing = !quotes.receipt ? legs.receiptKey : legs.homeKey;
      return { sections: [], empty: `No price for ${missing}, so the pair cannot be compared.`, unavailableSymbols: [missing], errors };
    }
    const figures = adrPairFigures(comparison);
    const rows = adrPairInputRows(comparison, quotes);
    const kind = spotRateKind(homeCurrency);
    const pairNotes = [...new Set([
      comparison.timingNote,
      ...hasComparison(ah) ? [ah.comparison?.timingNote, ah.dComparison?.timingNote] : [],
      otherLinesText,
    ].filter((note): note is string => !!note))];
    return {
      sections: [
        {
          title: `${legs.receiptKey} vs ${legs.homeKey}`,
          entries: figures.map((figure) => ({
            key: figure.id, label: figure.label,
            value: figure.id === "implied" ? comparison.impliedFx
              : figure.id === "spot" ? comparison.spot?.rate ?? null
              : figure.id === "premium" ? comparison.premiumPercent
              : comparison.ratio,
            formatted: figure.detail ? `${figure.value} (${figure.detail})` : figure.value,
          })),
        },
        {
          title: "Inputs",
          columns: INPUT_COLUMNS,
          rows: inputTableRows(rows),
        },
        ...hasComparison(ah) ? ahSections(ah, rows.map((row) => row.listing)) : [],
      ],
      ...(pairNotes.length > 0 ? { notes: pairNotes } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      freshness: {
        observations: [quotes.receipt, quotes.home, ...hasComparison(ah) ? [ah.quotes.a, ah.quotes.d] : []]
          .filter((quote): quote is Quote => !!quote).map((quote) => ({ ...quoteObservation(quote) })),
      },
      metadata: {
        receipt: legs.receiptKey, home: legs.homeKey, ratio: comparison.ratio, currency: homeCurrency,
        impliedFx: comparison.impliedFx, spot: comparison.spot?.rate ?? null, ...(kind ? { spotKind: kind } : {}),
        premiumPercent: comparison.premiumPercent,
        receiptPrice: comparison.receipt.price, receiptObservedAt: comparison.receipt.observedAt,
        homePrice: comparison.home.price, homeObservedAt: comparison.home.observedAt,
        spotObservedAt: comparison.spot?.observedAt ?? null, template: ADR_PAIR_TEMPLATE_ID,
        ...hasComparison(ah) ? ahMetadata(ah) : {},
      },
    };
  },
};
