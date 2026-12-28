import { exchangeReleaseDate, type ExchangeAnnouncementsPayload, type ExchangeAnnouncementsRequest } from "../../../../api-client/exchange-announcements";
import type { HeadlessPaneRow } from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { exchangeAnnouncementsPublisher, exchangeAnnouncementsVenue, issuerFilingSuffixVenue, isRoutineReturn } from "../../../../utils/exchange-announcements";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { mayBeSecEquityListing, nonUsSecListingVenue } from "../../../../utils/sec";

export const HKEX_FILING_HISTORY_LIMIT = 100;
export const PRESENTATIONS_FORM = "presentations";
export const RECENT_EXCHANGE_FILING_LIMIT = 50;
const SGX_OWNERSHIP_FORM = "sgx-ownership";

interface ExchangeFilingForm {
  value: string;
  label: string;
  kind: NonNullable<ExchangeAnnouncementsRequest["kind"]>;
}

const presentations: readonly ExchangeFilingForm[] = [
  { value: PRESENTATIONS_FORM, label: "Presentations", kind: PRESENTATIONS_FORM },
];
const chinaQa: readonly ExchangeFilingForm[] = [
  { value: "cninfo-qa", label: "Investor Q&A", kind: "qa" },
];
const noForms: readonly ExchangeFilingForm[] = [];
const exchangeForms = new Map<string, readonly ExchangeFilingForm[]>([
  ["HKEX", [{ value: "hkex-results", label: "Results", kind: "results" }]],
  ["JPX", [{ value: "jpx-results", label: "Results & presentations", kind: "results" }]],
  ["SGX", [
    { value: "sgx-results", label: "Results & presentations", kind: "results" },
    { value: SGX_OWNERSHIP_FORM, label: "Ownership disclosures", kind: "ownership" },
  ]],
  ["SSE", chinaQa],
  ["SZSE", chinaQa],
  ["BJSE", chinaQa],
  ["HOSE", [{ value: "hose-results", label: "Results & presentations", kind: "results" }]],
  ["HNX", [{ value: "hnx-results", label: "Results & presentations", kind: "results" }]],
  ["TWSE", presentations],
  ["TPEX", presentations],
]);

export function exchangeFilingForms(venue: string | undefined): readonly ExchangeFilingForm[] {
  return exchangeForms.get(venue ?? "") ?? noForms;
}

export function emptyOwnershipArchive(stale: boolean | undefined) {
  return stale ? "Ownership archive unavailable or incomplete." : "No ownership disclosures in the past year.";
}

// The extended archives are bounded. The pane reveals their rows as the user scrolls.
// HNX stays at RECENT_EXCHANGE_FILING_LIMIT because HNX's portal stalls on 200-row pages.
export function exchangeFilingHistoryLimit(venue: string | undefined, kind?: ExchangeAnnouncementsRequest["kind"]): number {
  if (venue === "HKEX" && kind === "results") return HKEX_FILING_HISTORY_LIMIT;
  if (venue === "HNX" && !kind) return RECENT_EXCHANGE_FILING_LIMIT;
  return kind || venue === "JPX" || venue === "BURSAMY" || venue === "HOSE"
    ? 200 : RECENT_EXCHANGE_FILING_LIMIT;
}

export function localFilingListing(symbol: string, exchange?: string) {
  const venue = exchangeAnnouncementsVenue(nonUsSecListingVenue(symbol, exchange)
    ?? (!exchange ? issuerFilingSuffixVenue(symbol) : undefined));
  const publisher = exchangeAnnouncementsPublisher(venue);
  // The exchanges look a company up by its code alone; the venue goes beside it, never in it (BHP:XASX, 7203:XTKS).
  return venue && publisher ? { symbol: parsePublicTickerKey(symbol).symbol, exchange: venue, publisher } : null;
}

/**
 * Whether DES has an All Filings view of the ticker: a US equity (a REIT too), an equity listed
 * abroad, looked up by its company, which files with the SEC (SAN:EPA's 6-Ks, as `filings SAN:EPA` lists them) or files nothing (`noSecReportsNotice`), and any listing whose exchange filings Gloom reads.
 */
export function showsAllFilings(ticker: TickerRecord | null | undefined): boolean {
  return mayBeSecEquityListing(ticker) || Boolean(ticker && localFilingListing(ticker.metadata.ticker, ticker.metadata.exchange));
}

export function localFilingRows(payload: ExchangeAnnouncementsPayload, all: boolean) {
  return payload.announcements.filter(item => all || !isRoutineReturn(item)).map(item => ({
    filedAt: item.date, releasedAt: exchangeReleaseDate(item), filing: item.headline, form: item.types.join(", ") || "Announcement",
    companyName: payload.name, url: item.url, source: item.publisher ?? exchangeAnnouncementsPublisher(payload.exchange) ?? payload.exchange,
    documentKey: item.documentKey,
    ...(item.dateBasis ? { dateBasis: item.dateBasis } : {}),
  }));
}

/** Check the entire filtered timeline, not just its first page: later rows can be SEC forms or another publisher. */
export function sharedFilingSource(local: readonly { source: string }[], secCount: number): string | undefined {
  const source = local[0]?.source;
  return !secCount && source && local.length > 1 && local.every(row => row.source === source) ? source : undefined;
}

export function latestFilingRows(sec: HeadlessPaneRow[], local: ReturnType<typeof localFilingRows>, limit: number): HeadlessPaneRow[] {
  return [...sec.map(row => ({ ...row, source: "SEC EDGAR" })), ...local]
    .sort((left: HeadlessPaneRow, right: HeadlessPaneRow) => String(right.filedAt).localeCompare(String(left.filedAt)))
    .slice(0, limit)
    .map((row: HeadlessPaneRow) => {
      const { releasedAt, ...filing } = row;
      return typeof releasedAt === "string" ? { ...filing, filedAt: releasedAt } : filing;
    });
}
