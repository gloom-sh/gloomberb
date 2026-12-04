/** What a ticker search's rows do, carried by its route (and by a launch request that opens one). */
export type TickerSearchPayload = Readonly<Record<string, unknown>>;

/** The ticker search DES opens: its rows open DES. */
export const SECURITY_DESCRIPTION_SEARCH: TickerSearchPayload = { action: "security-description" };

/** The header's market picker: its benchmarks lead the rows, and the row chosen becomes the market the header shows. */
export const HEADER_MARKET_SEARCH: TickerSearchPayload = { action: "header-market" };
