import type { CloudAltLocalNewsItem } from "../../../api-client/altdata";
import type { DataTableColumn } from "../../../components";

export const LOCAL_NEWS_COUNTRY_OPTIONS = [
  { value: "", label: "All 13 Asian markets" },
  { value: "JP", label: "Japan" },
  { value: "KR", label: "Korea" },
  { value: "CN", label: "China" },
  { value: "HK", label: "Hong Kong" },
  { value: "TW", label: "Taiwan" },
  { value: "IN", label: "India" },
  { value: "SG", label: "Singapore" },
  { value: "AU", label: "Australia" },
  { value: "ID", label: "Indonesia" },
  { value: "TH", label: "Thailand" },
  { value: "MY", label: "Malaysia" },
  { value: "VN", label: "Vietnam" },
  { value: "PH", label: "Philippines" },
] as const;

export const LOCAL_NEWS_COLUMNS: DataTableColumn[] = [
  { id: "publishedAt", label: "Date", width: 11, align: "left" },
  { id: "country", label: "Mkt", width: 5, align: "left" },
  { id: "symbol", label: "Ticker", width: 11, align: "left" },
  { id: "title", label: "Headline", width: 46, flexGrow: 1, align: "left" },
  { id: "language", label: "Lang", width: 7, align: "left" },
];

export type LocalNewsSort = {
  column: "publishedAt" | "country" | "symbol" | "title" | "language";
  direction: "asc" | "desc";
};

export function formatNewsDate(iso: string): string {
  if (!iso) return "-";
  return iso.slice(0, 10);
}

export function sortLocalNews(rows: readonly CloudAltLocalNewsItem[], sort: LocalNewsSort): CloudAltLocalNewsItem[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    switch (sort.column) {
      case "country": return dir * a.country.localeCompare(b.country);
      case "symbol": return dir * (a.symbol ?? "").localeCompare(b.symbol ?? "");
      case "title": return dir * a.title.localeCompare(b.title);
      case "language": return dir * (a.language ?? "").localeCompare(b.language ?? "");
      default: return dir * a.publishedAt.localeCompare(b.publishedAt);
    }
  });
}
