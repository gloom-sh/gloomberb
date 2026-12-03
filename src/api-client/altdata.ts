interface CloudAltEntitySummary {
  slug: string;
  name: string;
  primarySymbol: string | null;
  country: string | null;
  sector?: string | null;
}

interface CloudAltStoreCountryRow {
  country: string;
  count: number;
  avgRating: number | null;
}

interface CloudAltStoreCityRow {
  country: string;
  city: string;
  count: number;
}

interface CloudAltStoreFootprint {
  totalOpen: number;
  listedStoreCount?: number | null;
  totalClosed: number;
  opened30d: number;
  closed30d: number;
  netChange30d: number;
  avgRating: number | null;
  totalReviews: number;
  byCountry: CloudAltStoreCountryRow[];
  byCity: CloudAltStoreCityRow[];
}

export interface CloudAltStoreBranch {
  id: string;
  name: string;
  brand: string | null;
  country: string;
  city: string | null;
  address: string | null;
  status: string;
  locationType: string;
  firstSeenDate: string;
  lastSeenDate: string;
  rating: number | null;
  reviewCount: number | null;
  lat: number | null;
  lon: number | null;
}

export interface CloudAltStoreBoardRow {
  entitySlug: string;
  entityName: string;
  primarySymbol: string | null;
  totalOpen: number;
  listedStoreCount?: number | null;
  totalClosed: number;
  opened30d: number;
  closed30d: number;
  netChange30d: number;
  avgRating: number | null;
  totalReviews: number;
  topCountry: string | null;
  asOf: string | null;
}

export interface CloudAltStoresParams {
  symbol?: string;
  q?: string;
  country?: string;
  city?: string;
  limit?: number;
}

export interface CloudAltStoresPayload {
  mode: "entity" | "board";
  asOf: string | null;
  pro: boolean;
  locked: number;
  entity: CloudAltEntitySummary | null;
  footprint: CloudAltStoreFootprint | null;
  branches: CloudAltStoreBranch[];
  summaries: CloudAltStoreBoardRow[];
}

export interface CloudAltKpiPoint {
  date: string;
  value: number;
  yoyPct: number | null;
  momPct: number | null;
}

export interface CloudAltKpiSeries {
  seriesId: string;
  entitySlug: string;
  entityName: string;
  primarySymbol: string | null;
  metricKey: string;
  metricName: string;
  category: string;
  unit: string;
  frequency: string;
  geography: string | null;
  latestDate: string | null;
  latestValue: number | null;
  yoyPct: number | null;
  momPct: number | null;
  trend: "accelerating" | "decelerating" | "stable" | null;
  points: CloudAltKpiPoint[];
}

export interface CloudAltKpisParams {
  symbol?: string;
  q?: string;
  metric?: string;
  country?: string;
  limit?: number;
}

export interface CloudAltKpisPayload {
  asOf: string | null;
  pro: boolean;
  locked: number;
  entity: CloudAltEntitySummary | null;
  series: CloudAltKpiSeries[];
}

export interface CloudAltLocalNewsItem {
  id: string;
  publishedAt: string;
  country: string;
  exchange: string | null;
  publisher: string;
  language: string | null;
  title: string;
  titleOriginal: string | null;
  summary: string | null;
  symbol: string | null;
  companyName: string | null;
  url: string | null;
  category: string;
}

export interface CloudAltLocalNewsParams {
  symbol?: string;
  q?: string;
  country?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export interface CloudAltLocalNewsPayload {
  asOf: string;
  pro: boolean;
  locked: number;
  total: number;
  countries: string[];
  items: CloudAltLocalNewsItem[];
}

interface CloudAltSignalMover {
  kind: string;
  entitySlug: string | null;
  entityName: string;
  primarySymbol: string | null;
  country: string | null;
  category: string;
  metric: string;
  headline: string;
  latestValue: number | null;
  unit: string | null;
  changePct: number | null;
  zScore: number | null;
  direction: "up" | "down" | "neutral";
  asOf: string | null;
  url?: string | null;
}

export interface CloudAltSignalsParams {
  country?: string;
  kind?: string;
  days?: number;
  limit?: number;
}

export interface CloudAltSignalsPayload {
  asOf: string;
  pro: boolean;
  locked: number;
  movers: CloudAltSignalMover[];
}
