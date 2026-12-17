import { decodeNames } from "./name-snapshot";
import snapshot from "./mainland-names.json";
import type { MainlandQuery, MainlandListing, MainlandMatches } from "./mainland-names";
import { findNames as lookup, indexName } from "./name-index";

const rows = decodeNames(snapshot).map(({ code, exchange, type, name, reading, alias }) => {
  if (type !== "EQUITY" || exchange === "HKEX") throw new Error("Expected an A share");
  const listing: MainlandListing = { code, name, key: code + ":" + exchange, exchange };
  return indexName(listing, name.toLowerCase(), reading, alias?.toLowerCase());
});

export function findNames(query: MainlandQuery): MainlandMatches | null {
  return lookup(rows, query);
}
