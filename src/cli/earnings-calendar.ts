import type { EarningsEvent } from "../types/data-provider";
import { isUsListingExchange } from "../utils/exchanges";
import { listingChoiceNote, type CliListing, type ListingDeps, type ListingVenue } from "./listing-arg";
import { sameCompany } from "../tickers/company-name";
import { lastReportOnRecord, listingDay, noNextReportText } from "../plugins/builtin/shared/earnings-calendar";
import { commandWord } from "../utils/shell-word";
import { wasAskedTwice } from "../api-client/errors";

/** What a listing the calendar has no date for says, once, under the table: "VOW3:XETRA: no next report date on record. */
export async function undatedListingNote(
  listing: Pick<CliListing, "symbol" | "exchange" | "key" | "request" | "saved">,
  deps: ListingDeps,
  { now = Date.now(), lookup = true }: { now?: number; lookup?: boolean } = {},
): Promise<string> {
  const lead = `${listing.key}: no next report date on record`;
  if (!lookup) return `${lead}.`;
  const last = await lastReportOnRecord(deps.dataProvider, listing.request, listingDay(listing.request.exchange || listing.exchange, now));
  return `${listing.key}: ${noNextReportText(last)}. Headlines: gloom news ${commandWord(listing.key)}`;
}

/**
 * "SAN = Banco Santander, NYSE (different companies on EPA, LSE)" for a bare symbol whose
 * calendar date is its US line's, when several companies list the symbol:
 * the event names the company the date is for.
 */
export function earningsChoiceNote(
  listing: Pick<CliListing, "symbol">,
  event: Pick<EarningsEvent, "name"> | undefined,
  venues: readonly ListingVenue[],
): string | null {
  const chosen = event && venues.find((venue) => isUsListingExchange(venue.exchange) && sameCompany(venue.name, event.name));
  return chosen ? listingChoiceNote(listing.symbol, { exchange: chosen.exchange, name: event.name }, venues) : null;
}

const REASON_CODE = /^[A-Z][A-Z_]+$/;

/**
 * What to say when the data service refused the calendar with a reason code
 * (UPSTREAM_ERROR) rather than words: which listings, and that the source
 * failed. Null for any other error, whose own message stands.
 */
export function earningsCalendarFailure(error: unknown, keys: readonly string[]): string | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!wasAskedTwice(error) && !REASON_CODE.test(message.trim())) return null;
  const what = `Earnings dates for ${keys.join(", ")}`;
  if (message === "TIMEOUT") return `${what} did not load: the calendar source timed out. Try again in a few minutes.`;
  return `${what} did not load: the calendar source failed. Try again in a few minutes.`;
}
