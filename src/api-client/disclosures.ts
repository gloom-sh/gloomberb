export type CloudDisclosureCategory =
  | "results"
  | "guidance"
  | "dividends_buybacks"
  | "capital_raising"
  | "mna"
  | "ownership"
  | "investor_qa"
  | "corporate_regulatory";

export type CloudDisclosureCountry =
  | "HK"
  | "JP"
  | "CN"
  | "SG"
  | "ID"
  | "VN"
  | "PH"
  | "KR"
  | "TW"
  | "TH"
  | "MY"
  | "MN"
  | "UZ"
  | "LK"
  | "KZ"
  | "US";

export interface CloudDisclosureItem {
  id: number;
  source: string;
  exchange: string;
  country: CloudDisclosureCountry;
  publisher: string;
  symbol: string;
  listingKey: string;
  issuerKey: string | null;
  companyName: string;
  companyNameNative: string | null;
  externalId: string;
  publishedAt: string;
  datePrecision: "minute" | "day";
  marketTimezone: string;
  detectedAt: string;
  title: string;
  titleEn: string | null;
  language: string;
  category: CloudDisclosureCategory;
  rawCategory: string | null;
  routine: boolean;
  material: boolean;
  priceSensitive: boolean | null;
  url: string;
  documentType: "pdf" | "html" | "text";
  fileSize: string | null;
  summaryStatus: "none" | "ready" | "unavailable";
  summaryEn: string | null;
  summaryPoints: string[];
  summaryModel: string | null;
  summarizedAt: string | null;
  translationModel: string | null;
  translatedAt: string | null;
}

export interface CloudDisclosureMarketHealth {
  source?: string;
  exchange: string;
  country: CloudDisclosureCountry;
  countryName: string;
  publisher: string;
  timezone?: string;
  tzAbbr?: string;
  lastPolledAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  itemsLastRun: number;
  consecutiveFailures: number;
}

export interface CloudDisclosuresPayload {
  items: CloudDisclosureItem[];
  latestId: number | null;
  markets: CloudDisclosureMarketHealth[];
  retrievedAt: string;
}

export interface CloudDisclosuresRequest {
  exchanges?: string[];
  countries?: string[];
  symbols?: string[];
  categories?: CloudDisclosureCategory[];
  includeRoutine?: boolean;
  materialOnly?: boolean;
  panAsia?: boolean;
  q?: string;
  afterId?: number;
  beforeId?: number;
  since?: string;
  limit?: number;
}

export interface CloudDisclosureSummaryPayload {
  id?: number;
  titleEn: string;
  category: CloudDisclosureCategory;
  material: boolean;
  routine: boolean;
  summaryStatus: "none" | "ready" | "unavailable";
  summaryEn: string | null;
  summaryPoints: string[];
  translatedBodyEn?: string | null;
  model: string | null;
  summarizedAt?: string | null;
  cached: boolean;
}

export interface CloudDisclosureDocumentPayload {
  id?: number;
  title: string;
  titleEn: string | null;
  language: string;
  documentType: "pdf" | "html" | "text";
  url: string;
  text: string | null;
  truncated: boolean;
  summaryStatus: "none" | "ready" | "unavailable";
  summaryEn: string | null;
  summaryPoints: string[];
  summaryModel: string | null;
  translatedBodyEn: string | null;
  cached: boolean;
}

export interface CloudExternalDisclosureSummaryRequest {
  exchange: string;
  symbol: string;
  companyName?: string | null;
  title: string;
  url: string;
  language?: string | null;
}

export interface CloudExternalDisclosureDocumentRequest {
  url: string;
  exchange?: string | null;
  symbol?: string | null;
  title?: string | null;
  language?: string | null;
}
