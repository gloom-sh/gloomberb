import type { KeptListing } from "./listing-index";

let listings: Promise<readonly KeptListing[]> | null = null;

/** The major listings shipped with the app, read once, the first time they are asked for. */
export function majorListings(): Promise<readonly KeptListing[]> {
  listings ??= import("./major-listings.chunk.js").then(({ MAJOR_LISTINGS }) => MAJOR_LISTINGS);
  return listings;
}
