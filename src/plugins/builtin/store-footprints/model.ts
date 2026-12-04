import type {
  CloudAltStoreBoardRow,
  CloudAltStoreBranch,
  CloudAltStoresPayload,
} from "../../../api-client/altdata";
import type { DataTableColumn } from "../../../components";
import { MISSING_VALUE } from "../../../utils/format";

export const STORE_COUNTRY_OPTIONS = [
  { value: "", label: "All markets" },
  { value: "JP", label: "Japan" },
  { value: "KR", label: "Korea" },
  { value: "CN", label: "China" },
  { value: "HK", label: "Hong Kong" },
  { value: "TW", label: "Taiwan" },
  { value: "IN", label: "India" },
  { value: "SG", label: "Singapore" },
  { value: "AU", label: "Australia" },
  { value: "TH", label: "Thailand" },
  { value: "MY", label: "Malaysia" },
  { value: "ID", label: "Indonesia" },
  { value: "VN", label: "Vietnam" },
  { value: "PH", label: "Philippines" },
  { value: "US", label: "United States" },
] as const;

export const STORE_BOARD_COLUMNS: DataTableColumn[] = [
  { id: "entityName", label: "Company / Brand", width: 28, flexGrow: 1, align: "left" },
  { id: "primarySymbol", label: "Ticker", width: 13, align: "left" },
  { id: "topCountry", label: "Top Mkt", width: 8, align: "left" },
  { id: "totalOpen", label: "Open", width: 9, align: "right" },
  { id: "listedStoreCount", label: "Listed", width: 9, align: "right" },
  { id: "netChange30d", label: "30D Net", width: 9, align: "right" },
  { id: "avgRating", label: "Rating", width: 8, align: "right" },
  { id: "totalReviews", label: "Reviews", width: 10, align: "right" },
];

export const STORE_BRANCH_COLUMNS: DataTableColumn[] = [
  { id: "name", label: "Branch", width: 28, flexGrow: 1, align: "left" },
  { id: "country", label: "Mkt", width: 5, align: "left" },
  { id: "city", label: "City", width: 16, align: "left" },
  { id: "status", label: "Status", width: 8, align: "left" },
  { id: "rating", label: "Rating", width: 8, align: "right" },
  { id: "firstSeenDate", label: "First Seen", width: 11, align: "left" },
  { id: "lastSeenDate", label: "Last Seen", width: 11, align: "left" },
];

export type StoreBoardSort = {
  column: "entityName" | "primarySymbol" | "topCountry" | "totalOpen" | "listedStoreCount" | "netChange30d" | "avgRating" | "totalReviews";
  direction: "asc" | "desc";
};

export type StoreBranchSort = {
  column: "name" | "country" | "city" | "status" | "rating" | "firstSeenDate" | "lastSeenDate";
  direction: "asc" | "desc";
};

export function formatStoreCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  return value.toLocaleString("en-US");
}

export function formatSignedDelta(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  if (value > 0) return `+${value.toLocaleString("en-US")}`;
  return value.toLocaleString("en-US");
}

export function formatRating(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  return value.toFixed(2);
}

export function sortStoreBoard(rows: readonly CloudAltStoreBoardRow[], sort: StoreBoardSort): CloudAltStoreBoardRow[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    switch (sort.column) {
      case "entityName": return dir * a.entityName.localeCompare(b.entityName);
      case "primarySymbol": return dir * (a.primarySymbol ?? "").localeCompare(b.primarySymbol ?? "");
      case "topCountry": return dir * (a.topCountry ?? "").localeCompare(b.topCountry ?? "");
      case "listedStoreCount": return dir * ((a.listedStoreCount ?? -1) - (b.listedStoreCount ?? -1));
      case "netChange30d": return dir * (a.netChange30d - b.netChange30d);
      case "avgRating": return dir * ((a.avgRating ?? -1) - (b.avgRating ?? -1));
      case "totalReviews": return dir * (a.totalReviews - b.totalReviews);
      default: return dir * (a.totalOpen - b.totalOpen);
    }
  });
}

export function sortStoreBranches(rows: readonly CloudAltStoreBranch[], sort: StoreBranchSort): CloudAltStoreBranch[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    switch (sort.column) {
      case "country": return dir * a.country.localeCompare(b.country);
      case "city": return dir * (a.city ?? "").localeCompare(b.city ?? "");
      case "status": return dir * a.status.localeCompare(b.status);
      case "rating": return dir * ((a.rating ?? -1) - (b.rating ?? -1));
      case "firstSeenDate": return dir * a.firstSeenDate.localeCompare(b.firstSeenDate);
      case "lastSeenDate": return dir * a.lastSeenDate.localeCompare(b.lastSeenDate);
      default: return dir * a.name.localeCompare(b.name);
    }
  });
}

export function boardTotals(payload: CloudAltStoresPayload | null) {
  if (!payload || payload.mode !== "board") return null;
  const open = payload.summaries.reduce((acc, r) => acc + r.totalOpen, 0);
  const listedRows = payload.summaries.filter((row) => row.listedStoreCount != null);
  const listed = listedRows.reduce((acc, row) => acc + (row.listedStoreCount ?? 0), 0);
  const net30d = payload.summaries.reduce((acc, r) => acc + r.netChange30d, 0);
  const opened30d = payload.summaries.reduce((acc, r) => acc + r.opened30d, 0);
  const closed30d = payload.summaries.reduce((acc, r) => acc + r.closed30d, 0);
  return { brands: payload.summaries.length, open, listed, listedCoverage: listedRows.length, net30d, opened30d, closed30d };
}
