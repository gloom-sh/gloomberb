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
