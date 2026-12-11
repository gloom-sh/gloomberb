import type { DataProvider } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import { settleWithin } from "../../utils/async-deadline";
import { parsePublicTickerKey, publicTickerKey } from "../../utils/exchanges";
import { convertMarketCapitalization, selectMarketCapitalization } from "../../utils/market-capitalization";
import { legalForm, namedByService, sameCompany, sameCompanyName, shortCompanyName } from "../company-name";
import { candidateExchange, listingDistance } from "./home-listing";
import { isLowQualityTickerName } from "./result";
import type { TickerSearchCandidate } from "./types";

const MIN_LARGE_CAP_USD = 10_000_000_000;
const MIN_SIZE_RATIO = 5;
const CHECK_TIMEOUT_MS = 5_000;

export function isBareNameCollisionQuery(query: string): boolean {
  return /^[a-z][a-z0-9]*$/i.test(query.trim());
}

const nameOf = (row: TickerSearchCandidate) => row.result?.name ?? row.ticker?.metadata.name ?? "";
const keyOf = (row: TickerSearchCandidate) => publicTickerKey(row.symbol, candidateExchange(row));
const trades = (row: TickerSearchCandidate) => !row.delisted && !row.result?.delisting && !row.result?.withdrawal;

async function sizeOf(row: TickerSearchCandidate, data: DataProvider): Promise<number | null> {
  const key = keyOf(row);
  const quoteFits = (quote: Quote | undefined) => quote && !quote.delisting
    && publicTickerKey(quote.symbol, quote.listingExchangeName ?? quote.exchangeName) === key;
  const quote = await data.getQuote(key, "", { instrument: null }).catch(() => undefined);
  let cap = quoteFits(quote) ? selectMarketCapitalization(quote, undefined) : null;
  if (!cap) {
    const financials = await data.getTickerFinancials(key, "", { instrument: null });
    if (!quoteFits(financials.quote)) return null;
    cap = selectMarketCapitalization(financials.quote, financials.fundamentals);
  }
  if (!cap || cap.value <= 0) return null;
  const currency = cap.currency.toUpperCase();
  const rates = currency === "USD" ? new Map<string, number>() : new Map([[currency, await data.getExchangeRate(currency)]]);
  return convertMarketCapitalization(cap.value, currency, "USD", rates);
}

export async function largerTickerNameMatch(
  query: string,
  exact: TickerSearchCandidate,
  rows: readonly TickerSearchCandidate[],
  data: DataProvider,
): Promise<{ listings: TickerSearchCandidate[]; hint: string } | null> {
  const typed = query.trim().toUpperCase();
  const exactName = nameOf(exact);
  if (!isBareNameCollisionQuery(query) || parsePublicTickerKey(exact.symbol).symbol !== typed || !candidateExchange(exact)
    || !trades(exact) || exact.contractKey || isLowQualityTickerName(exactName, typed)
    || (exact.instrumentClass !== "equity" && !/\btrust\b/i.test(exact.instrumentType ?? ""))) return null;

  const exactKey = keyOf(exact);
  const exactIssuer = exact.result?.companyId;
  const named = rows.filter((row) => row.instrumentClass === "equity" && keyOf(row) !== exactKey
    && !row.contractKey && candidateExchange(row) && listingDistance(row) === 0 && trades(row)
    && (!exactIssuer || row.result?.companyId !== exactIssuer)
    && !row.result?.formerIssuer && !row.result?.formerName && !sameCompany(exactName, nameOf(row))
    && (sameCompanyName(query, nameOf(row)) || (row.result && namedByService(query, row.result))))
    .sort((left, right) => (right.popularity ?? 0) - (left.popularity ?? 0)
      || Number(right.homeListing === true) - Number(left.homeListing === true));
  const alternatives: TickerSearchCandidate[] = [];
  for (const row of named) {
    if (!alternatives.some((other) => sameCompanyName(nameOf(row), nameOf(other)))) alternatives.push(row);
    if (alternatives.length === 3) break;
  }
  if (!alternatives.length) return null;

  const [size, ...sizes] = await Promise.all([exact, ...alternatives].map((row) => settleWithin(sizeOf(row, data), CHECK_TIMEOUT_MS)));
  if (size == null) return null;
  const minimum = Math.max(MIN_LARGE_CAP_USD, size * MIN_SIZE_RATIO);
  const best = sizes.reduce<number>((at, value, index) => value != null && value >= minimum && (at < 0 || value > sizes[at]!) ? index : at, -1);
  const alternative = alternatives[best];
  if (!alternative) return null;
  const second = named.find((row) => candidateExchange(row) !== candidateExchange(alternative)
    && sameCompanyName(nameOf(row), nameOf(alternative)));
  const fullName = nameOf(alternative);
  const shortName = shortCompanyName(fullName);
  const lessFormal = legalForm(fullName) ? fullName.replace(/\s+\S+$/, "") : fullName;
  const alternativeName = shortName.toUpperCase() !== typed ? shortName
    : lessFormal.toUpperCase() !== typed ? lessFormal : fullName;
  const listings = second ? [alternative, second] : [alternative];
  const listingKeys = listings.map((row) => `${parsePublicTickerKey(row.symbol).symbol}:${candidateExchange(row)}`);
  return {
    listings,
    hint: `${typed}: ${shortCompanyName(exactName)} (${candidateExchange(exact)}); ${alternativeName}: ${listingKeys.join(", ")}`,
  };
}
