import { decodeNames } from "./name-snapshot";
import snapshot from "./mainland-names.json";
import type { MainlandQuery, MainlandListing, MainlandMatches } from "./mainland-names";

type Syllables = string[][];

const rows = decodeNames(snapshot).map(({ code, exchange, type, name, reading, alias }) => {
  if (type !== "EQUITY" || exchange === "HKEX") throw new Error("Expected an A share");
  const listing: MainlandListing = { code, name, key: code + ":" + exchange, exchange };
  const syllables = reading.split(" ").map((part) => part.split("|"));
  const initials = syllables.map((variants) => [...new Set(variants.map((word) => word[0]!))]);
  return { listing, text: name.toLowerCase(), alias: alias?.toLowerCase(), syllables, initials };
});

// Follow only syllables that match the input. Never expand the Cartesian product of pronunciations.
function matches(parts: Syllables, text: string, prefix: boolean, index = 0, offset = 0): boolean {
  if (offset === text.length) return prefix || index === parts.length;
  const choices = parts[index];
  if (!choices) return false;
  for (const word of choices) {
    if (text.startsWith(word, offset) && matches(parts, text, prefix, index + 1, offset + word.length)) return true;
    if (prefix && offset + word.length > text.length && word.startsWith(text.slice(offset))) return true;
  }
  return false;
}

/** Exact readings suppress prefixes. Count all distinct listings before applying any presentation limit. */
export function findNames({ text, chinese, exchange }: MainlandQuery): MainlandMatches | null {
  const exact: MainlandListing[] = [];
  const prefixes: MainlandListing[] = [];
  for (const row of rows) {
    if (exchange && row.listing.exchange !== exchange) continue;
    if (chinese ? row.text === text || row.alias === text
      : matches(row.initials, text, false) || matches(row.syllables, text, false)) {
      exact.push(row.listing);
    } else if (!exact.length && (chinese ? row.text.startsWith(text) || row.alias?.startsWith(text)
      : (text.length >= 3 && matches(row.initials, text, true)) || (text.length >= 4 && matches(row.syllables, text, true)))) {
      prefixes.push(row.listing);
    }
  }
  if (exact.length) return { listings: exact, exact: true };
  return prefixes.length ? { listings: prefixes, exact: false } : null;
}
