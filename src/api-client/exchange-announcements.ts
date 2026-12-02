/** One company announcement as its exchange released it (ASX, HKEX). */
interface ExchangeAnnouncement {
  /** Existing sort value: usually ISO 8601 UTC, sometimes a catalogue day. */
  date: string;
  /** The publisher's calendar day (YYYY-MM-DD) when it gives no release time. */
  releaseDay?: string;
  /** The date named in the publisher's catalogue when a publication timestamp is unavailable. */
  dateBasis?: "catalogue";
  /** The official publisher when a result combines multiple sources. */
  publisher?: string;
  headline: string;
  /** The exchange's announcement types ("Quarterly Activities Report", "Interim Results"). */
  types: string[];
  /** The exchange's document group, where it files under one: HKEXnews' "Announcements and Notices", "Next Day Disclosure Returns". */
  category?: string | null;
  /** ASX's price-sensitive flag; null where the exchange flags none (HKEX). */
  priceSensitive: boolean | null;
  /** "354KB", as the exchange states it; null when it does not. */
  fileSize: string | null;
  documentKey: string;
  /** The document on the exchange's site. */
  url: string;
}

export function exchangeReleaseDate(item: Pick<ExchangeAnnouncement, "date" | "releaseDay">): string {
  return item.releaseDay ?? item.date;
}

/** A listed company's recent exchange announcements, from Gloom Cloud's `/cloud/announcements` (ASX and HKEX). */
export interface ExchangeAnnouncementsPayload {
  exchange: string;
  symbol: string;
  /** The company as the exchange names it; null when it does not say. */
  name: string | null;
  /** The company's announcements page on the exchange's site: HKEXnews' search with the company filled in. */
  page: string;
  /** Issuer calendar or release index used to date a reporting package. */
  dateSource?: string;
  announcements: ExchangeAnnouncement[];
  /** How many announcements the exchange holds for the company; null when it does not say. */
  total: number | null;
  coverage?: string;
  /** When Gloom Cloud read the list from the exchange. */
  retrievedAt: string;
  /** An earlier read, served because the exchange could not be reached. */
  stale?: boolean;
}

export interface ExchangeAnnouncementsRequest {
  symbol: string;
  exchange: string;
  limit?: number;
  kind?: "results" | "presentations" | "ownership" | "qa";
}

/** A listing's announcements or an exchange-specific filing archive. */
export function cloudExchangeAnnouncementsPath(params: ExchangeAnnouncementsRequest): string {
  const search = new URLSearchParams({ symbol: params.symbol, exchange: params.exchange });
  if (params.limit != null) search.set("limit", String(params.limit));
  if (params.kind) search.set("kind", params.kind);
  return `/cloud/announcements?${search}`;
}
