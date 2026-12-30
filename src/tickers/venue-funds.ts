import type { FundAlternative } from "./chinese-listing-identity";
import { parseExplicitVenueQuery } from "./search";
import { fundQuery, type ListingMatches } from "./search/listing-names";
import { exchangeNameDirectory } from "./search/name-directories";
import { mainlandIndexForName } from "./terminal-codes";

type ListingMatch = ListingMatches["listings"][number];

/** The funds a name could mean on the exchange typed after it, where no listing has exactly that name. */
export async function venueFundAlternatives(
  raw: string,
  matches: ListingMatches,
  verify: (row: ListingMatch) => { names: readonly string[]; choice: FundAlternative } | null,
): Promise<FundAlternative[]> {
  const explicit = parseExplicitVenueQuery(raw);
  const query = fundQuery(explicit ? explicit.baseQuery + ":" + explicit.typedCode : raw);
  // An index is no fund: its name on the wrong exchange stays an error.
  if (!query?.exchange || /^\d+$/.test(query.text) || mainlandIndexForName(query.text)) return [];

  // Manager-first spellings must also respect names reserved by the other exchange.
  const { findFunds } = await exchangeNameDirectory();
  const managerFirst = new Set(findFunds(query)?.listings.map((row) => row.key));
  const choices = new Map<string, FundAlternative>();
  for (const row of matches.listings) {
    if (row.exchange !== query.exchange) continue;
    const fund = verify(row);
    if (fund && (managerFirst.has(row.key) || fund.names.some((name) => name.includes(query.text)))) {
      choices.set(row.key, fund.choice);
    }
  }
  return [...choices.values()];
}
