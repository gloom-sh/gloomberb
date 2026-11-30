import { filingFormMatches } from "../sec/forms";
import { readIssuerListing, resolveHeadlessInstrument } from "./headless-market-data";
import type { FreeRouteContext } from "./pro-lock-note";

/**
 * Whether the SEC lists a filing of the form for the company, as
 * `filings <ticker> --form <form>` would list it: ASML files 20-F and 6-K, so
 * a route to its 10-Ks or 8-Ks answers "No filings". The service filters by
 * form, so one filing answers; the form is checked again here, as a server
 * without the filter sends the newest filing of any form.
 */
export async function filesForm(symbol: string, form: string, context: FreeRouteContext): Promise<boolean> {
  const { symbol: ticker, exchange } = await resolveHeadlessInstrument(context, symbol);
  // A quote that could not be read says nothing of the company: this rejects and the check fails with it, so it is
  // neither kept nor taken for an answer that the company files nothing, and the next one reads the quote again.
  const listing = await readIssuerListing(symbol, exchange, context.marketData);
  // A listing abroad whose quote names no company cannot be matched to a registrant, and `filings` says so.
  if (listing.exchange && !listing.name) return false;
  const { filings } = await context.apiClient.getCloudSecFilings(
    { ticker, ...listing, forms: [form], limit: 1 },
    { signal: context.signal },
  );
  return filings.some((filing) => filingFormMatches(filing.form, form));
}
