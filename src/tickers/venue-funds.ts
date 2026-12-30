import type { FundAlternative } from "./chinese-listing-identity";
import { parseExplicitVenueQuery } from "./search";
import { fundQuery, type ListingMatches } from "./search/listing-names";
import { mainlandIndexForName } from "./terminal-codes";

/**
 * The funds a name could mean on the exchange typed after it, where no listing has exactly that name. The lookup
 * matched these rows to the name already, so each only has to be one that `verify` confirms.
 */
export function venueFundAlternatives(
  raw: string,
  { listings }: ListingMatches,
  verify: (row: ListingMatches["listings"][number]) => { choice: FundAlternative } | null,
): FundAlternative[] {
  const explicit = parseExplicitVenueQuery(raw);
  const query = fundQuery(explicit ? explicit.baseQuery + ":" + explicit.typedCode : raw);
  // A code names one listing, and an index is no fund: on the wrong exchange both stay an error.
  if (!query?.exchange || /^\d+$/.test(query.text) || mainlandIndexForName(query.text)) return [];

  const choices = new Map<string, FundAlternative>();
  for (const row of listings) {
    const fund = row.exchange === query.exchange ? verify(row) : null;
    if (fund) choices.set(row.key, fund.choice);
  }
  return [...choices.values()];
}
