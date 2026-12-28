import { logFailure } from "../utils/log-failure";
import type { PerpBoardRow } from "../api-client/perps";
import type { Quote } from "../types/financials";
import { loadPerpetualMarket } from "../sources/gloomberb-cloud/perpetuals";
import { PERPETUAL_TYPE, perpetualListing } from "../tickers/perpetual-listing";
import { MISSING_VALUE, formatCompact, signedFixed } from "../utils/format";
import { getLanguage } from "../i18n";
import { openInterestSourceOf } from "../market-data/perpetual-open-interest";
import { formatReaderTime, parseInstant } from "../utils/utc-time";

/** What `quote` adds for a perpetual: the market PERP opens, its funding and open interest. Rates are fractions. */
export interface PerpetualContractPayload {
  marketId: string;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  fundingKind: PerpBoardRow["fundingKind"];
  fundingRate8h: number | null;
  nextFundingAt: string | null;
  openInterestUsd: number | null;
  /** Mark over the venue's oracle price. */
  premium: number | null;
  /** When the venue's figures were read. */
  observedAt: string;
  /** When the open interest was read, on its own; null when the server does not say. */
  openInterestObservedAt: string | null;
}

/** The contract terms of a perpetual quote; null for any other quote or when the market cannot be read. */
export async function cliPerpetualContract(quote: Pick<Quote, "symbol" | "instrumentType" | "listingExchangeName">): Promise<PerpetualContractPayload | null> {
  if (quote.instrumentType !== PERPETUAL_TYPE) return null;
  const listing = perpetualListing(quote.symbol, quote.listingExchangeName);
  if (!listing) return null;
  try {
    const market = await loadPerpetualMarket(listing);
    if (!market) return null;
    const { row } = market;
    return {
      marketId: row.marketId,
      fundingRate: row.fundingRate,
      fundingIntervalHours: row.fundingIntervalHours,
      fundingKind: row.fundingKind,
      fundingRate8h: row.fundingRate8h,
      nextFundingAt: row.nextFundingAt,
      openInterestUsd: row.openInterestUsd,
      premium: row.premium,
      observedAt: row.observedAt,
      openInterestObservedAt: openInterestSourceOf(row)?.observedAt ?? null,
    };
  } catch (error) {
    logFailure("cli.perpetual-contract", "Read perpetual contract terms failed")(error);
    // The quote stands without its terms.
    return null;
  }
}

/** A read time as PERP's Evidence writes it, on the reader's clock: `2026-11-23 14:10 SGT`. */
const readAt = (iso: string) => formatReaderTime(parseInstant(iso)) || iso;
const percent = (value: number, digits: number) => `${signedFixed(value * 100, digits)}%`;
const FUNDING_KINDS: Record<PerpBoardRow["fundingKind"], string> = { current: "current estimate", "last-paid": "last paid", continuous: "accrues continuously" };

/**
 * The rows `quote` prints under a perpetual: the market PERP takes, funding per eight hours, open interest, premium,
 * then when the venue's figures were read and, apart, the open interest, as PERP's Evidence dates them. The quote's
 * own time above dates its price, not these.
 */
export function perpetualContractStats(contract: PerpetualContractPayload): [string, string][] {
  const basis = [FUNDING_KINDS[contract.fundingKind], contract.fundingIntervalHours ? `paid every ${contract.fundingIntervalHours}h` : null]
    .filter(Boolean).join(", ");
  return [
    ["Market", `${contract.marketId} (PERP)`],
    ["Funding 8h", contract.fundingRate8h == null ? MISSING_VALUE : `${percent(contract.fundingRate8h, 4)}${basis ? ` (${basis})` : ""}`],
    ["Open interest", contract.openInterestUsd == null ? MISSING_VALUE : `${formatCompact(contract.openInterestUsd, { fixedDecimals: true, locale: getLanguage() })} USD`],
    ["Premium", contract.premium == null ? MISSING_VALUE : `${percent(contract.premium, 2)} vs oracle`],
    ["Observed", readAt(contract.observedAt)],
    ...contract.openInterestUsd == null ? [] : [["OI observed", contract.openInterestObservedAt ? readAt(contract.openInterestObservedAt) : "Not stated"] as [string, string]],
  ];
}
