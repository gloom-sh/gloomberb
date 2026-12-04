/**
 * The major listings of the US, Hong Kong, China, Singapore, Japan and Europe as search answered them
 * when this version was built (`bun run listings:snapshot`).
 */
import snapshot from "./major-listings.json";
import type { KeptListing } from "./listing-index";

export const MAJOR_LISTINGS = snapshot.listings as unknown as readonly KeptListing[];
